// `enable <module>` / `disable <module>` — flip an opt-in module's files.
import { existsSync, readdirSync, readFileSync, rmdirSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { planTree } from '../lib/copy.mjs'
import { MODULES, moduleHints, RETIRED_MODULES } from '../lib/layout.mjs'
import { fileMode, readManifest, sha256, writeManifest } from '../lib/manifest.mjs'
import { refuseOlderCli } from '../lib/migrations.mjs'
import { createProvenance, readReleasedShas } from '../lib/provenance.mjs'
import { addProjectReferences, dropProjectReferences, packageDirs } from '../lib/tsconfig-references.mjs'
import { writeInstallFile } from '../lib/write-file.mjs'

// After a module's files are removed, its now-empty directory skeleton
// (docs/modules/<name>/…, apps/mobile/src/crash/, …) is git-invisible litter.
// Prune each removed file's parent chain upward, stopping at the first
// non-empty directory or the scaffold root. Only truly empty directories are
// removed, so drift-kept files and neighbours are never touched. `eject` (2.0.0) reuses it.
/** @param {string} targetDir @param {string[]} removedPaths @param {boolean | undefined} dryRun */
export function pruneEmptyDirs(targetDir, removedPaths, dryRun) {
  if (dryRun) return
  const root = resolve(targetDir)
  for (const ip of removedPaths) {
    let dir = resolve(targetDir, dirname(ip))
    while (dir !== root && dir.startsWith(root) && existsSync(dir) && readdirSync(dir).length === 0) {
      rmdirSync(dir)
      dir = dirname(dir)
    }
  }
}

// Does the file already on disk win over the module's copy? Yes when it differs from the
// incoming bytes AND either drifted from its record or — since 1.0.2 — matches a record no
// release shipped: a consumer who forks an owned module file re-records its sha to keep
// `gate-integrity` green, so "matches the record" alone used to read as pristine and the
// fork was overwritten. Seeded module files are the project's own; only owned ones are
// judged (lib/provenance.mjs). Hoisted out of `enable` for the complexity ratchet.
/**
 * @param {{ dest: string, entry: { installPath: string, content: string | Buffer },
 *           recorded: { sha256: string } | undefined,
 *           provenance: { isFork: (ip: string, recordedSha: string, current: Buffer) => boolean } }} args
 */
function localFileWins({ dest, entry, recorded, provenance }) {
  if (!existsSync(dest)) return false
  const currentRaw = readFileSync(dest)
  const incomingRaw = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content)
  if (currentRaw.equals(incomingRaw)) return false
  if (!recorded || sha256(currentRaw) !== recorded.sha256) return true
  return fileMode(entry.installPath) === 'owned' && provenance.isFork(entry.installPath, recorded.sha256, currentRaw)
}

// The `disable` twin: a module file is deleted only when it is BOTH unmodified against its
// record and (for an owned file) bytes a release shipped — a re-recorded fork is kept.
/**
 * @param {{ dest: string, ip: string, meta: { mode?: string, sha256: string },
 *           provenance: { isFork: (ip: string, recordedSha: string, current: Buffer) => boolean } }} args
 */
function keptOnDisable({ dest, ip, meta, provenance }) {
  // Raw bytes: a utf8-lossy decode would never hash-match binary assets,
  // misreading every icon/font as "locally modified".
  const current = readFileSync(dest)
  if (sha256(current) !== meta.sha256) return true
  return meta.mode === 'owned' && provenance.isFork(ip, meta.sha256, current)
}

/**
 * Keep the root solution file naming exactly the module packages on disk (2.1.0, #343).
 * `init`, `update` and `eject` always did; enabling a module later left its package out, and
 * `contracts` red. The record moves with the file, as it does in `eject`. A file the project
 * changed is the project's: it is left alone, and the line to edit is printed.
 *
 * @param {{ targetDir: string, files: Record<string, { sha256: string }>, installPaths: string[],
 *           on: boolean, dryRun: boolean | undefined }} args
 */
function syncSolutionFile({ targetDir, files, installPaths, on, dryRun }) {
  const dirs = packageDirs(installPaths)
  const dest = join(targetDir, 'tsconfig.json')
  if (dirs.length === 0 || !existsSync(dest)) return
  const current = readFileSync(dest, 'utf8')
  const next = on ? addProjectReferences(current, dirs).content : dropProjectReferences(current, dirs)
  if (next === current) return
  const recorded = files['tsconfig.json']
  if (recorded === undefined || recorded.sha256 !== sha256(current)) {
    console.warn(
      `  tsconfig.json: kept as you changed it — ${on ? 'add' : 'remove'} the project reference(s) for ${dirs.join(', ')} by hand, or \`${on ? 'contracts' : 'tsc -b'}\` fails`,
    )
    return
  }
  if (!dryRun) writeInstallFile(dest, next)
  files['tsconfig.json'] = { ...recorded, sha256: sha256(next) }
  console.log(`  ~ tsconfig.json: project reference(s) ${on ? 'added' : 'removed'} for ${dirs.join(', ')}${dryRun ? ' (dry-run)' : ''}`)
}

/**
 * @param {{ harnessVersion?: unknown }} manifest
 * @param {string} moduleName
 * @param {boolean} on
 */
function refuseOlderCliFor(manifest, moduleName, on) {
  refuseOlderCli(manifest, `${on ? 'enable' : 'disable'} ${moduleName}`)
}

// eslint-disable-next-line sonarjs/cognitive-complexity -- ceiling is machine-enforced by scripts/complexity-ratchet.json (G16); this directive only silences the rule, the ratchet is what stops the score growing
export async function enable(opts, moduleName, on, { releasedShas = readReleasedShas() } = {}) {
  if (RETIRED_MODULES.has(moduleName)) {
    throw new Error(`module '${moduleName}' was ${RETIRED_MODULES.get(moduleName)}`)
  }
  if (!MODULES.includes(moduleName)) {
    throw new Error(`unknown module: ${moduleName} (known: ${MODULES.join(', ')})`)
  }
  const targetDir = opts.dir
  const manifest = readManifest(targetDir)
  if (!manifest) throw new Error('no .harness/manifest.json — run `init` first')
  refuseOlderCliFor(manifest, moduleName, on)

  const modules = new Set(manifest.modules ?? [])
  const files = { ...manifest.files }
  const provenance = createProvenance({ tables: releasedShas, manifest, report: { notes: [] } })

  if (on) {
    const plan = planTree(`modules/${moduleName}`, manifest.answers)
    // Fail loud, never fail open: a module resolving to zero files is a
    // packaging regression, and "enabled" with nothing installed would be a
    // false-green manifest entry.
    if (plan.length === 0) {
      throw new Error(`module '${moduleName}' resolved to zero files — installer packaging is broken`)
    }
    for (const entry of plan) {
      const dest = join(targetDir, entry.installPath)
      // Never clobber local changes: a file that drifted from its record — or matches a
      // record no release shipped — is kept, and ours is parked like `update` does.
      if (localFileWins({ dest, entry, recorded: files[entry.installPath], provenance })) {
        const pending = join('.harness', 'pending', entry.installPath)
        if (!opts.dryRun) writeInstallFile(join(targetDir, pending), entry.content)
        console.warn(`  DRIFT ${entry.installPath}: local file kept; module version parked at ${pending}`)
        continue
      }
      if (!opts.dryRun) writeInstallFile(dest, entry.content)
      files[entry.installPath] = { mode: fileMode(entry.installPath), sha256: sha256(entry.content), module: moduleName }
      console.log(`  + ${entry.installPath}${opts.dryRun ? ' (dry-run)' : ''}`)
    }
    syncSolutionFile({ targetDir, files, installPaths: plan.map((e) => e.installPath), on, dryRun: opts.dryRun })
    modules.add(moduleName)
    for (const hint of moduleHints([moduleName])) console.log(`\n${hint}`)
  } else {
    const removed = []
    for (const [ip, meta] of Object.entries(files)) {
      if (meta.module !== moduleName) continue
      const dest = join(targetDir, ip)
      if (existsSync(dest)) {
        if (keptOnDisable({ dest, ip, meta, provenance })) {
          console.warn(`  kept locally-modified ${ip} (remove manually if intended)`)
          delete files[ip]
          continue
        }
        if (!opts.dryRun) rmSync(dest)
        removed.push(ip)
      }
      delete files[ip]
      console.log(`  - ${ip}${opts.dryRun ? ' (dry-run)' : ''}`)
    }
    pruneEmptyDirs(targetDir, removed, opts.dryRun)
    syncSolutionFile({ targetDir, files, installPaths: removed, on, dryRun: opts.dryRun })
    modules.delete(moduleName)
  }

  if (!opts.dryRun) {
    writeManifest(targetDir, { ...manifest, modules: [...modules], files })
  }
  return 0
}

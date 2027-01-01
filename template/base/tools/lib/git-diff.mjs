// The ONE definition of "files this change touches", shared by every diff-scoped gate
// (check-diff-coverage.mjs, mutation-scope.mjs). Two copies would drift, and a diff-scoped
// gate that computes the wrong diff does not fail — it silently checks nothing.
//
// Two modes, deliberately different:
//   - CI with a PR base: the MERGE-BASE diff, so a long-running branch is judged on its own
//     changes rather than on everything main has moved on to.
//   - Local / agent-time: everything a commit-and-push would carry that HEAD does not —
//     worktree edits, staged-only edits, AND untracked files. An agent's brand-new module is
//     untracked, and that is precisely the file a diff-scoped gate must not miss.
// Deletions are filtered out (--diff-filter=d): a removed file has nothing to check.
//
// reviewChanges() (1.1.0) is a SECOND definition with a different subject, and it lives here
// so the two stay side by side: "files a reviewer is owed a verdict on". Its only callers are
// the reviewer ledger v2 ends (.claude/hooks/subagent-verdict.mjs and
// tools/check-reviewer-verdicts.mjs), which must digest the SAME list. It differs from
// changedFiles() on purpose, and changedFiles() stays byte-identical because diff-coverage
// and mutation-scope rely on it:
//   - it keys on the MERGE BASE in both modes: in CI the PR base, locally the branch's
//     configured upstream. A commit made before the turn ends is still owed;
//   - it KEEPS deletions and splits renames (--no-renames), because deleting a policy or
//     moving a migration out of a triggered directory is a change a reviewer is owed;
//   - it never includes .harness/, the harness's own write-guarded state: a digest over the
//     ledger it guards would move with every verdict it records.
// SOURCE: docs/harness/README.md (skip-local / fail-closed-CI asymmetry) [corpus: harness/doctrine]
import { execFileSync } from 'node:child_process'
import process from 'node:process'
import { commandFailureOutput } from './gate.mjs'

const git = (args) =>
  execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

export const firstLine = (e) => commandFailureOutput(e).split('\n')[0]

/**
 * @returns {string[]} repo-relative paths, deletions excluded.
 * @throws when git is unusable or (in CI) the PR base cannot be resolved — a diff-scoped
 *         gate must FAIL rather than silently check an empty set. A shallow checkout is the
 *         usual cause in CI; the fix is `fetch-depth: 0`.
 */
export function changedFiles() {
  if (process.env.CI === 'true' && process.env.GITHUB_BASE_REF) {
    const baseRef = `origin/${process.env.GITHUB_BASE_REF}`
    const mergeBase = git(['merge-base', baseRef, 'HEAD']).trim()
    return git(['diff', '--name-only', '--diff-filter=d', mergeBase, 'HEAD'])
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
  }
  const out = new Set()
  for (const args of [
    ['diff', '--name-only', '--diff-filter=d', 'HEAD'],
    ['diff', '--name-only', '--diff-filter=d', '--cached'],
    ['ls-files', '--others', '--exclude-standard'],
  ]) {
    for (const line of git(args).split('\n')) {
      if (line.trim()) out.add(line.trim())
    }
  }
  return [...out]
}

/** @param {string} cwd @param {string[]} args */
const gitIn = (cwd, args) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

/** @param {string} out */
const lines = (out) =>
  out
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)

/**
 * The base the owed set keys on, or null. In CI with a PR base it is `origin/<base>`, and
 * failing to resolve it THROWS, as changedFiles() does. Locally it is the branch's
 * configured upstream; a branch with none (a fresh `git init`, a branch created without
 * one), or whose upstream is gone, has no base. On a branch whose upstream is its own
 * remote branch (what `git push -u` sets), the merge base moves with each push.
 * @param {string} cwd @param {Record<string, string | undefined>} env
 */
function reviewBase(cwd, env) {
  if (env.CI === 'true' && env.GITHUB_BASE_REF) {
    const ref = `origin/${env.GITHUB_BASE_REF}`
    return { ref, mergeBase: gitIn(cwd, ['merge-base', ref, 'HEAD']).trim() }
  }
  try {
    const ref = gitIn(cwd, [
      'rev-parse',
      '--abbrev-ref',
      '--symbolic-full-name',
      '@{upstream}',
    ]).trim()
    return { ref, mergeBase: gitIn(cwd, ['merge-base', ref, 'HEAD']).trim() }
  } catch {
    return null
  }
}

/**
 * The files a reviewer is owed a verdict on (1.1.0), sorted: everything that differs from
 * the merge base, committed or not, plus the working tree's own changes against HEAD, staged
 * changes and untracked files, deletions and both sides of a rename included, .harness/
 * excluded. `base` names the ref the merge base came from, and is null when there is none:
 * the set is then the working tree's changes only, and the reviewer ledger v2 does not judge
 * it (check-reviewer-verdicts.mjs says so).
 * @param {{ cwd?: string, env?: Record<string, string | undefined> }} [opts]
 * @returns {{ files: string[], base: string | null }}
 * @throws when git is unusable, or in CI when the PR base cannot be resolved
 */
export function reviewChanges({ cwd = process.cwd(), env = process.env } = {}) {
  const base = reviewBase(cwd, env)
  const out = new Set()
  const sources = [
    ['diff', '--name-only', '--no-renames', 'HEAD'],
    ['diff', '--name-only', '--no-renames', '--cached'],
    ['ls-files', '--others', '--exclude-standard'],
  ]
  if (base !== null) sources.unshift(['diff', '--name-only', '--no-renames', base.mergeBase])
  for (const args of sources) {
    for (const line of lines(gitIn(cwd, args))) out.add(line)
  }
  const files = [...out].filter(reviewed).sort()
  return { files, base: base?.ref ?? null }
}

/** .harness/ is the harness's own state, never part of a reviewed change. @param {string} f */
const reviewed = (f) => f !== '.harness' && !f.startsWith('.harness/')

// ---- where each reviewed file changed (2.1.0, #151) ------------------------------------
// A second reading of the same four sources, for the list a reviewer is given at dispatch
// (tools/lib/review-files.mjs). reviewChanges() stays as it is, because the reviewer ledger
// digests its list. This one reads with `-z`, so git never quotes a name, and adds the
// status, the line counts and the new-side line ranges.

/** Git's default output cap is 1 MiB, which one lockfile's patch passes. */
const PATCH_BUFFER = 256 * 1024 * 1024
/** A patch git cannot print in this time costs the ranges, never the list. Three sources at
 *  this limit still fit the hook's own 10 seconds. */
const PATCH_TIMEOUT_MS = 2000

/** @typedef {{ start: number, count: number }} HunkRange a new-side range; `count` 0 is a deletion after line `start` */
/**
 * @typedef {{ path: string, status: 'added' | 'modified' | 'deleted' | 'untracked',
 *             added: number | null, removed: number | null, ranges: HunkRange[] | null }} HunkFile
 *   the counts are null for a binary file, and `ranges` is null when the patch could not be read
 */

/** @param {string} letter @returns {HunkFile['status']} */
const statusOf = (letter) => (letter === 'A' ? 'added' : letter === 'D' ? 'deleted' : 'modified')

/**
 * The new-side ranges of a `-U0` patch, one list per file, in the patch's own order. Only
 * header lines are read: every content line starts with `+`, `-`, a space or `\`, so neither
 * header can be forged by a file's text.
 * @param {string} patch @returns {HunkRange[][]}
 */
export function patchRanges(patch) {
  /** @type {HunkRange[][]} */
  const files = []
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --')) files.push([])
    const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line)
    if (m !== null) files.at(-1)?.push({ start: Number(m[1]), count: Number(m[2] ?? 1) })
  }
  return files
}

/**
 * One `git diff` source as records. `git diff` prints the files of `--numstat`,
 * `--name-status` and the patch in one order, so the three are joined by position, and a
 * patch that lists a different number of files (an unmerged index) gives no ranges.
 * @param {string} cwd @param {string[]} against @returns {HunkFile[]}
 */
function diffRecords(cwd, against) {
  const flags = ['--no-renames', '--no-ext-diff', '--no-textconv', '--no-color']
  const stats = gitIn(cwd, ['diff', ...flags, '--numstat', '-z', ...against])
    .split('\0')
    .filter(Boolean)
  const names = gitIn(cwd, ['diff', ...flags, '--name-status', '-z', ...against])
    .split('\0')
    .filter(Boolean)
  /** @type {Map<string, HunkFile['status']>} */
  const status = new Map()
  for (let i = 0; i + 1 < names.length; i += 2) status.set(names[i + 1], statusOf(names[i][0]))
  /** @type {HunkRange[][] | null} */
  let ranges = null
  try {
    const patch = execFileSync('git', ['diff', ...flags, '-U0', ...against], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: PATCH_BUFFER,
      timeout: PATCH_TIMEOUT_MS,
    })
    const read = patchRanges(patch)
    if (read.length === stats.length) ranges = read
  } catch {
    // too large or too slow: the list stands without its line numbers
  }
  return stats.map((row, i) => {
    const [added, removed, ...rest] = row.split('\t')
    const path = rest.join('\t')
    const count = (/** @type {string} */ n) => (n === '-' ? null : Number(n))
    return {
      path,
      status: status.get(path) ?? 'modified',
      added: count(added),
      removed: count(removed),
      ranges: ranges?.[i] ?? null,
    }
  })
}

/**
 * The files of reviewChanges(), each with what changed in it, sorted by path. A file two
 * sources name keeps the first one's record: the diff from the merge base, then from HEAD,
 * then the index, then untracked files (whose every line is new).
 * @param {{ cwd?: string, env?: Record<string, string | undefined> }} [opts]
 * @returns {{ files: HunkFile[], base: string | null, mergeBase: string | null }}
 * @throws as reviewChanges() does
 */
export function reviewHunks({ cwd = process.cwd(), env = process.env } = {}) {
  const base = reviewBase(cwd, env)
  /** @type {Map<string, HunkFile>} */
  const out = new Map()
  const sources = [['HEAD'], ['--cached']]
  if (base !== null) sources.unshift([base.mergeBase])
  for (const against of sources) {
    for (const f of diffRecords(cwd, against)) if (!out.has(f.path)) out.set(f.path, f)
  }
  for (const path of gitIn(cwd, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0')) {
    if (path === '' || out.has(path)) continue
    out.set(path, { path, status: 'untracked', added: null, removed: null, ranges: null })
  }
  const files = [...out.values()]
    .filter((f) => reviewed(f.path))
    .sort((a, b) => (a.path < b.path ? -1 : 1))
  return { files, base: base?.ref ?? null, mergeBase: base?.mergeBase ?? null }
}

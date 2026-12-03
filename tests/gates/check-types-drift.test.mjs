// Can-fail proofs for the types-drift gate (template/base/tools/check-types-drift.mjs).
// The gate shells out to the `supabase` CLI, so the suite stubs a fake `supabase` on
// PATH whose behaviour is steered by env flags — hermetic, no Docker, no real stack.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { tempDir } from '../helpers/temp-dir.mjs'

const GATE = fileURLToPath(
  new URL('../../template/base/tools/check-types-drift.mjs', import.meta.url),
)
const COMMITTED = 'packages/platform/supabase/src/database.types.ts'
// The merge gate the static job hands the check to, as this release ships it.
const SHIPPED_WORKFLOW = readFileSync(
  fileURLToPath(new URL('../../template/base/github/workflows/quality-gate.yml', import.meta.url)),
  'utf8',
)
const ENFORCING_RUN = 'node tools/check-types-drift.mjs --require-stack'
const GEN_OUTPUT =
  'export type Database = { public: { Tables: { notes: { Row: { id: string } } } } }\n'

// A fake `supabase` CLI. FAKE_CLI=0 → `--version` fails (CLI absent); FAKE_UP=0 →
// `status` fails (stack down); FAKE_GEN_FAIL=1 → `gen` exits 1; otherwise `gen` prints
// the contents of FAKE_GEN_FILE.
//
// The behaviour lives in a node IMPL and the two shims delegate to it — the house
// pattern (check-native-deps, check-expo-policy, gate-canary-misc, measure-startup all
// do this), because the selftest matrix runs this file on windows-latest too. cmd.exe
// cannot execute an extensionless `#!/bin/sh` script: there is no PATHEXT match and no
// shebang handling, so a POSIX-only fake makes the gate take its CLI-absent SKIP branch
// on Windows and every test that needs a non-skip outcome fails.
const IMPL = `import { readFileSync } from 'node:fs'
import process from 'node:process'
const [cmd] = process.argv.slice(2)
const flag = (name, dflt) => process.env[name] ?? dflt
if (cmd === '--version') {
  if (flag('FAKE_CLI', '1') === '0') process.exit(1)
  console.log('supabase 1.0.0')
} else if (cmd === 'status') {
  if (flag('FAKE_UP', '1') === '0') process.exit(1)
} else if (cmd === 'gen') {
  if (flag('FAKE_GEN_FAIL', '0') === '1') process.exit(1)
  process.stdout.write(readFileSync(process.env.FAKE_GEN_FILE, 'utf8'))
}
process.exit(0)
`

/**
 * @param {{ committed?: string, genOutput?: string, workspace?: boolean, workflow?: string, args?: string[] } & Record<string, string | boolean | string[]>} [opts]
 *   Anything beyond `committed`/`genOutput`/`workspace`/`workflow`/`args` is passed through as an
 *   env flag. CI and HARNESS_REQUIRE_TOOLCHAINS are cleared unless a test sets them: the gate's
 *   verdict on a missing stack depends on that posture, and the selftest runs with CI=true.
 *   `workflow` plants .github/workflows/quality-gate.yml with that text; `args` go to the gate.
 *   `workspace: true` also plants a WORKING fake at node_modules/.bin/supabase (POSIX shim
 *   only), which ignores FAKE_CLI and FAKE_UP, so those flags then steer the PATH fake alone.
 * @returns {{ code: number | null, out: string }}
 */
function run({
  committed,
  genOutput = GEN_OUTPUT,
  workspace = false,
  workflow,
  args = [],
  ...flags
} = {}) {
  const dir = tempDir('nesah-typesdrift-')
  const bin = join(dir, 'bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'impl.mjs'), IMPL)
  writeFileSync(
    join(bin, 'supabase'),
    `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/impl.mjs" "$@"\n`,
  )
  chmodSync(join(bin, 'supabase'), 0o755)
  // CRLF: cmd.exe mis-parses a .cmd file with bare LF line endings.
  writeFileSync(join(bin, 'supabase.cmd'), `@echo off\r\n"${process.execPath}" "%~dp0impl.mjs" %*\r\n`)

  if (workspace) {
    const wsBin = join(dir, 'node_modules', '.bin')
    mkdirSync(wsBin, { recursive: true })
    writeFileSync(
      join(wsBin, 'supabase'),
      `#!/bin/sh\nFAKE_CLI=1 FAKE_UP=1 exec "${process.execPath}" "${join(bin, 'impl.mjs')}" "$@"\n`,
    )
    chmodSync(join(wsBin, 'supabase'), 0o755)
  }

  const genFile = join(dir, 'gen-output.ts')
  writeFileSync(genFile, genOutput)

  if (committed !== undefined) {
    mkdirSync(join(dir, 'packages/platform/supabase/src'), { recursive: true })
    writeFileSync(join(dir, COMMITTED), committed)
  }

  if (workflow !== undefined) {
    mkdirSync(join(dir, '.github/workflows'), { recursive: true })
    writeFileSync(join(dir, '.github/workflows/quality-gate.yml'), workflow)
  }

  const env = {
    ...process.env,
    CI: '',
    HARNESS_REQUIRE_TOOLCHAINS: '',
    FAKE_GEN_FILE: genFile,
    ...flags,
  }
  // Windows spells the variable `Path`; a hard-coded `PATH` key would sit BESIDE the
  // real one rather than replacing it, and `:` is not the separator there either.
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'
  env[pathKey] = `${bin}${delimiter}${env[pathKey] ?? ''}`

  const res = spawnSync(process.execPath, [GATE, ...args], { cwd: dir, encoding: 'utf8', env })
  return { code: res.status, out: `${res.stdout ?? ''}${res.stderr ?? ''}` }
}

test('SKIP: no supabase CLI installed', () => {
  const r = run({ FAKE_CLI: '0', committed: GEN_OUTPUT })
  assert.equal(r.code, 0, r.out)
  assert.ok(r.out.includes('SKIPPED'), r.out)
})

test('SKIP: CLI present but the stack is down', () => {
  const r = run({ FAKE_UP: '0', committed: GEN_OUTPUT })
  assert.equal(r.code, 0, r.out)
  assert.ok(r.out.includes('SKIPPED'), r.out)
})

test('SKIP: stack up but the mirror was never generated (opt-in)', () => {
  const r = run({}) // no committed file
  assert.equal(r.code, 0, r.out)
  assert.ok(r.out.includes('not generated yet'), r.out)
})

test('GREEN: the committed mirror matches the generated types', () => {
  const r = run({ committed: GEN_OUTPUT })
  assert.equal(r.code, 0, r.out)
  assert.ok(r.out.includes('OK'), r.out)
  assert.ok(!r.out.includes('SKIPPED'), r.out)
})

test('GREEN: trailing-whitespace-only differences are normalized away', () => {
  const r = run({ committed: `${GEN_OUTPUT.trimEnd()}\n\n`, genOutput: GEN_OUTPUT })
  assert.equal(r.code, 0, r.out)
  // Exit 0 alone cannot tell a real GREEN from a SKIP — and the gate's own skip line
  // says so ("a skip is not a pass"). Pin the pass, and pin the absence of the skip.
  assert.ok(r.out.includes('OK'), r.out)
  assert.ok(!r.out.includes('SKIPPED'), r.out)
})

test('RED: a stale committed mirror drifts from the live schema', () => {
  const r = run({ committed: 'export type Database = { public: { Tables: {} } }\n' })
  assert.equal(r.code, 1, r.out)
  assert.ok(r.out.includes('stale'), r.out)
})

test('RED: `gen types` fails while the stack is up (a migration broke generation)', () => {
  const r = run({ FAKE_GEN_FAIL: '1', committed: GEN_OUTPUT })
  assert.equal(r.code, 1, r.out)
  assert.ok(r.out.includes('failed while the stack is up'), r.out)
})

// ── No lane skips it (CI's static floor, and the lane that enforces it) ─────────────────
// Through 2.0.10 the gate printed SKIPPED with no stack in EVERY posture, CI's `static` job
// included, and nothing checked the lane its skip line named. Under CI's posture it now hands
// off only to a job the workflow text proves (tools/lib/lane-handoff.mjs), and the enforcing
// job's `--require-stack` turns every cannot-check case into a red.
/** @type {[string, Record<string, string>][]} */
const CI_POSTURES = [
  ['CI=true (the static job)', { CI: 'true' }],
  ['HARNESS_REQUIRE_TOOLCHAINS=1 (validate --ci-parity)', { HARNESS_REQUIRE_TOOLCHAINS: '1' }],
]
for (const [posture, flags] of CI_POSTURES) {
  test(`HAND OFF under ${posture}: no stack, and the shipped quality-gate.yml proves runtime-rls`, () => {
    const r = run({ ...flags, FAKE_UP: '0', committed: GEN_OUTPUT, workflow: SHIPPED_WORKFLOW })
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /^types-drift: HANDED OFF — .*quality-gate\.yml#runtime-rls/m)
    assert.ok(!r.out.includes('SKIPPED'), r.out)
  })

  test(`RED under ${posture}: no stack, and the lane runs the gate without --require-stack`, () => {
    const weakened = SHIPPED_WORKFLOW.replace(`run: ${ENFORCING_RUN}`, 'run: node tools/check-types-drift.mjs')
    assert.notEqual(weakened, SHIPPED_WORKFLOW, 'the shipped workflow no longer runs the enforcing form')
    const r = run({ ...flags, FAKE_UP: '0', committed: GEN_OUTPUT, workflow: weakened })
    assert.equal(r.code, 1, r.out)
    assert.ok(r.out.includes('no lane provably takes the check over'), r.out)
    assert.ok(r.out.includes(`no job runs \`${ENFORCING_RUN}\``), r.out)
    assert.ok(!r.out.includes('SKIPPED'), r.out)
  })
}

// A hand-off is not a pass of this lane, so `validate --ci-parity` must be able to say so: the
// gate records the missing prerequisite (and where it went) in the parity report directory,
// and the run closes by naming it instead of "no gate reported a missing prerequisite".
/** Every record the gate wrote under `dir`. @param {string} dir */
const parityRecords = (dir) =>
  readdirSync(dir).flatMap((name) =>
    readFileSync(join(dir, name), 'utf8')
      .split('\n')
      .filter((l) => l !== '')
      .map((l) => JSON.parse(l)),
  )

test('HAND OFF records the missing prerequisite and the lane it went to (validate --ci-parity)', () => {
  const report = tempDir('epah-parity-')
  const r = run({
    HARNESS_REQUIRE_TOOLCHAINS: '1',
    HARNESS_PARITY_REPORT_DIR: report,
    FAKE_UP: '0',
    committed: GEN_OUTPUT,
    workflow: SHIPPED_WORKFLOW,
  })
  assert.equal(r.code, 0, r.out)
  assert.deepEqual(parityRecords(report), [
    {
      gate: 'types-drift',
      reason:
        'no running supabase stack (`pnpm db:up`); handed off to .github/workflows/quality-gate.yml#runtime-rls',
    },
  ])
})

test('RED legs record the missing prerequisite too (no hand-off; --require-stack)', () => {
  for (const flags of [
    { CI: 'true', FAKE_UP: '0', committed: GEN_OUTPUT },
    { args: ['--require-stack'], FAKE_UP: '0', committed: GEN_OUTPUT },
  ]) {
    const report = tempDir('epah-parity-')
    const r = run({ ...flags, HARNESS_PARITY_REPORT_DIR: report })
    assert.equal(r.code, 1, r.out)
    assert.deepEqual(parityRecords(report), [
      { gate: 'types-drift', reason: 'no running supabase stack (`pnpm db:up`)' },
    ])
  }
})

test('RED under CI=true: no workflow directory at all is no hand-off', () => {
  const r = run({ CI: 'true', FAKE_CLI: '0', committed: GEN_OUTPUT })
  assert.equal(r.code, 1, r.out)
  assert.ok(r.out.includes('(read: no workflow file)'), r.out)
})

test('RED under CI=true: the lane starts no stack before the step', () => {
  const startless = SHIPPED_WORKFLOW.replaceAll('run: supabase start', 'run: echo no stack')
  const r = run({ CI: 'true', FAKE_UP: '0', committed: GEN_OUTPUT, workflow: startless })
  assert.equal(r.code, 1, r.out)
  assert.ok(r.out.includes('with no earlier `supabase start` step'), r.out)
})

test('HAND OFF under CI=true: the stack is up but the mirror was never generated', () => {
  const r = run({ CI: 'true', workflow: SHIPPED_WORKFLOW })
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /^types-drift: HANDED OFF — .*not generated yet/m)
})

test('RED --require-stack (the enforcing lane): the stack is down → FAIL, never SKIPPED', () => {
  const r = run({ args: ['--require-stack'], FAKE_UP: '0', committed: GEN_OUTPUT })
  assert.equal(r.code, 1, r.out)
  assert.ok(r.out.includes('this is the lane that enforces types-drift'), r.out)
  assert.ok(!r.out.includes('SKIPPED') && !r.out.includes('HANDED OFF'), r.out)
})

test('RED --require-stack: no CLI, even under CI with a workflow that would prove a hand-off', () => {
  const r = run({
    args: ['--require-stack'],
    CI: 'true',
    FAKE_CLI: '0',
    committed: GEN_OUTPUT,
    workflow: SHIPPED_WORKFLOW,
  })
  assert.equal(r.code, 1, r.out)
  assert.ok(r.out.includes('no running supabase stack'), r.out)
  assert.ok(!r.out.includes('HANDED OFF'), r.out)
})

test('RED --require-stack: the mirror was never generated', () => {
  const r = run({ args: ['--require-stack'] })
  assert.equal(r.code, 1, r.out)
  assert.ok(r.out.includes('not generated yet'), r.out)
  assert.ok(!r.out.includes('SKIPPED'), r.out)
})

test('GREEN --require-stack: the stack is up and the mirror matches', () => {
  const r = run({ args: ['--require-stack'], committed: GEN_OUTPUT })
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /^types-drift: OK — /m)
})

// ── The FAIL prints a bounded diff (#40) ─────────────────────────────────────────────────
// Through 1.0.3 the gate said only "stale". Supabase CLI 2.118.0 changed its generator's
// output on an unchanged schema, bootstrap-linux went red on an unchanged tree, and nothing
// in the CI log said which lines differed: the Stop hook keeps a failing step's head and
// tail, and the workflow printed the last 150 lines of that. The gate now writes, before its
// unchanged FAIL sentence, each side's line count, the first differing line, and at most
// DIFF_LINES lines of each side from there.

/** Lines of `out` that the gate prints as diff body, by prefix. */
const diffLines = (out, prefix) => out.split(/\r?\n/).filter((l) => l.startsWith(prefix))

/** `n` numbered lines, zero-padded so that no line is a prefix of another. */
const numbered = (tag, n) =>
  Array.from({ length: n }, (_, i) => `${tag}-${String(i + 1).padStart(3, '0')}`)

test('RED (a): a difference at a known line prints its number and both sides, and still says stale', () => {
  const lines = ['// header', 'export type Json = string', 'export type Database = {', '  public: {', '}']
  const generated = [...lines]
  generated[2] = 'export type Database = { graphql_public: {}'
  const r = run({ committed: `${lines.join('\n')}\n`, genOutput: `${generated.join('\n')}\n` })
  assert.equal(r.code, 1, r.out)
  assert.ok(r.out.includes('stale'), r.out)
  assert.match(r.out, /committed 5 lines, generated 5 lines/, r.out)
  assert.match(r.out, /first difference at line 3\b/, r.out)
  assert.ok(r.out.includes('- export type Database = {\n'), r.out)
  assert.ok(r.out.includes('+ export type Database = { graphql_public: {}\n'), r.out)
  // The diff starts AT the first differing line: the two identical lines above it are not
  // body lines, and the lines after it are (the view is "from that line", not one line).
  assert.deepEqual(diffLines(r.out, '- '), ['- export type Database = {', '-   public: {', '- }'])
  assert.deepEqual(diffLines(r.out, '+ '), [
    '+ export type Database = { graphql_public: {}',
    '+   public: {',
    '+ }',
  ])
  // The FAIL sentence is unchanged, word for word, and the diff comes BEFORE it.
  const failAt = r.out.indexOf(
    `types-drift: FAIL — ${COMMITTED} is stale vs the live schema. Run \`pnpm db:types\` and commit the diff.`,
  )
  assert.ok(failAt > r.out.indexOf('first difference at line 3'), r.out)
})

test('RED (b): more than 20 differing lines on each side prints at most 20 of each', () => {
  const committed = numbered('committed', 45)
  const generated = numbered('generated', 60)
  const r = run({ committed: `${committed.join('\n')}\n`, genOutput: `${generated.join('\n')}\n` })
  assert.equal(r.code, 1, r.out)
  assert.ok(r.out.includes('stale'), r.out)
  assert.match(r.out, /committed 45 lines, generated 60 lines/, r.out)
  assert.match(r.out, /first difference at line 1\b/, r.out)
  const minus = diffLines(r.out, '- ')
  const plus = diffLines(r.out, '+ ')
  assert.equal(minus.length, 20, r.out)
  assert.equal(plus.length, 20, r.out)
  assert.deepEqual(minus, committed.slice(0, 20).map((l) => `- ${l}`))
  assert.deepEqual(plus, generated.slice(0, 20).map((l) => `+ ${l}`))
  assert.ok(!r.out.includes('committed-021'), r.out)
  assert.ok(!r.out.includes('generated-021'), r.out)
})

test('RED: a side that ends before the first difference says so instead of printing nothing', () => {
  const r = run({ committed: 'a\nb\n', genOutput: 'a\nb\nc\nd\n' })
  assert.equal(r.code, 1, r.out)
  assert.match(r.out, /committed 2 lines, generated 4 lines/, r.out)
  assert.match(r.out, /first difference at line 3\b/, r.out)
  assert.deepEqual(diffLines(r.out, '- '), [])
  assert.deepEqual(diffLines(r.out, '+ '), ['+ c', '+ d'])
  assert.match(r.out, /committed: no line 3 \(it has 2 lines\)/, r.out)
})

test('RED: an empty committed file (a `pnpm db:types` whose generation failed) says it has no lines', () => {
  // `pnpm db:types` redirects into the file, so a failed generation leaves it empty.
  const r = run({ committed: '', genOutput: 'a\nb\n' })
  assert.equal(r.code, 1, r.out)
  assert.ok(r.out.includes('stale'), r.out)
  assert.match(r.out, /committed 0 lines, generated 2 lines; first difference at line 1\b/, r.out)
  assert.match(r.out, /committed: no line 1 \(it has 0 lines\)/, r.out)
  assert.deepEqual(diffLines(r.out, '+ '), ['+ a', '+ b'])
})

test('RED: a line that differs only in trailing spaces is named, since the log cannot show it', () => {
  // Only the WHOLE text's trailing whitespace is normalised; a whitespace-only line inside
  // the file is part of what the generator writes, so it is compared, and `- ` / `+ ` alone
  // would print two lines that look identical.
  const r = run({ committed: '\na\n  \nb\n', genOutput: '\na\n\nb\n' })
  assert.equal(r.code, 1, r.out)
  assert.ok(r.out.includes('stale'), r.out)
  assert.match(r.out, /first difference at line 3\b/, r.out)
  assert.match(r.out, /line 3 differs only in trailing whitespace/, r.out)
})

test('GREEN (c): a line-ending-only difference (CRLF against LF) passes and prints no diff', () => {
  const lf = numbered('line', 30).join('\n')
  const r = run({ committed: `${lf.replaceAll('\n', '\r\n')}\r\n`, genOutput: `${lf}\n` })
  assert.equal(r.code, 0, r.out)
  assert.ok(r.out.includes('OK'), r.out)
  assert.ok(!r.out.includes('SKIPPED'), r.out)
  assert.ok(!r.out.includes('first difference'), r.out)
  assert.deepEqual(diffLines(r.out, '- '), [])
  assert.deepEqual(diffLines(r.out, '+ '), [])
})

// ── The workspace CLI first (1.0.4, #43) ─────────────────────────────────────────────────
// Through 1.0.3 the gate looked `supabase` up on the session's PATH only, while its own
// remedy (`pnpm db:types`) and every CI job ran the catalog-pinned copy in node_modules/.bin.
// Different CLI versions generate different output, so on a machine with another global CLI
// the gate could red a mirror `pnpm db:types` had just written, and on one with none it
// skipped with the stack up. It now puts the workspace copy first when it exists. POSIX only:
// on win32 .bin holds .cmd shims the gate's lookup cannot start, so the helper leaves PATH
// as it is there (tests/gates/supabase-cli.test.mjs proves that branch on both legs).
const POSIX = process.platform !== 'win32'
if (!POSIX) console.log('# SKIPPED the workspace-CLI case in check-types-drift.test.mjs: POSIX-only (#!/bin/sh fake)')

test(
  'GREEN: a working workspace CLI is used ahead of a failing PATH CLI (#43)',
  { skip: POSIX ? false : 'POSIX-only: the workspace fake is a #!/bin/sh script' },
  () => {
    const r = run({ workspace: true, FAKE_CLI: '0', committed: GEN_OUTPUT })
    assert.equal(r.code, 0, r.out)
    assert.ok(r.out.includes('OK'), r.out)
    assert.ok(!r.out.includes('SKIPPED'), r.out)
  },
)

test(
  'RED: the workspace CLI judges a stale mirror even when the PATH CLI is absent (#43)',
  { skip: POSIX ? false : 'POSIX-only: the workspace fake is a #!/bin/sh script' },
  () => {
    const r = run({ workspace: true, FAKE_CLI: '0', committed: 'export type Database = {}\n' })
    assert.equal(r.code, 1, r.out)
    assert.ok(r.out.includes('stale'), r.out)
  },
)

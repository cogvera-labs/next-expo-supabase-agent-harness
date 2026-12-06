// THE EDGE FUNCTION SPLIT AND ITS REACH (1.1.0, #78).
//
// supabase/functions/delete-account/index.ts held every decision the function makes, and it
// imports a jsr: specifier and starts a server as it loads, so no Node-side check could reach
// it. 1.1.0 splits it: handler.ts holds the decisions and takes its clients and environment as
// parameters; index.ts is a Deno.serve shell. This file pins the shape that makes the split
// worth having, and the config that turns it into reach:
//   - handler.ts names no Deno global and imports nothing at runtime (its one import is
//     type-only), so vitest can run it in plain Node;
//   - index.ts is the shell: it imports the handler and calls Deno.serve, and nothing else;
//   - vitest.config.ts DERIVES the Edge Function suites and the measured directories from the
//     tree, executed here over fixture trees: a `deno test` file is never collected, and a
//     directory with no vitest suite is never measured (so an install's existing untested
//     helper cannot weigh on the aggregate floor);
//   - the ADR's traceability rows name tests that exist;
//   - the 1.1.0 record withholds the new files from `update` and tells an existing install,
//     through a seededSourceFixes probe the v1.0.3 index.ts matches, how to pull them.
//
// The cases that read TypeScript source (the shape of handler.ts and index.ts, and the
// evaluated vitest.config.ts) run through tsTest, which loads the root's own `typescript`: where
// it is not installed (selftest.yml's installer-unit runs the suite with no install) they SKIP
// loudly by name, and under HARNESS_TEST_REQUIRE_TYPESCRIPT=1 (lint.yml's machinery-lint, which
// installs the root) a compiler that cannot load FAILS. The #76 convention (i18n-tree.test.mjs).
import assert from 'node:assert/strict'
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { probeMatchesBroken } from '../../installer/lib/migrations.mjs'
import { edgeSuiteDirs } from '../../template/base/tools/lib/mutation-critical.mjs'
import { tempDir } from '../helpers/temp-dir.mjs'

/** The root's `typescript`, or null where nothing is installed. */
const ts = await import('typescript').then(
  (m) => m.default ?? m,
  () => null,
)
const REQUIRE_TS = process.env.HARNESS_TEST_REQUIRE_TYPESCRIPT === '1'

/** A case that needs the compiler: skipped loudly without it, failed if this lane requires it. */
function tsTest(name, fn) {
  if (ts !== null) return test(name, fn)
  if (REQUIRE_TS) {
    return test(name, () =>
      assert.fail('typescript cannot be imported, and HARNESS_TEST_REQUIRE_TYPESCRIPT=1 says this lane reads the TypeScript source'),
    )
  }
  return test(
    name,
    {
      skip: 'typescript is not installed here (selftest.yml installer-unit runs with no install); lint.yml machinery-lint runs this case with the compiler',
    },
    fn,
  )
}

const REPO = fileURLToPath(new URL('../../', import.meta.url))
const FN = join(REPO, 'template', 'stack', 'supabase', 'functions', 'delete-account')
const read = (...p) => readFileSync(join(...p), 'utf8')
const MIGRATIONS = JSON.parse(read(REPO, 'template', 'migrations.json'))

/** Every fixture this file makes, removed when it ends. @type {string[]} */
const made = []
after(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true })
})

/** Source with comments and string/template literals blanked, so prose cannot satisfy a scan. */
function codeOnly(src) {
  const out = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, removeComments: true },
  }).outputText
  return out.replace(/(['"`])(?:\\.|(?!\1)[^\\])*\1/g, '""')
}

tsTest('handler.ts names no Deno global and imports nothing at runtime (vitest runs it in Node)', () => {
  const src = read(FN, 'handler.ts')
  const code = codeOnly(src)
  assert.doesNotMatch(code, /\bDeno\b/, 'handler.ts reaches a Deno global, so Node cannot run it')
  // Transpiling erases a type-only import; what survives is what Node would have to resolve.
  const runtime = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText
  assert.doesNotMatch(runtime, /^\s*import\s/m, 'handler.ts has a runtime import')
  assert.doesNotMatch(src, /['"](?:jsr|npm):/, 'handler.ts names a jsr:/npm: specifier')
  assert.match(src, /^import type \{ SupabaseClient \} from '@supabase\/supabase-js'$/m)
})

tsTest('index.ts is the shell: the handler, the runtime binding, and nothing else', () => {
  const code = codeOnly(read(FN, 'index.ts'))
  const imports = [...read(FN, 'index.ts').matchAll(/^import .* from '([^']+)'$/gm)].map((m) => m[1])
  assert.deepEqual(imports, ['@supabase/supabase-js', './handler.ts'])
  assert.match(code, /Deno\.serve\(createDeleteAccountHandler\(/)
  // No decision is taken here: no branch, no loop, no query.
  assert.doesNotMatch(code, /\bif\s*\(|\bfor\s*\(|\?\?|\.from\(|deleteUser/, code)
})

test('deno.json pins supabase-js to one release, and the lock beside it records that release', () => {
  const config = JSON.parse(read(FN, 'deno.json'))
  const target = config.imports['@supabase/supabase-js']
  assert.match(target, /^jsr:@supabase\/supabase-js@\d+\.\d+\.\d+$/)
  const lock = JSON.parse(read(FN, 'deno.lock'))
  assert.ok(Object.hasOwn(lock.specifiers, target), `deno.lock does not resolve ${target}`)
})

// KNIP LEAVES THE SHELLS' RESOLUTION TO DENO (2.0.13). knip 6.52.0 (2026-12-05) added a
// Supabase plugin: a workspace whose package.json lists `supabase` or `@supabase/supabase-js`
// (the root lists both) gets every supabase/functions/<fn>/index.ts as a PRODUCTION entry, and
// the plugin never reads the deno.json beside it. The shell's bare '@supabase/supabase-js' is an
// alias that deno.json maps to jsr:, so `knip --strict` reported an unlisted Node dependency and
// every fresh scaffold's dead-code step went red. No lane pins knip, so this reads the fix rather
// than waiting for whichever knip a lane resolves.
// SOURCE: knip 6.52.0 dist/plugins/supabase/index.js, dist/ConfigurationChief.js
// getIgnoreIssues (the root workspace's own ignoreIssues is never applied); knip 6.25.0
// dist/schema/configuration.js (a workspace's keys are strict, so an unknown plugin key rejects
// the whole config)
const KNIP_WORKSPACE_FIELDS = new Set([
  'entry',
  'project',
  'paths',
  'ignore',
  'ignoreFiles',
  'ignoreBinaries',
  'ignoreDependencies',
  'ignoreMembers',
  'ignoreUnresolved',
  'ignoreExportsUsedInFile',
  'ignoreIssues',
  'includeEntryExports',
])

test("TEMPLATE — knip.json lifts only knip's resolution verdicts from the Deno tree, in a form every knip on the ^6.25.0 floor reads", () => {
  const knip = JSON.parse(read(REPO, 'template', 'base', 'knip.json'))
  // Exactly the two verdicts that depend on resolving a specifier, over the Deno tree, and at the
  // TOP level: knip applies every workspace's ignoreIssues except the root workspace's own.
  assert.deepEqual(knip.ignoreIssues, { 'supabase/functions/**': ['unlisted', 'unresolved'] })
  for (const [name, ws] of Object.entries(knip.workspaces)) {
    assert.equal(ws.ignoreIssues, undefined, `${name}: a workspace ignoreIssues (the root's is never applied)`)
    // Not the other two ways to silence it: `ignore` drops every verdict on the tree, and
    // ignoreDependencies would claim the jsr: alias is a Node dependency, root-wide.
    for (const glob of [ws.ignore ?? []].flat()) {
      assert.ok(!glob.startsWith('supabase/'), `${name}: ignore ${glob} silences every knip verdict there`)
    }
  }
  assert.ok(
    !(knip.workspaces['.'].ignoreDependencies ?? []).includes('@supabase/supabase-js'),
    'the root must not list the Deno alias as an ignored Node dependency',
  )
  // The reason still holds on the shipped tree: each shell the plugin enters (its pattern is
  // supabase/functions/[a-zA-Z]*/index.ts) imports the alias, and its deno.json maps the alias
  // to jsr:, which no Node resolver reads.
  const fns = join(REPO, 'template', 'stack', 'supabase', 'functions')
  const shells = readdirSync(fns, { withFileTypes: true }).filter((d) => d.isDirectory() && /^[a-zA-Z]/.test(d.name))
  assert.ok(shells.length > 0, 'the template ships no Edge Function, so nothing here is read')
  for (const d of shells) {
    assert.match(read(fns, d.name, 'index.ts'), /from '@supabase\/supabase-js'/, d.name)
    assert.match(JSON.parse(read(fns, d.name, 'deno.json')).imports['@supabase/supabase-js'], /^jsr:/, d.name)
  }
  // Portable: no plugin key anywhere. A knip before 6.52.0 does not know `supabase`, and an
  // unknown key in a workspace rejects the whole config, so `"supabase": false` would turn every
  // install still locked to an older knip red at dead-code once `update` re-plants this owned file.
  assert.deepEqual(Object.keys(knip).sort(), ['$schema', 'ignoreIssues', 'workspaces'])
  for (const [name, ws] of Object.entries(knip.workspaces)) {
    for (const key of Object.keys(ws)) {
      assert.ok(KNIP_WORKSPACE_FIELDS.has(key), `${name}: "${key}" is not a knip workspace field every ^6.25.0 knip reads`)
    }
  }
})

// ── vitest.config.ts, executed ──────────────────────────────────────────────────────────

/**
 * Evaluate the SHIPPED vitest.config.ts with its root at `dir`: transpiled by TypeScript,
 * `vitest/config` replaced by an identity defineConfig, written into `dir` so the config's own
 * `new URL('.', import.meta.url)` resolves there.
 */
async function loadConfig(dir) {
  const stub = join(dir, 'vitest-config-stub.mjs')
  writeFileSync(stub, 'export const defineConfig = (config) => config\n')
  const js = ts
    .transpileModule(read(REPO, 'template', 'base', 'vitest.config.ts'), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    })
    .outputText.replace(/from ['"]vitest\/config['"]/, `from '${pathToFileURL(stub).href}'`)
  const file = join(dir, 'vitest.config.mjs')
  writeFileSync(file, js)
  const config = (await import(pathToFileURL(file).href)).default
  const unitNode = config.test.projects.find((p) => p?.test?.name === 'unit-node')
  return { include: unitNode.test.include, coverage: config.test.coverage.include }
}

function tree(files) {
  const dir = tempDir('nsah-vitest-edge-')
  made.push(dir)
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true })
    writeFileSync(join(dir, rel), text)
  }
  return dir
}

const VITEST_SUITE = "import { expect, it } from 'vitest'\nit('x', () => { expect(1).toBe(1) })\n"
const DENO_SUITE = "import { assertEquals } from 'jsr:@std/assert'\nDeno.test('x', () => assertEquals(1, 1))\n"

tsTest('vitest.config.ts collects every vitest suite under supabase/functions, and never a `deno test` file', async () => {
  const dir = tree({
    'supabase/functions/fn/handler.ts': 'export const x = 1\n',
    'supabase/functions/fn/handler.test.ts': VITEST_SUITE,
    'supabase/functions/fn/index.ts': 'Deno.serve(() => new Response())\n',
    'supabase/functions/legacy/index.ts': 'Deno.serve(() => new Response())\n',
    'supabase/functions/legacy/index.test.ts': DENO_SUITE,
    'supabase/functions/nested/lib/deep.test.ts': VITEST_SUITE.replace("'vitest'", '"vitest"'),
    'supabase/functions/node_modules/pkg/x.test.ts': VITEST_SUITE,
    'supabase/functions/_shared/cors.ts': 'export const cors = {}\n',
  })
  const { include, coverage } = await loadConfig(dir)
  const edge = include.filter((p) => p.startsWith('supabase/'))
  assert.deepEqual(edge, [
    'supabase/functions/fn/handler.test.ts',
    'supabase/functions/nested/lib/deep.test.ts',
  ])
  // Measured: the directories holding a vitest suite. NOT legacy/ (its only test is a Deno
  // test) and NOT _shared/ (no suite at all) — an install's untested helper stays out of the
  // aggregate, and diff-coverage names it when it changes.
  assert.deepEqual(
    coverage.filter((p) => p.startsWith('supabase/')),
    ['supabase/functions/fn/**/*.ts', 'supabase/functions/nested/**/*.ts'],
  )
  // The mutation lane's scoper reads the same tree the same way (tools/lib/mutation-critical.mjs
  // edgeSuiteDirs): a directory it lets Stryker mutate is exactly one vitest measures.
  assert.deepEqual(
    [...edgeSuiteDirs(dir)].map((d) => `${d}/**/*.ts`),
    coverage.filter((p) => p.startsWith('supabase/')),
  )
})

tsTest('vitest.config.ts with no supabase/functions at all: no Edge Function entry, and the config still loads', async () => {
  const { include, coverage } = await loadConfig(tree({ 'README.md': 'x\n' }))
  assert.equal(include.filter((p) => p.startsWith('supabase/')).length, 0)
  assert.equal(coverage.filter((p) => p.startsWith('supabase/')).length, 0)
  assert.ok(include.includes('packages/*/src/**/*.test.ts'), 'the rest of unit-node is untouched')
})

tsTest('the SHIPPED tree: the delete-account suite runs and its directory is measured', async () => {
  const dir = tree({
    'supabase/functions/delete-account/handler.test.ts': read(FN, 'handler.test.ts'),
    'supabase/functions/delete-account/handler.ts': read(FN, 'handler.ts'),
  })
  const { include, coverage } = await loadConfig(dir)
  assert.ok(include.includes('supabase/functions/delete-account/handler.test.ts'), include.join(', '))
  assert.ok(coverage.includes('supabase/functions/delete-account/**/*.ts'), coverage.join(', '))
})

// ── the ADR names tests that exist ──────────────────────────────────────────────────────

test("the account-deletion ADR's traceability rows name handler.test.ts cases that exist", () => {
  const adr = read(REPO, 'template', 'base', 'docs', 'adr', '20260720-account-deletion.md')
  const suite = read(FN, 'handler.test.ts')
  const row = adr.split('\n').find((l) => l.startsWith("| Only the caller's account dies |"))
  assert.ok(row, 'the ADR lost its "Only the caller\'s account dies" row')
  const ids = [...adr.matchAll(/`(?:handler\.test\.ts )?> ([^`]+)`/g)].map((m) => m[1])
  assert.ok(ids.length >= 4, `expected the handler test ids in the ADR, got ${String(ids.length)}`)
  assert.match(row, /handler\.test\.ts > /, 'the row names no test id')
  for (const id of ids) assert.ok(suite.includes(`'${id}'`), `the ADR names a test that does not exist: ${id}`)
})

// ── the 1.1.0 record: withheld from `update`, and a fix instruction for existing installs ─

test('the 1.1.0 record withholds the new function files and parks a fix the v1.0.3 index.ts matches', () => {
  const record = MIGRATIONS['1.1.0']
  for (const f of ['handler.ts', 'handler.test.ts', 'deno.json', 'deno.lock']) {
    assert.ok(
      record.seedOnInitOnly.includes(`supabase/functions/delete-account/${f}`),
      `${f} is not seedOnInitOnly: update would plant it into every existing install`,
    )
  }
  const fix = record.seededSourceFixes.find((f) => f.gate === 'lint')
  assert.ok(fix, 'no seededSourceFixes entry pairs the lint exemption')
  const v103 = read(REPO, 'tests', 'fixtures', 'released', '1.0.3', 'delete-account-index.ts.txt')
  for (const probe of fix.probes) {
    assert.equal(probe.path, 'supabase/functions/delete-account/index.ts')
    assert.equal(probeMatchesBroken(v103, probe.brokenWhen), true, 'the v1.0.3 index.ts must read as unfixed')
    assert.equal(probeMatchesBroken(read(FN, 'index.ts'), probe.brokenWhen), false, 'the 1.1.0 shell must read as fixed')
  }
  assert.deepEqual(
    [...fix.paths].sort(),
    ['deno.json', 'deno.lock', 'handler.test.ts', 'handler.ts', 'index.ts'].map((f) => `supabase/functions/delete-account/${f}`),
  )
})

test('eslint.config.mjs: the 2.0.0 cut removed the dated exemption, so the complexity block reaches every function file', () => {
  // 1.1.0 parked the delete-account split for existing installs (the seededSourceFixes entry
  // above) and exempted the seeded 1.0.x shell from the complexity block for one release, under
  // the register row edge-functions-complexity-seeded-exemption. The row's discharge is the
  // exemption's removal, owed by the first release at or past 1.2.0: this lineage's 2.0.0.
  const config = read(REPO, 'template', 'base', 'eslint.config.mjs')
  assert.equal(config.match(/supabase\/functions\/delete-account\/index\.ts/g), null, 'the dated exemption is still in the config')
  assert.match(
    config,
    /files: \['supabase\/functions\/\*\*\/\*\.ts'\],\n {4}plugins: \{ sonarjs, local: localRules \},\n {4}rules: \{\n {6}'sonarjs\/cognitive-complexity': \['error', 15\],/,
    'the complexity block must cover every function file with no ignores',
  )
  assert.match(config, /^ {6}'supabase\/\*',\n {6}'!supabase\/functions\/',$/m, 'the global ignore must let supabase/functions back in')
  assert.doesNotMatch(config, /edge-functions-complexity-seeded-exemption/)
  // The discharge closes the row: no register row may still name the exemption.
  const obligations = JSON.parse(read(REPO, 'scripts', 'obligations.json'))
  assert.equal(obligations.obligations.some((r) => r.id === 'edge-functions-complexity-seeded-exemption'), false)
})

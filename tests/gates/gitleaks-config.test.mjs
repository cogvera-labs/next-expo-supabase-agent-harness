// The e2ee module's own test holds a published AES-GCM key, and gitleaks' default rule reads
// it as a credential: through 2.0.x the first commit after enabling the module was refused on
// any machine with gitleaks installed (#344).
//
// Two halves. What the shipped configuration says is asserted everywhere. What gitleaks does
// with it needs the binary, so those cases SKIP by name where it is absent, and
// HARNESS_TEST_REQUIRE_GITLEAKS=1 (selftest.yml's modules lane, which installs the pinned
// one) turns the skip into a failure.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { tempDir } from '../helpers/temp-dir.mjs'

const TEMPLATE = fileURLToPath(new URL('../../template/', import.meta.url))
const CONFIG = join(TEMPLATE, 'base/gitleaks.toml')
const VECTORS = 'packages/platform/crypto/src/webcrypto-provider.test.ts'
const vectors = readFileSync(join(TEMPLATE, 'modules/e2ee', VECTORS), 'utf8')
const PUBLISHED_KEY = 'feffe9928665731c6d6a8f9467308308feffe9928665731c6d6a8f9467308308'

const installed = spawnSync('gitleaks', ['version'], { encoding: 'utf8' }).status === 0
const required = process.env.HARNESS_TEST_REQUIRE_GITLEAKS === '1'
const needsGitleaks = {
  skip: !installed && !required && 'gitleaks is not installed; the modules lane in selftest.yml runs this case',
}

/** The rule ids gitleaks reports for one file under the shipped configuration. */
function findings(content) {
  const dir = tempDir('gitleaks-config-')
  mkdirSync(dirname(join(dir, VECTORS)), { recursive: true })
  writeFileSync(join(dir, VECTORS), content)
  const args = ['dir', '.', '--config', CONFIG, '--no-banner', '--report-format', 'json', '--report-path', 'report.json']
  const r = spawnSync('gitleaks', args, { cwd: dir, encoding: 'utf8' })
  assert.equal(r.error, undefined, 'gitleaks is required here and is not installed')
  return JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8')).map((f) => f.RuleID)
}

test('the published AES-GCM key is exempt by its value, and no path is exempt with it', () => {
  assert.ok(vectors.includes(PUBLISHED_KEY), 'the module no longer holds the vector this exemption is for')
  const block = readFileSync(CONFIG, 'utf8')
    .split(/^(?=\[\[)/m)
    .find((b) => b.includes(PUBLISHED_KEY))
  assert.ok(block, 'gitleaks.toml does not exempt the vector')
  assert.ok(block.includes(`'''^${PUBLISHED_KEY}$'''`), `not anchored to the whole value:\n${block}`)
  // Watched on 8.30.1: a `paths` entry exempts the whole file from every rule, whatever
  // `regexes` or `condition` sit beside it.
  assert.doesNotMatch(block, /^paths\s*=/m, block)
})

test("the e2ee module's vectors pass the scan the scaffold ships", needsGitleaks, () => {
  assert.deepEqual(findings(vectors), [])
})

test('a different key pasted into the same file is still reported', needsGitleaks, () => {
  const other = createHash('sha256').update('a fixture, not a key').digest('hex')
  assert.ok(findings(vectors.replaceAll(PUBLISHED_KEY, other)).includes('generic-api-key'))
})

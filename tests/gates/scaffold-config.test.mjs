// Two settings in the shipped configuration that nothing in a scaffold's own chain would miss
// if they went away: the scaffold would still be green, and the project would find out later.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const template = (path) => readFileSync(new URL(`../../template/${path}`, import.meta.url), 'utf8')
const code = (source) => source.replace(/^\s*\/\/.*$/gm, '')

// #316: `next dev` writes an apps/web/AGENTS.md of its own, twice over: one block for
// `agentRules`, another for `experimental.agentUpgrade`. Either one left on dirties the tree,
// so both copies of the config turn both off. scripts/ci/next-dev-clean.mjs runs the real
// server over a scaffold in selftest.yml's bootstrap-linux job; this is the cheap half.
for (const layer of ['stack', 'demo']) {
  test(`${layer}/apps/web/next.config.ts: next dev is told to write no agent files`, () => {
    const config = code(template(`${layer}/apps/web/next.config.ts`))
    assert.match(config, /^ {2}agentRules: false,$/m)
    assert.match(config, /^ {2}experimental: \{ agentUpgrade: false \},$/m)
  })
}

// `enable` and `update` park an incoming file under .harness/pending/ when yours has changed.
// A parked .ts or .tsx belongs to no tsconfig, so type-aware lint reported it as an error and
// `pnpm lint` stayed red until the file was merged. ESLint does not read .gitignore, which is
// what keeps the same directory out of Biome and knip.
test('eslint.config.mjs ignores .harness/pending/, where updates are parked, and no more of .harness/', () => {
  const config = code(template('base/eslint.config.mjs'))
  const ignores = config.slice(config.indexOf('ignores: ['), config.indexOf(']', config.indexOf('ignores: [')))
  assert.deepEqual(ignores.match(/'\.harness[^']*'/g), ["'.harness/pending/**'"])
})

// What the CLI says about its own arguments (2.1.0, #341). parseArgs used to run outside the
// block that turns an error into `error: <message>`, so a mistyped option printed Node's
// stack trace, and `--version` was one of the options it did not know.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { tempDir } from '../helpers/temp-dir.mjs'

const CLI = fileURLToPath(new URL('../../installer/cli.mjs', import.meta.url))
const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))

/** The CLI in an empty directory, so a command that ran by mistake has nothing to change. */
const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: tempDir('cli-args-'), encoding: 'utf8' })

test('--version prints the package version and nothing else, with or without a command', () => {
  for (const args of [['--version'], ['init', '--version']]) {
    const r = cli(...args)
    assert.equal(r.status, 0, r.stderr)
    assert.equal(r.stdout, `${version}\n`)
    assert.equal(r.stderr, '')
  }
})

test('an argument the CLI cannot read is one error line and a pointer to --help, never a stack trace', () => {
  /** @type {Array<[string[], RegExp]>} */
  const cases = [
    [['--verison'], /^error: Unknown option '--verison'\n/],
    [['init', '--with-dmeo'], /^error: Unknown option '--with-dmeo'\n/],
    [['-v'], /^error: Unknown option '-v'\n/],
    [['init', '--dir'], /^error: Option '--dir <value>' argument missing\n/],
    [['init', '--yes=1'], /^error: Option '--yes' does not take an argument\n/],
  ]
  for (const [args, says] of cases) {
    const r = cli(...args)
    assert.equal(r.status, 1, `${args.join(' ')}\n${r.stderr}`)
    assert.match(r.stderr, says)
    assert.match(r.stderr, /--help/)
    assert.doesNotMatch(r.stderr, /^\s+at /m, r.stderr)
    assert.doesNotMatch(r.stderr, /ERR_PARSE_ARGS|node:internal/, r.stderr)
    assert.equal(r.stdout, '')
  }
})

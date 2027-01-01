// The two device tools start adb and maestro with an argument list (2.1.0, #288). Through
// 2.0.x they built one string for a shell, so a `$(…)` in a project's own scheme, identifier
// or journey name ran as a command. The Windows half is asserted here by injection, and run
// for real by the Windows leg of the suite, whose stub tools are .cmd files.
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { deviceCommand, runTool, toolCommand } from '../../template/base/tools/lib/spawn-tool.mjs'
import { tempDir } from '../helpers/temp-dir.mjs'

test('off Windows a tool is started by name, with its arguments untouched', () => {
  const args = ['shell', 'a b', '$(touch x)', '`id`', '"', '&&']
  assert.deepEqual(toolCommand('adb', args, { platform: 'linux', env: { PATH: '/nowhere' } }), {
    file: 'adb',
    args,
    options: {},
  })
})

test('on Windows an .exe is started directly, and a .cmd or .bat goes through cmd.exe, escaped', () => {
  const dir = tempDir('spawn-tool-')
  writeFileSync(join(dir, 'adb.exe'), '')
  writeFileSync(join(dir, 'maestro.bat'), '')
  const env = { PATH: `C:\\nowhere;${dir}`, comspec: 'C:\\Windows\\system32\\cmd.exe' }
  assert.deepEqual(toolCommand('adb', ['devices'], { platform: 'win32', env }), {
    file: join(dir, 'adb.exe'),
    args: ['devices'],
    options: {},
  })
  const shim = toolCommand('maestro', ['test', 'a&b "c".yaml'], { platform: 'win32', env })
  assert.equal(shim.file, env.comspec)
  assert.deepEqual(shim.options, { windowsVerbatimArguments: true })
  assert.deepEqual(shim.args.slice(0, 3), ['/d', '/s', '/c'])
  // No character cmd.exe acts on is left bare: each one follows a caret, which the batch
  // file's own `%*` strips a second time.
  const line = shim.args[3]
  assert.ok(line.includes('^^^&'), line)
  assert.doesNotMatch(line.slice(1, -1), /(?<!\^)[&|<>()%!;]/, line)
  // A path given in full is resolved by extension, as the ~/.maestro fallback needs.
  const full = toolCommand(join(dir, 'maestro'), [], { platform: 'win32', env })
  assert.ok(full.args[3].includes('maestro.bat'), full.args[3])
  // Found nowhere: the name is left for spawn to fail on, never handed to a shell.
  assert.equal(toolCommand('ghost', [], { platform: 'win32', env }).file, 'ghost')
})

test("a value for the device's shell is one quoted word there, whatever it holds", () => {
  assert.equal(
    deviceCommand(['am', 'force-stop'], "it's $(id)"),
    "am force-stop 'it'\\''s $(id)'",
  )
})

test('runTool hands back what the tool printed, and a missing tool is an error rather than a throw', () => {
  const dir = tempDir('spawn-tool-')
  const script = join(dir, 'echo.mjs')
  writeFileSync(script, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))\n')
  const args = [`$(touch ${join(dir, 'ran')})`, 'a  b', '"q"']
  const r = runTool(process.execPath, [script, ...args])
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(JSON.parse(r.stdout), args)
  assert.ok(!existsSync(join(dir, 'ran')))
  const missing = runTool('no-such-tool-on-this-machine', [])
  assert.notEqual(missing.status, 0)
  assert.ok(missing.error, 'a tool that is not installed must say so')
})

test('neither device tool starts a shell', () => {
  for (const name of ['check-e2e-device.mjs', 'measure-startup.mjs']) {
    const source = readFileSync(new URL(`../../template/base/tools/${name}`, import.meta.url), 'utf8')
    assert.doesNotMatch(source, /shell:\s*true|\bexecSync\(/, name)
  }
})

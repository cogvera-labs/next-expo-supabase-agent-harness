// Can-fail proofs for the device e2e runner (template/base/tools/check-e2e-device.mjs).
// Fixture-driven with STUB maestro/adb shims on PATH (sh wrapper + .cmd twin, the
// Windows-matrix pattern every stub-CLI gate test here uses): the runner's failure
// propagation, per-flow evidence capture, flow discovery from the ROUTES manifest,
// the generated sweep/perf-harness phases, and the skip-local/fail-closed-CI
// asymmetry are all pinned by spawning the REAL script. What no repo test can prove
// — a real emulator honoring a real flow — is the maestro-smoke selftest job's job.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { tempDir } from '../helpers/temp-dir.mjs'

const RUNNER = fileURLToPath(
  new URL('../../template/base/tools/check-e2e-device.mjs', import.meta.url),
)

// One node implementation impersonates BOTH tools (argv[2] carries which name the
// shell shim was invoked as): `maestro test …` logs its invocation and exits per
// behavior.json; `adb …` answers logcat/screencap so evidence capture has bytes.
const IMPL = `import { appendFileSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
const here = dirname(fileURLToPath(import.meta.url))
const spec = JSON.parse(readFileSync(join(here, 'behavior.json'), 'utf8'))
const tool = process.argv[2]
const args = process.argv.slice(3)
// A wedged device: the call does not answer for a minute, longer than the runner may wait.
if ((spec.wedged ?? []).includes(args[0])) await new Promise((done) => setTimeout(done, 60_000))
if (tool === 'maestro') {
  if (args.includes('--version')) { console.log('stub 0.0.0'); process.exit(0) }
  if (args[0] === 'hierarchy') { console.log(spec.hierarchy ?? ''); process.exit(0) }
  const flow = args[args.length - 1]
  appendFileSync(join(here, 'invocations.log'), 'maestro ' + args.join(' ') + '\\n')
  const name = flow.split(/[\\\\/]/).pop()
  if ((spec.failFlows ?? []).some((f) => name === f)) {
    console.error('stub maestro: flow assertion failed in ' + name)
    process.exit(1)
  }
  process.exit(0)
}
if (tool === 'adb') {
  appendFileSync(join(here, 'invocations.log'), 'adb ' + args.join(' ') + '\\n')
  if (args[0] === 'get-serialno') { console.log(spec.serial ?? 'R5CT10ABCDE'); process.exit(0) }
  if (args.join(' ').startsWith('logcat -d')) { console.log(spec.logcat ?? 'stub logcat line'); process.exit(0) }
  process.exit(0)
}
console.error('stub impl: unknown tool ' + String(tool))
process.exit(1)
`

function writeShims(dir, behavior) {
  const bin = join(dir, 'fakebin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'impl.mjs'), IMPL)
  writeFileSync(join(bin, 'behavior.json'), JSON.stringify(behavior))
  for (const tool of ['maestro', 'adb']) {
    writeFileSync(
      join(bin, tool),
      `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/impl.mjs" ${tool} "$@"\n`,
    )
    chmodSync(join(bin, tool), 0o755)
    writeFileSync(
      join(bin, `${tool}.cmd`),
      `@echo off\r\n"${process.execPath}" "%~dp0impl.mjs" ${tool} %*\r\n`,
    )
  }
  return bin
}

const ROUTES_TS = `export const ROUTES = [
  { id: 'home', titleKey: 'route.home', path: '/', states: {} },
  { id: 'matrix', titleKey: 'route.matrix', path: '/matrix', states: {} },
] as const satisfies readonly RouteEntry[]
`
const IDENTITY_JSON = JSON.stringify({
  appIdentifier: 'com.example.stub',
  scheme: 'stubapp',
  easProjectId: 'x',
})
const BUDGET_JSON = JSON.stringify({
  tabSwitchMs: { median: 400 },
  actionsOpenMs: { median: 600 },
  listScrollFrameDropMax: 12,
  runs: 7,
})

/** @param {{ behavior?: Record<string, any>, flows?: string[], files?: Record<string, string> }} [opts] */
function fixture({ behavior = {}, flows = ['home', 'matrix'], files = {} } = {}) {
  const dir = tempDir('epah-e2edevice-')
  mkdirSync(join(dir, 'apps/mobile/src'), { recursive: true })
  mkdirSync(join(dir, 'tools'), { recursive: true })
  mkdirSync(join(dir, 'maestro/flows'), { recursive: true })
  mkdirSync(join(dir, 'maestro/journeys'), { recursive: true })
  writeFileSync(join(dir, 'apps/mobile/src/routes.ts'), ROUTES_TS)
  writeFileSync(join(dir, 'tools/identity.lock.json'), IDENTITY_JSON)
  writeFileSync(join(dir, 'tools/interaction-budget.json'), BUDGET_JSON)
  for (const id of flows) {
    writeFileSync(
      join(dir, `maestro/flows/${id}.yaml`),
      `appId: com.example.stub\n---\n- launchApp\n`,
    )
  }
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, content)
  }
  writeShims(dir, behavior)
  return dir
}

/** @param {string} dir @param {string[]} args @param {{ ci?: boolean, shims?: boolean, extra?: Record<string, string> }} [opts] */
function run(dir, args, { ci = false, shims = true, extra = {} } = {}) {
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env, ...extra }
  delete env.CI
  delete env.GITHUB_ACTIONS
  delete env.HARNESS_REQUIRE_TOOLCHAINS
  if (ci) env.CI = 'true'
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'
  // Shims OFF: an empty PATH forces the maestro-absent branch deterministically —
  // and HOME/USERPROFILE point into the fixture so a developer machine's real
  // ~/.maestro/bin install cannot satisfy the fallback probe.
  if (shims) {
    env[pathKey] = `${join(dir, 'fakebin')}${delimiter}${env[pathKey] ?? ''}`
  } else {
    env[pathKey] = join(dir, 'nowhere')
    env.HOME = dir
    env.USERPROFILE = dir
  }
  const res = spawnSync(process.execPath, [RUNNER, ...args], { cwd: dir, encoding: 'utf8', env })
  return { code: res.status, out: `${res.stdout ?? ''}${res.stderr ?? ''}` }
}

const invocations = (dir) => {
  const file = join(dir, 'fakebin/invocations.log')
  return existsSync(file) ? readFileSync(file, 'utf8') : ''
}

test('GREEN --phase flows: every ROUTES flow discovered and executed, count reported', () => {
  const dir = fixture()
  const r = run(dir, ['--phase', 'flows'])
  assert.equal(r.code, 0, r.out)
  assert.ok(r.out.includes("phase 'flows' — 2 flow(s) green"), r.out)
  const log = invocations(dir)
  assert.ok(log.includes('home.yaml'), log)
  assert.ok(log.includes('matrix.yaml'), log)
})

test('RED --phase flows: a ROUTES id with no committed flow file reds naming the scaffold command', () => {
  const dir = fixture({ flows: ['home'] })
  const r = run(dir, ['--phase', 'flows'])
  assert.equal(r.code, 1, r.out)
  assert.ok(r.out.includes("route 'matrix' has no maestro/flows/matrix.yaml"), r.out)
  assert.ok(r.out.includes('gen-maestro-flows.mjs --flow matrix'), r.out)
})

test('RED: a failing flow propagates AND leaves evidence (logcat tail artifact)', () => {
  const dir = fixture({
    flows: ['home', 'matrix'],
    behavior: { failFlows: ['matrix.yaml'], logcat: 'FATAL EXCEPTION: main (stub)' },
  })
  const r = run(dir, ['--phase', 'flows'])
  assert.equal(r.code, 1, r.out)
  assert.ok(r.out.includes('maestro/flows/matrix.yaml FAILED'), r.out)
  assert.ok(r.out.includes('flow assertion failed'), r.out)
  const logcat = join(dir, 'artifacts/maestro/matrix-logcat.txt')
  assert.ok(existsSync(logcat), r.out)
  assert.ok(readFileSync(logcat, 'utf8').includes('FATAL EXCEPTION'), r.out)
})

test('RED: a device that stops answering while the evidence is taken cannot hold up the verdict', () => {
  const dir = fixture({ behavior: { failFlows: ['matrix.yaml'], wedged: ['logcat', 'hierarchy'] } })
  const started = Date.now()
  const r = run(dir, ['--phase', 'flows'], { extra: { HARNESS_FLOW_TIMEOUT_MS: '4000' } })
  assert.equal(r.code, 1, r.out)
  assert.ok(r.out.includes('maestro/flows/matrix.yaml FAILED'), r.out)
  assert.ok(Date.now() - started < 50_000, 'the runner waited for the wedged calls to end by themselves')
})

test('RED: a failed flow prints what was on screen, so the log alone names the state it failed in', () => {
  // 1.0.4 (#10). The evidence of a device red lived only in the uploaded artifact, and the
  // Maestro half of it never uploaded (hidden .maestro/). The perf-harness red of 2026-09-24
  // printed "perf-pass is visible... FAILED" and nothing that said whether the screen showed
  // perf-fail with its over-budget lines or was still measuring. The runner now prints the
  // ids and text of the hierarchy it captures, before the FAIL line.
  const hierarchy = JSON.stringify({
    attributes: {},
    children: [
      {
        attributes: { 'resource-id': 'perf-harness-screen' },
        children: [
          { attributes: { 'resource-id': 'perf-fail', text: 'Over budget' }, children: [] },
          { attributes: { text: 'droppedFrames: 23 (cap 12)' }, children: [] },
        ],
      },
    ],
  })
  const dir = fixture({ behavior: { failFlows: ['perf-harness.yaml'], hierarchy } })
  const r = run(dir, ['--phase', 'perf-harness', '--out-dir', 'artifacts/maestro/perf'])
  assert.equal(r.code, 1, r.out)
  const line = r.out.split('\n').find((l) => l.startsWith('e2e-device: on screen when')) ?? ''
  assert.ok(line.includes('perf-harness.yaml failed'), r.out)
  assert.ok(line.includes('ids: perf-harness-screen, perf-fail'), r.out)
  assert.ok(line.includes('"droppedFrames: 23 (cap 12)"'), r.out)
  assert.ok(r.out.indexOf('e2e-device: on screen when') < r.out.indexOf('e2e-device: FAIL'), r.out)
  // The hierarchy itself still lands in the artifact directory.
  const saved = join(dir, 'artifacts/maestro/perf/perf-harness-hierarchy.txt')
  assert.ok(readFileSync(saved, 'utf8').includes('droppedFrames'), r.out)
  // No readable hierarchy: the line says so rather than printing nothing.
  const blind = fixture({ behavior: { failFlows: ['matrix.yaml'] } })
  const b = run(blind, ['--phase', 'flows'])
  assert.equal(b.code, 1, b.out)
  assert.ok(b.out.includes('e2e-device: on screen when matrix.yaml failed — nothing readable'), b.out)
})

test('RED: the FIX line reproduces a journey run with its file, its out-dir and each --env key', () => {
  // 1.0.4 (#10). The FIX line kept only [a-z0-9-] tokens, so a failed mutation journey
  // printed `node tools/check-e2e-device.mjs --phase journey --file --out-dir`, a command
  // that fails on its own usage check; issue #10 had to rebuild the real one by hand. Paths
  // now survive, and a KEY=VALUE pair keeps its key with the value elided, so a credential
  // handed through --env never reaches the log.
  const dir = fixture({
    behavior: { failFlows: ['mutation.yaml'] },
    files: { 'maestro/journeys/mutation.yaml': 'appId: com.example.stub\n---\n- launchApp\n' },
  })
  const r = run(dir, [
    '--phase',
    'journey',
    '--file',
    'maestro/journeys/mutation.yaml',
    '--out-dir',
    'artifacts/maestro/mutation',
    '--env',
    'DEVICE_EMAIL=device-mutation@example.com',
    '--env',
    'DEVICE_PASSWORD=device-mutation-pw-1',
  ])
  assert.equal(r.code, 1, r.out)
  assert.ok(
    r.out.includes(
      'FIX[e2e-device]: reproduce with `node tools/check-e2e-device.mjs --phase journey --file maestro/journeys/mutation.yaml --out-dir artifacts/maestro/mutation --env DEVICE_EMAIL=… --env DEVICE_PASSWORD=…`',
    ),
    r.out,
  )
  assert.ok(!r.out.includes('device-mutation-pw-1'), r.out)
})

test('--phase sweep: generates the route sweep from the manifest and runs it once', () => {
  const dir = fixture()
  const r = run(dir, ['--phase', 'sweep'])
  assert.equal(r.code, 0, r.out)
  const sweep = readFileSync(join(dir, 'artifacts/maestro/route-sweep.yaml'), 'utf8')
  assert.ok(sweep.includes('stubapp://matrix'), sweep)
  assert.ok(sweep.includes('id: "home-screen"'), sweep)
  assert.ok(invocations(dir).includes('route-sweep.yaml'), r.out)
  assert.ok(r.out.includes("phase 'sweep' — 2 flow(s) green"), r.out)
})

test('--phase journey runs exactly the named file; a missing file reds', () => {
  const dir = fixture({
    files: { 'maestro/journeys/mutation.yaml': 'appId: com.example.stub\n---\n- launchApp\n' },
  })
  const green = run(dir, ['--phase', 'journey', '--file', 'maestro/journeys/mutation.yaml'])
  assert.equal(green.code, 0, green.out)
  assert.ok(invocations(dir).includes('mutation.yaml'), green.out)
  const red = run(dir, ['--phase', 'journey', '--file', 'maestro/journeys/ghost.yaml'])
  assert.equal(red.code, 1, red.out)
  assert.ok(red.out.includes('--phase journey needs --file'), red.out)
})

test('--env KEY=VALUE (repeatable) reaches maestro as -e pairs; a malformed pair reds before any tool runs', () => {
  // 1.0.0: the mutation journey signs in for real, so the lane hands it the credentials
  // it minted — through Maestro's own flow-variable channel, never baked into the YAML.
  const dir = fixture({
    files: { 'maestro/journeys/mutation.yaml': 'appId: com.example.stub\n---\n- launchApp\n' },
  })
  const green = run(dir, [
    '--phase',
    'journey',
    '--file',
    'maestro/journeys/mutation.yaml',
    '--env',
    'DEVICE_EMAIL=device@example.com',
    '--env',
    'DEVICE_PASSWORD=pw with spaces',
  ])
  assert.equal(green.code, 0, green.out)
  const log = invocations(dir)
  assert.ok(log.includes('-e DEVICE_EMAIL=device@example.com'), log)
  assert.ok(log.includes('-e DEVICE_PASSWORD=pw with spaces'), log)
  // The pairs precede the flow file (maestro's grammar: options, then the flow).
  const line = log.split('\n').find((l) => l.startsWith('maestro test')) ?? ''
  assert.ok(line.indexOf('-e DEVICE_EMAIL') < line.indexOf('mutation.yaml'), line)
  const red = run(dir, [
    '--phase',
    'journey',
    '--file',
    'maestro/journeys/mutation.yaml',
    '--env',
    'no-equals',
  ])
  assert.equal(red.code, 1, red.out)
  assert.ok(red.out.includes('--env expects KEY=VALUE'), red.out)
  assert.ok(!invocations(dir).includes('no-equals'), 'a malformed pair must never reach maestro')
})

test('--phase perf-harness: assert-only journey; the FULL query-string link is delivered via adb am start', () => {
  const dir = fixture()
  const r = run(dir, ['--phase', 'perf-harness'])
  assert.equal(r.code, 0, r.out)
  const journey = readFileSync(join(dir, 'artifacts/maestro/perf-harness.yaml'), 'utf8')
  // openLink would hand the URL to the device shell unquoted and lose everything
  // after the first '&' (proven live on the emulator lane) — the journey must be
  // assert-only, with the runner delivering the link itself.
  assert.ok(!/^- openLink:/m.test(journey), journey)
  assert.ok(journey.includes('id: "perf-pass"'), journey)
  const invocations = readFileSync(join(dir, 'fakebin', 'invocations.log'), 'utf8')
  assert.ok(
    invocations.includes(
      "am start -W -a android.intent.action.VIEW -d 'stubapp://perf-harness?tabSwitchMs=400&actionsOpenMs=600&frameDropMax=12&runs=7'",
    ),
    invocations,
  )
  // Cold-start discipline: the phase must force-stop BEFORE delivering the link
  // (a warm re-delivery shows an earlier measurement's verdict — proven live).
  const stopAt = invocations.indexOf('am force-stop')
  const startAt = invocations.indexOf('am start -W')
  assert.ok(stopAt !== -1, invocations)
  assert.ok(stopAt < startAt, `force-stop must precede am start:\n${invocations}`)
})

test('GREEN --phase perf-harness: the values the passing screen measured reach the log', () => {
  // 2.0.4. A red printed its over-budget lines (see the on-screen test above), but a green
  // printed nothing, and tools/interaction-budget.json re-baselines only from the lane's
  // printed medians. The screen now shows its three values on a pass too, and the runner
  // prints them after the flow passes. The verdict is still the flow's alone.
  const node = (attributes) => ({ attributes, children: [] })
  const hierarchy = JSON.stringify({
    attributes: { 'resource-id': 'perf-harness-screen' },
    children: [
      node({ text: 'Performance harness' }),
      node({ 'resource-id': 'perf-pass', text: 'All interaction budgets pass' }),
      node({ text: 'tabSwitchMs: measured 37' }),
      node({ text: 'actionsOpenMs: measured 41' }),
      node({ text: 'droppedFrames: measured 9' }),
    ],
  })
  const dir = fixture({ behavior: { hierarchy } })
  const r = run(dir, ['--phase', 'perf-harness', '--out-dir', 'artifacts/maestro/perf'])
  assert.equal(r.code, 0, r.out)
  const line = r.out.split('\n').find((l) => l.startsWith('e2e-device: on screen after')) ?? ''
  assert.equal(
    line,
    'e2e-device: on screen after perf-harness.yaml passed — "tabSwitchMs: measured 37" · "actionsOpenMs: measured 41" · "droppedFrames: measured 9"',
    r.out,
  )
  assert.ok(r.out.indexOf(line) < r.out.indexOf("phase 'perf-harness' — 1 flow(s) green"), r.out)
  // A screen with no value lines (one from 2.0.3 or earlier), or none readable: the line says
  // which, and the run stays green.
  const older = fixture({ behavior: { hierarchy: JSON.stringify(node({ 'resource-id': 'perf-pass' })) } })
  const o = run(older, ['--phase', 'perf-harness'])
  assert.equal(o.code, 0, o.out)
  assert.ok(o.out.includes('perf-harness.yaml passed — no measured values'), o.out)
  const blind = run(fixture(), ['--phase', 'perf-harness'])
  assert.equal(blind.code, 0, blind.out)
  assert.ok(blind.out.includes('perf-harness.yaml passed — nothing readable'), blind.out)
  // A red never prints it: its lines go through the failure path, as before.
  const red = run(fixture({ behavior: { failFlows: ['perf-harness.yaml'], hierarchy } }), [
    '--phase',
    'perf-harness',
  ])
  assert.equal(red.code, 1, red.out)
  assert.ok(!red.out.includes('on screen after'), red.out)
})

test('--phase perf-harness on an emulator reports the dropped-frame count and never fails on it (#322)', () => {
  // The count is noise on a shared CI emulator: 2 to 17 on unchanged trees, against a cap of
  // 12, so the lane was red on nights when nothing about scrolling had changed. The screen
  // judges by the caps in its link, so an emulator gets one no count reaches, and the runner
  // compares the measured count with the file's cap itself.
  const screen = (dropped) =>
    JSON.stringify({
      attributes: { 'resource-id': 'perf-pass' },
      children: [
        { attributes: { text: 'tabSwitchMs: measured 27' }, children: [] },
        { attributes: { text: `droppedFrames: measured ${dropped}` }, children: [] },
      ],
    })
  const perf = (behavior) => {
    const dir = fixture({ behavior })
    const r = run(dir, ['--phase', 'perf-harness'])
    assert.equal(r.code, 0, r.out)
    return { out: r.out, link: /perf-harness\?[^']*/.exec(invocations(dir))?.[0] ?? '' }
  }
  const over = perf({ serial: 'emulator-5554', hierarchy: screen(17) })
  assert.ok(over.link.includes('tabSwitchMs=400&actionsOpenMs=600&frameDropMax=1000000&runs=7'), over.link)
  assert.match(over.out, /NOTE — .*17 dropped frames.*listScrollFrameDropMax is 12.*not enforced on an emulator/)
  assert.ok(!perf({ serial: 'emulator-5554', hierarchy: screen(9) }).out.includes('NOTE'))
  // The screen groups thousands, and 1,031 read as 1 printed no note for the worst count of all.
  const grouped = perf({ serial: 'emulator-5554', hierarchy: screen('1,031') })
  assert.match(grouped.out, /NOTE — .*\b1031 dropped frames/)
  // A physical device keeps the cap, and so does a serial adb would not name.
  for (const serial of ['R5CT10ABCDE', '']) {
    assert.ok(perf({ serial, hierarchy: screen(9) }).link.includes('frameDropMax=12&'), serial)
  }
})

test('a project value holding shell syntax reaches the tools as written, and nothing in it runs (#288)', () => {
  // Through 2.0.x each command was one string for a shell, with these values in double
  // quotes, which stop neither `$(…)` nor backticks.
  const dir = fixture({
    files: {
      'maestro/journeys/a$(touch ran-file).yaml': 'appId: com.example.stub\n---\n- launchApp\n',
      'tools/identity.lock.json': JSON.stringify({
        appIdentifier: 'com.example.$(touch ran-id)',
        scheme: 'stub`touch ran-scheme`',
        easProjectId: 'x',
      }),
    },
  })
  const journey = run(dir, [
    '--phase',
    'journey',
    '--file',
    'maestro/journeys/a$(touch ran-file).yaml',
    '--env',
    'NAME=$(touch ran-env)',
  ])
  assert.equal(journey.code, 0, journey.out)
  const perf = run(dir, ['--phase', 'perf-harness'])
  assert.equal(perf.code, 0, perf.out)
  const log = invocations(dir)
  assert.ok(log.includes('-e NAME=$(touch ran-env)'), log)
  assert.ok(log.includes('a$(touch ran-file).yaml'), log)
  // `adb shell` hands its text to the DEVICE's shell, so the quotes go with it.
  assert.ok(log.includes("adb shell am force-stop 'com.example.$(touch ran-id)'"), log)
  assert.ok(log.includes("-d 'stub`touch ran-scheme`://perf-harness?"), log)
  for (const ran of ['ran-file', 'ran-env', 'ran-id', 'ran-scheme']) {
    assert.ok(!existsSync(join(dir, ran)), `${ran}: the value ran as a command`)
  }
})

test('RED --phase perf-harness: a malformed budget file fails closed, never relaxes', () => {
  const dir = fixture()
  writeFileSync(join(dir, 'tools/interaction-budget.json'), '{ "tabSwitchMs": { "median": 0 } }')
  const r = run(dir, ['--phase', 'perf-harness'])
  assert.equal(r.code, 1, r.out)
  assert.ok(r.out.includes('tabSwitchMs.median'), r.out)
})

test('unknown phase reds; a broken ROUTES manifest reds before any tool runs', () => {
  const dir = fixture()
  const bad = run(dir, ['--phase', 'everything'])
  assert.equal(bad.code, 1, bad.out)
  assert.ok(bad.out.includes('unknown --phase'), bad.out)
  writeFileSync(join(dir, 'apps/mobile/src/routes.ts'), 'export const ROUTES = [] as const')
  const empty = run(dir, ['--phase', 'flows'])
  assert.equal(empty.code, 1, empty.out)
  assert.ok(empty.out.includes('ROUTES is empty'), empty.out)
})

test('maestro absent: loud SKIP locally, FAIL CLOSED in CI (the gate asymmetry)', () => {
  const dir = fixture()
  const local = run(dir, ['--phase', 'flows'], { shims: false })
  assert.equal(local.code, 0, local.out)
  assert.ok(local.out.includes('SKIPPED'), local.out)
  assert.ok(local.out.includes('maestro CLI not found'), local.out)
  const ci = run(dir, ['--phase', 'flows'], { shims: false, ci: true })
  assert.equal(ci.code, 1, ci.out)
})

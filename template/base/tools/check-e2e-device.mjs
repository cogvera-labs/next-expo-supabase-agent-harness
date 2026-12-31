#!/usr/bin/env node
// Gate: e2e-device — the consumer CI runner that executes Maestro flows against the
// emulator. CI-ONLY by nature (it needs a booted device and the Maestro CLI); the
// agent-time chain's device answer is the mobile-perf --closure triangle plus the RNTL
// fast lane, stated honestly in the gates catalog. tools/check-e2e.mjs strips nothing
// here because this script is never on the Stop chain at all — the quality-gate
// mobile-e2e job is its only caller.
//
// Phases (one per invocation — the lane sequences them so each phase's device
// precondition, e.g. a pre-seeded kv store or a flipped OS theme, is explicit in the
// workflow, not hidden in here):
//
//   --phase flows         Every committed maestro/flows/<id>.yaml, discovered FROM the
//                         ROUTES manifest (the mobile-perf closure asserts the triangle;
//                         this re-asserts it at run time so a lane pointed at a stale
//                         checkout cannot quietly sweep fewer screens).
//   --phase sweep         The GENERATED route sweep (tools/lib/maestro-flows.mjs) — one
//                         launch, every route deep-linked and container-asserted. The
//                         theme / font-scale phases re-run this after the workflow flips
//                         device state.
//   --phase journey --file <yaml> [--env KEY=VALUE ...]
//                         One hand-authored journey (maestro/journeys/*.yaml): the i18n
//                         pseudo-locale/RTL sweep over a pre-seeded kv store, the
//                         mutation flow (sign in -> create -> relaunch -> persists).
//                         `--env` (repeatable) forwards a Maestro flow variable
//                         (`${KEY}` in the YAML) as `maestro test -e KEY=VALUE` — how the
//                         lane hands the mutation journey the credentials it minted
//                         (1.0.0: the stub authority is gone; the sign-in is real).
//   --phase perf-harness  Generates the perf-harness journey from
//                         tools/interaction-budget.json and runs it — the flow asserts
//                         the screen's self-measured `perf-pass` leaf marker, so the
//                         assertion IS the interaction-budget verdict. After a pass it
//                         prints the values the screen measured (2.0.4). On an emulator
//                         the dropped-frame count is reported, not enforced (2.1.0).
//
// Discipline carried from the source harness's lanes: per-flow hard timeout (a wedged
// emulator must red the lane, never hang it), evidence on failure (Maestro debug
// output, a screenshot, the logcat tail — a red must be debuggable from artifacts
// alone — and, since 1.0.4, the ids and text on screen printed to the log itself),
// and anti-vacuity (an invocation that executed ZERO flows exits red; a lane
// that ran nothing must never read as device coverage).
// SOURCE: docs/harness/gates-catalog.md (CI-only lanes — the Maestro device lane) [corpus: harness/doctrine]
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import process from 'node:process'
import { fail, ok, skipOrFail } from './lib/gate.mjs'
import {
  budgetsFromInteractionFile,
  buildPerfHarnessYaml,
  buildSweepYaml,
  perfHarnessUrl,
  summarizeHierarchy,
} from './lib/maestro-flows.mjs'
import { parseRoutes, readAppIdentity } from './lib/mobile-app-meta.mjs'
import { deviceCommand, runTool } from './lib/spawn-tool.mjs'

const GATE = 'e2e-device'
const ROUTES_FILE = 'apps/mobile/src/routes.ts'
const IDENTITY_LOCK = 'tools/identity.lock.json'
const BUDGET_FILE = 'tools/interaction-budget.json'
const FLOWS_DIR = 'maestro/flows'
const TAIL_LINES = 60
// Generous per-flow wall clock: emulator boots are already behind us, but a cold JS
// bundle load on a shared 2-core runner is minutes, not seconds.
const FLOW_TIMEOUT_MS = Number(process.env.HARNESS_FLOW_TIMEOUT_MS ?? '') || 8 * 60 * 1000
// Every other call to the device is bounded too. A flow is killed because the emulator is
// wedged, and the evidence is then asked of that same emulator: unbounded, the run hung there
// and never printed its verdict.
const DEVICE_CALL = /** @type {const} */ ({
  timeout: Math.min(FLOW_TIMEOUT_MS, 3 * 60 * 1000),
  killSignal: 'SIGKILL',
})

const args = process.argv.slice(2)
const valueOf = (name) => {
  const at = args.indexOf(name)
  return at !== -1 && at + 1 < args.length ? args[at + 1] : null
}
const phase = valueOf('--phase')
const outDir = valueOf('--out-dir') ?? 'artifacts/maestro'
// `--env KEY=VALUE`, repeatable. Values reach Maestro as `-e KEY=VALUE`; a malformed
// pair (no KEY, no `=`) is a usage error, not a silently-empty variable.
const flowEnv = args.flatMap((arg, at) =>
  arg === '--env' && at + 1 < args.length ? [args[at + 1]] : [],
)

// Maestro is a CI-lane toolchain: absent locally -> loud skip; absent in CI -> the
// lane is broken and must fail, not skip-green (the same asymmetry every gate keeps).
function resolveMaestro() {
  const probe = runTool('maestro', ['--version'])
  if (probe.error === undefined && probe.status === 0) return 'maestro'
  const home = join(homedir(), '.maestro', 'bin', 'maestro')
  if (existsSync(home)) return home
  skipOrFail(GATE, 'maestro CLI not found (PATH or ~/.maestro/bin) — the device lane cannot run')
  return '' // unreachable: skipOrFail exits
}

/** One line naming what was on screen when a flow failed (1.0.4, #10). */
function describeScreen(flowFile, { ids, texts }) {
  const head = `${GATE}: on screen when ${basename(flowFile)} failed —`
  if (ids.length === 0 && texts.length === 0) {
    return `${head} nothing readable (maestro hierarchy printed no JSON)`
  }
  const parts = []
  if (ids.length > 0) parts.push(`ids: ${ids.join(', ')}`)
  if (texts.length > 0) parts.push(`text: ${texts.map((t) => JSON.stringify(t)).join(' · ')}`)
  return `${head} ${parts.join('; ')}`
}

/** Best-effort failure evidence: screenshot + logcat tail + view hierarchy into the artifact dir. */
function captureEvidence(maestroBin, name, flowFile) {
  let tree = ''
  try {
    // latin1 maps each byte to one character and back, so the image survives as a string.
    const shot = runTool('adb', ['exec-out', 'screencap', '-p'], {
      encoding: 'latin1',
      ...DEVICE_CALL,
    })
    if (shot.status === 0) {
      writeFileSync(join(outDir, `${name}-failure.png`), shot.stdout, 'latin1')
    }
    const log = runTool('adb', ['logcat', '-d', '-t', '400'], DEVICE_CALL)
    if (log.status === 0) {
      writeFileSync(join(outDir, `${name}-logcat.txt`), log.stdout ?? '')
    }
    // The accessibility tree answers "was the element absent, empty-bounds, or
    // mis-labeled" — the one question a black screenshot cannot (learned from
    // the first mutation-journey red, where the screenshot was black but the
    // tree showed the tab bar mounted).
    const hierarchy = runTool(maestroBin, ['hierarchy'], DEVICE_CALL)
    if (hierarchy.status === 0) {
      tree = hierarchy.stdout ?? ''
      writeFileSync(join(outDir, `${name}-hierarchy.txt`), tree)
    }
  } catch {
    // Evidence is best-effort; the red below is the verdict either way.
  }
  // The tree's ids and text go to the LOG as well (1.0.4, #10). The artifact is a
  // download away, and a perf-harness red used to say only "perf-pass is visible...
  // FAILED": now it says whether the screen showed perf-fail, and which cap, or was still
  // measuring.
  console.error(describeScreen(flowFile, summarizeHierarchy(tree)))
}

// A value line on the perf-harness screen names its metric by the probe's own id (the
// ProbeMeasurements keys in apps/mobile/src/lib/perf-probes.ts), which the catalog never
// translates, so the line is found in any locale.
const PERF_VALUE = /\b(?:tabSwitchMs|actionsOpenMs|droppedFrames)\b/

/** The ids and text on screen now; empty lists when `maestro hierarchy` printed no JSON. */
function readScreen(maestroBin) {
  const tree = runTool(maestroBin, ['hierarchy'], DEVICE_CALL)
  return summarizeHierarchy(tree.status === 0 ? (tree.stdout ?? '') : '')
}

/**
 * One line naming the values a passing perf-harness screen measured (2.0.4). A red prints
 * its over-budget lines through describeScreen, but through 2.0.3 a green printed none, so
 * the lane's printed medians that tools/interaction-budget.json re-baselines from did not
 * exist. Best-effort, like the evidence: the flow's verdict stands whatever this reads.
 */
function describePerfValues(flowFile, { ids, texts }) {
  const head = `${GATE}: on screen after ${basename(flowFile)} passed —`
  if (ids.length === 0 && texts.length === 0) {
    return `${head} nothing readable (maestro hierarchy printed no JSON)`
  }
  const values = texts.filter((text) => PERF_VALUE.test(text))
  if (values.length === 0) {
    return `${head} no measured values (a perf-harness screen from 2.0.3 or earlier shows them only when a budget fails)`
  }
  return `${head} ${values.map((text) => JSON.stringify(text)).join(' · ')}`
}

// The dropped-frame count is enforced on a physical device and only REPORTED on an emulator
// (2.1.0, #322). On a shared CI runner it says how busy the runner was: 2 to 17 on unchanged
// trees, against a cap of 12, so the lane was red on nights when nothing about scrolling had
// changed. The two latencies keep their caps everywhere; they have the headroom.
//
// The screen judges by the caps in its link, so an emulator's link carries one no count
// reaches, and the run stays fail-closed: a frame probe that never ran still measures NaN,
// which is over any cap. adb names an emulator `emulator-<port>`, and anything else, a serial
// it would not give included, is judged as a device.
// SOURCE: https://developer.android.com/tools/adb (Query for devices: the serial number)
const UNREACHABLE_FRAME_CAP = 1_000_000
const onEmulator = () =>
  (runTool('adb', ['get-serialno'], DEVICE_CALL).stdout ?? '').trim().startsWith('emulator-')

/** The line an emulator run prints when the count it was not failed for is over the file's cap. */
function noteDroppedFrames({ texts }, cap) {
  const shown = texts.find((text) => text.startsWith('droppedFrames'))
  // A whole number, with its thousands grouped the way the device's locale does it: 1,031.
  const digits = /\d[\d.,\s]*/.exec(shown ?? '')?.[0].replace(/\D/g, '')
  const count = Number(digits ?? Number.NaN)
  if (!(count > cap)) return
  console.log(
    `${GATE}: NOTE — ${String(count)} dropped frames in the median window; listScrollFrameDropMax is ${String(cap)}. Reported, not enforced on an emulator: run the phase on a physical device to judge it`,
  )
}

function runFlow(maestroBin, flowFile) {
  const name = basename(flowFile).replace(/\.ya?ml$/, '')
  console.log(`${GATE}: running ${flowFile}`)
  const envArgs = flowEnv.flatMap((pair) => ['-e', pair])
  const res = runTool(
    maestroBin,
    ['test', ...envArgs, '--debug-output', join(outDir, name), flowFile],
    { timeout: FLOW_TIMEOUT_MS, killSignal: 'SIGKILL' },
  )
  const out = `${res.stdout ?? ''}${res.stderr ?? ''}`
  const tail = out.split('\n').slice(-TAIL_LINES).join('\n')
  if (
    res.error !== undefined &&
    /** @type {NodeJS.ErrnoException} */ (res.error).code === 'ETIMEDOUT'
  ) {
    console.error(tail)
    captureEvidence(maestroBin, name, flowFile)
    fail(
      GATE,
      `${flowFile} KILLED after ${String(Math.round(FLOW_TIMEOUT_MS / 60000))} minutes — a wedged flow must red the lane, never hang it (evidence in ${outDir}/)`,
    )
  }
  if (res.status !== 0) {
    console.error(tail)
    captureEvidence(maestroBin, name, flowFile)
    fail(
      GATE,
      `${flowFile} FAILED (exit ${String(res.status)}) — last ${String(TAIL_LINES)} lines above; Maestro debug output, screenshot and logcat tail in ${outDir}/`,
    )
  }
}

let routes
let identity
try {
  routes = parseRoutes(ROUTES_FILE)
  identity = readAppIdentity(IDENTITY_LOCK)
} catch (e) {
  fail(GATE, e instanceof Error ? e.message : String(e))
}

for (const pair of flowEnv) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(pair)) {
    fail(GATE, `--env expects KEY=VALUE (KEY an identifier); got '${pair}'`)
  }
}

const maestroBin = resolveMaestro()
mkdirSync(outDir, { recursive: true })
let executed = 0

if (phase === 'flows') {
  for (const route of routes) {
    const flowFile = `${FLOWS_DIR}/${route.id}.yaml`
    if (!existsSync(flowFile)) {
      fail(
        GATE,
        `route '${route.id}' has no ${flowFile} — the closure gate owns this at agent time; at lane time it means this checkout cannot claim device coverage (scaffold one: node tools/gen-maestro-flows.mjs --flow ${route.id})`,
      )
    }
    runFlow(maestroBin, flowFile)
    executed += 1
  }
} else if (phase === 'sweep') {
  const sweepFile = join(outDir, 'route-sweep.yaml')
  writeFileSync(sweepFile, buildSweepYaml(routes, identity))
  runFlow(maestroBin, sweepFile)
  executed = routes.length
} else if (phase === 'journey') {
  const file = valueOf('--file')
  if (file === null || !existsSync(file)) {
    fail(GATE, `--phase journey needs --file <existing maestro yaml>; got ${String(file)}`)
  }
  runFlow(maestroBin, file)
  executed = 1
} else if (phase === 'perf-harness') {
  if (!existsSync(BUDGET_FILE)) {
    fail(
      GATE,
      `${BUDGET_FILE} is missing — the perf-harness journey IS the interaction-budget assertion, so a lane without the budget file is a lane asserting nothing`,
    )
  }
  let budgets
  try {
    budgets = budgetsFromInteractionFile(JSON.parse(readFileSync(BUDGET_FILE, 'utf8')))
  } catch (e) {
    fail(GATE, e instanceof Error ? e.message : String(e))
  }
  const emulator = onEmulator()
  const enforced = emulator ? { ...budgets, frameDropMax: UNREACHABLE_FRAME_CAP } : budgets
  const journeyFile = join(outDir, 'perf-harness.yaml')
  writeFileSync(journeyFile, buildPerfHarnessYaml(identity, enforced))
  // COLD-START by construction: force-stop first, so the deep link always takes
  // the initial-URL path into a FRESH process that fetches the current bundle
  // and measures exactly once. A warm delivery re-lands on an already-mounted
  // /perf-harness whose verdict is state from an EARLIER measurement — proven
  // live: after a canary's source revert, the restored run displayed the
  // stalled run's exact perf-fail metrics because nothing had remounted the
  // screen; whether a dev-client reload re-measures depends on HMR push
  // semantics this runner must not depend on.
  const forceStop = deviceCommand(['am', 'force-stop'], identity.appId)
  const stop = runTool('adb', ['shell', forceStop], DEVICE_CALL)
  if (stop.status !== 0) {
    fail(
      GATE,
      `force-stop before the perf launch failed (exit ${String(stop.status)}): ${String(stop.stderr ?? '').slice(0, 400)}`,
    )
  }
  // The runner delivers the deep link itself: this is the one link with a query
  // string, and Maestro's openLink passes the URL through the device shell
  // unquoted — it splits at the first '&' and the intent never fires (proven
  // live: openLink reported COMPLETED while the hierarchy showed Home).
  // deviceCommand quotes it for that shell, so the full data string reaches
  // `am start`.
  const url = perfHarnessUrl(identity, enforced)
  const view = ['am', 'start', '-W', '-a', 'android.intent.action.VIEW', '-d']
  const nav = runTool('adb', ['shell', deviceCommand(view, url)], DEVICE_CALL)
  if (nav.status !== 0) {
    fail(
      GATE,
      `deep-link delivery failed (adb am start exit ${String(nav.status)}): ${String(nav.stderr ?? '').slice(0, 400)}`,
    )
  }
  runFlow(maestroBin, journeyFile)
  const screen = readScreen(maestroBin)
  console.log(describePerfValues(journeyFile, screen))
  if (emulator) noteDroppedFrames(screen, budgets.frameDropMax)
  executed = 1
} else {
  fail(
    GATE,
    `unknown --phase ${String(phase)} — one of: flows | sweep | journey --file <yaml> | perf-harness`,
  )
}

// Anti-vacuity: a phase that executed nothing is a lane reading as device coverage
// this repo does not have (routes cannot be empty — parseRoutes already reds — so
// this trips only if a refactor breaks the counting above; belt and braces).
if (executed === 0) {
  fail(GATE, `phase '${String(phase)}' executed 0 flows — an empty device run is a vacuous pass`)
}
ok(GATE, `phase '${String(phase)}' — ${String(executed)} flow(s) green on the device`)

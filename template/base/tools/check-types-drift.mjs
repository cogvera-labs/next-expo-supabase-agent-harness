#!/usr/bin/env node
// Gate: types-drift — the committed Supabase type mirror matches the LIVE schema.
// Regenerates packages/platform/supabase/src/database.types.ts from the running local
// stack (`supabase gen types`) and diffs it; a mismatch means a migration landed without
// a `pnpm db:types` regen, so the checked-in types describe a schema no database runs.
//
// The stack deliberately does NOT thread this generic into the compile graph
// (packages/platform/supabase/src/types.ts explains why: rows enter the DAL as `unknown`
// and are re-parsed against zod at the exit, so a stale .d.ts can never license skipping
// that parse). The generated file earns its keep HERE instead — as a CI drift assertion.
//
// A LIVE-STACK gate. Once a stack IS up, a `gen types` failure or a real drift is a hard red.
// When it cannot check — no supabase CLI, no running stack, or no committed mirror yet (the
// mirror is opt-in: `pnpm db:types` writes it) — the verdict depends on where it runs:
//   - `--require-stack` (CI's runtime-rls job, which starts the stack first): FAIL. This is
//     the lane that enforces the gate, so a missing prerequisite there is a red, never a skip.
//   - CI's posture otherwise (CI=true or HARNESS_REQUIRE_TOOLCHAINS=1: the `static` job, and
//     `validate --ci-parity`): HAND OFF. It reads .github/workflows and passes only when the
//     workflow text proves a job that cannot be skipped starts the stack and then runs this
//     gate with `--require-stack` (lib/lane-handoff.mjs lists what "cannot be skipped"
//     means); otherwise it FAILS, naming what is missing. It prints
//     `types-drift: HANDED OFF — …` naming that job, never SKIPPED.
//   In both CI legs the missing prerequisite is recorded (noteMissingPrerequisite), so
//   `validate --ci-parity` closes by naming it, and a hand-off reads as one: this lane did
//   not check the drift.
//   - a laptop (neither): SKIP LOUDLY, as before.
// Through 2.0.10 every one of those cases printed SKIPPED in every posture, so CI's static
// floor always carried one skip, and nothing checked that the lane it pointed to existed or
// could not skip in turn.
//
// WHICH CLI (1.0.4). Its remedy, `pnpm db:types`, and every CI job run the catalog-pinned
// CLI in node_modules/.bin, and different CLI versions generate different types. Through
// 1.0.3 the gate looked `supabase` up on the session's PATH only, so on a machine with
// another global CLI it could red a mirror `pnpm db:types` had just written, and on one with
// none it skipped with the stack up. tools/lib/supabase-cli.mjs now puts the workspace copy
// first when it is installed (never on Windows), for the probes and for `gen types` alike.
// The skip rule and the verdict are unchanged.
// SOURCE: docs/harness/README.md (types-drift gate: the generated types are the schema
// mirror, so drift means a stale schema view); https://supabase.com/docs/guides/api/rest/generating-types
import { execSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import process from 'node:process'
// A NAMESPACE import for `noteMissingPrerequisite` alone, as check-version-sync.mjs does: an
// install whose tools/lib/gate.mjs is a parked fork from before 1.0.4 has no such export, and a
// named import would fail this gate at link time. Over that fork the record is lost and the
// verdict is unchanged.
import * as gateLib from './lib/gate.mjs'
import { fail, inCI, ok, runCmd } from './lib/gate.mjs'
import { provenHandOff } from './lib/lane-handoff.mjs'
import { supabaseCli } from './lib/supabase-cli.mjs'

const GATE = 'types-drift'
const COMMITTED = 'packages/platform/supabase/src/database.types.ts'
const GEN = 'supabase gen types typescript --local --schema public'
// The mirror is read from the working directory, so the CLI is resolved from it too.
const { env: cliEnv } = supabaseCli(process.cwd(), process.env, process.platform)
// The enforcing lane's invocation, and the step that must precede it in the same job.
const REQUIRE_STACK = process.argv.slice(2).includes('--require-stack')
const ENFORCING_RUN = 'node tools/check-types-drift.mjs --require-stack'
const STACK_START = 'supabase start'
const WORKFLOWS = '.github/workflows'

/** Every workflow under .github/workflows, sorted; none (or no directory) is an empty list. */
function readWorkflows() {
  let names = []
  try {
    names = readdirSync(WORKFLOWS)
      .filter((f) => /\.ya?ml$/.test(f))
      .sort()
  } catch {
    return []
  }
  return names.map((f) => ({
    file: `${WORKFLOWS}/${f}`,
    text: readFileSync(`${WORKFLOWS}/${f}`, 'utf8'),
  }))
}

/**
 * The gate cannot check here: a red in the enforcing lane, a proven hand-off (or a red) under
 * CI's posture, a loud skip on a laptop. See the header.
 * @param {string} reason @param {string} remedy @returns {never}
 */
function cannotCheck(reason, remedy) {
  if (REQUIRE_STACK) {
    gateLib.noteMissingPrerequisite?.(GATE, reason)
    fail(
      GATE,
      `${reason}, and this is the lane that enforces types-drift (\`--require-stack\`), so that is a red, never a skip. ${remedy}`,
    )
  }
  if (inCI()) {
    const { lane, problems } = provenHandOff(readWorkflows(), {
      command: ENFORCING_RUN,
      after: STACK_START,
    })
    if (lane === null) {
      gateLib.noteMissingPrerequisite?.(GATE, reason)
      fail(
        GATE,
        `${reason}, CI's posture allows no skip, and no lane provably takes the check over:\n  - ${problems.join('\n  - ')}\n  A job that cannot be skipped must run \`${STACK_START}\` and then \`${ENFORCING_RUN}\` as steps (quality-gate.yml's runtime-rls job ships that way; tools/lib/lane-handoff.mjs lists the conditions).`,
      )
    }
    gateLib.noteMissingPrerequisite?.(GATE, `${reason}; handed off to ${lane}`)
    console.log(
      `${GATE}: HANDED OFF — ${reason} in this lane; the check runs fail-closed in ${lane}, which starts the stack and then runs \`${ENFORCING_RUN}\` (proven from the workflow text). A hand-off names where the verdict is; it is not a pass of this lane.`,
    )
    process.exit(0)
  }
  console.log(
    `${GATE}: SKIPPED — ${reason} (enforced in the CI supabase lane; a skip is not a pass)`,
  )
  process.exit(0)
}

// Bounded, as the rls runner's probe is: a CLI that hangs on `status` (a wedged Docker
// daemon) must read as "no stack", not hold the step until the job's own timeout.
function available(cmd) {
  try {
    execSync(cmd, { env: cliEnv, stdio: 'ignore', timeout: 30_000 })
    return true
  } catch {
    return false
  }
}

// Only when there is genuinely no stack to compare against. Once a stack IS up a `gen types`
// failure is a REAL failure (below), never swallowed as a skip.
if (!available('supabase --version') || !available('supabase status')) {
  cannotCheck(
    'no running supabase stack (`pnpm db:up`)',
    'Start it (`pnpm db:up`) before this step.',
  )
}

if (!existsSync(COMMITTED)) {
  cannotCheck(
    `${COMMITTED} not generated yet — run \`pnpm db:types\` to commit the mirror and enable drift detection`,
    'Commit the mirror `pnpm db:types` writes.',
  )
}

let generated
try {
  generated = runCmd(GEN, { env: cliEnv })
} catch {
  fail(
    GATE,
    `\`${GEN}\` failed while the stack is up — a migration likely broke type generation. Fix the migration, then \`pnpm db:types\`.`,
  )
}

// A BOUNDED DIFF before the FAIL (1.0.4). Through 1.0.3 a red said only "stale", and that
// was not enough the day Supabase CLI 2.118.0 changed its generator's output on an
// unchanged schema: CI went red on an unchanged tree and no log said which lines differed.
// So the red now names each side's line count and the first differing line, then shows at
// most DIFF_LINES lines of each side from there, committed as `- ` and generated as `+ `.
// It is computed from the same normalised texts the verdict compares, so a view can never
// show a difference the verdict did not judge. It goes to stderr BEFORE the unchanged FAIL
// sentence. The summary comes first because the Stop hook keeps a failing step's head and
// tail. A consumer's CI runs this gate as its own step, so all of it reaches that log. It is
// bounded because a regenerated file can differ on every one of its hundreds of lines, and
// the first lines of a change are what tell a generator's layout from a schema change.
const DIFF_LINES = 20

/** @param {string} text normalised text @returns {string[]} */
const linesOf = (text) => (text === '' ? [] : text.split('\n'))

/**
 * Up to DIFF_LINES lines of one side from 0-based `from`, each prefixed; or, when that side
 * ends first, one line saying so (an empty view would read as "nothing to show").
 * @param {string} side @param {string[]} lines @param {number} from @param {string} prefix
 */
function printSide(side, lines, from, prefix) {
  if (from >= lines.length) {
    console.error(`${GATE}: ${side}: no line ${from + 1} (it has ${lines.length} lines)`)
    return
  }
  console.error(`${GATE}: ${side} from line ${from + 1} (at most ${DIFF_LINES} lines):`)
  for (const line of lines.slice(from, from + DIFF_LINES)) console.error(`${prefix}${line}`)
}

/**
 * @param {string} committedText normalised, as the verdict compared it
 * @param {string} generatedText normalised, as the verdict compared it
 */
function printDrift(committedText, generatedText) {
  const have = linesOf(committedText)
  const want = linesOf(generatedText)
  let first = 0
  while (first < have.length && first < want.length && have[first] === want[first]) first++
  console.error(
    `${GATE}: committed ${have.length} lines, generated ${want.length} lines; first difference at line ${first + 1}`,
  )
  // Trailing spaces on a line are part of the comparison but invisible in a log.
  const both = first < have.length && first < want.length
  if (both && have[first].trimEnd() === want[first].trimEnd()) {
    console.error(`${GATE}: line ${first + 1} differs only in trailing whitespace`)
  }
  printSide('committed', have, first, '- ')
  printSide('generated', want, first, '+ ')
}

const norm = (s) => s.replace(/\r\n/g, '\n').trimEnd()
const committedNorm = norm(readFileSync(COMMITTED, 'utf8'))
const generatedNorm = norm(generated)
if (generatedNorm !== committedNorm) {
  printDrift(committedNorm, generatedNorm)
  fail(GATE, `${COMMITTED} is stale vs the live schema. Run \`pnpm db:types\` and commit the diff.`)
}

ok(GATE, `${COMMITTED} matches the live schema`)

// tools/lib/lane-handoff.mjs — a gate that cannot run its check in one CI lane names the lane
// that does, and the workflow text has to prove it.
//
// WHY. A live-stack gate (types-drift) has nothing to compare against in CI's `static` job,
// where no Supabase stack runs. Through 2.0.10 it printed `SKIPPED` there on every run, the
// same line a laptop gets, followed by a claim nothing checked ("enforced in the CI supabase
// lane"): the lane could lose the step, or run it where a missing stack skips too, and every
// log would read the same. That skip also made a zero-skip bar unreachable for an unmodified
// install. So under CI's posture the gate HANDS OFF instead of skipping, and the hand-off
// holds only when the workflow text shows the check cannot be skipped where it is handed:
//   - the workflow runs on EVERY pull request: `on:` names `pull_request` bare (block form
//     with nothing under it, a bare scalar, or a plain flow sequence). A filter, a flow
//     mapping, or any other shape is a condition this reading does not evaluate;
//   - its top-level `defaults:` moves no step (no `working-directory`) and selects no shell
//     but bash, and it sets no top-level `env:`;
//   - the job carries no `if:`, no `needs:` (a skipped need skips the job, and the gate
//     summary passes a skipped lane), no `strategy:`, no `defaults:`, no `env:` and no
//     truthy `continue-on-error`;
//   - it runs `after` (the stack starting) as a step and the gate's fail-closed command as a
//     LATER step, each with no `continue-on-error`, no `working-directory`, no shell but bash,
//     no `env:`, and no condition but the post-merge reuse clause (REUSE_CONDITION);
//   - every step of the job with `id: reuse` runs exactly `REUSE_COMMAND --job "<its name>"`
//     under bash, with no `env:` but the job token, so the reuse clause can only mean what
//     lane-reuse.mjs decides: the push whose merged pull request passed this lane on the
//     identical tree;
//   - a job of the same workflow runs FAN_IN_COMMAND (the gate summary a branch rule
//     requires) under `if: always()`, with this job among its `needs:` and no
//     `continue-on-error`, `defaults:` or `env:` of its own, and every summary step can go
//     red: it runs FAN_IN_COMMAND alone, or piped to the step summary ONLY under `shell: bash`
//     (GitHub runs that with pipefail; a bare pipeline reports `tee`'s status), with no
//     condition, no `continue-on-error` and no `env:` but the needs context it reads. Every
//     job whose text names FAN_IN_COMMAND is held to this, and one that runs it in no step
//     this reading can see (a `run: |` block) is a finding.
// Anything else is a finding, and the caller FAILS with every finding listed. Outside CI's
// posture the gate still skips loudly: a laptop has no lane to hand the check to.
//
// YAML-SHAPED, NEVER YAML-PARSED, like every workflow check here: the jobs come from
// lib/workflow-hardening.mjs#jobsOf. A key may be quoted and may have spaces before its
// colon. FAIL CLOSED on what this reading cannot see: a line at a mapping's key indentation
// that is not a key it can read, or a key written twice, is a finding, never skipped; so is
// a `steps:` that is not a block sequence, a `run:` written as a block scalar, and a
// condition it would have to evaluate. PURE: the caller reads the files.
// SOURCE: docs/harness/README.md (skip-local / fail-closed-CI asymmetry) [corpus: harness/doctrine]
import { jobsOf } from './workflow-hardening.mjs'

/** The one step condition a hand-off may carry: post-merge lane reuse (quality-gate.yml). */
export const REUSE_CONDITION = "steps.reuse.outputs.hit != 'true'"
/** What a step with `id: reuse` must run for REUSE_CONDITION to mean post-merge reuse. */
const REUSE_COMMAND = 'node tools/ci/lane-reuse.mjs'
/** The fan-in a branch rule requires (quality-gate.yml's gate-summary). */
const FAN_IN_COMMAND = 'node tools/ci/summarize-gate.mjs'

// A mapping key, plain or quoted, spaces allowed before the colon, which must end the line or
// be followed by a space (`a:b` is a plain scalar in YAML, not a key).
const KEY = /^(["']?)([A-Za-z_][A-Za-z0-9_-]*)\1\s*:(?=\s|$)(.*)$/
// `on:` written on one line: `pull_request` bare, or a plain flow sequence naming it.
const PR_INLINE = /^(?:pull_request|\[[\w\s,-]*\bpull_request\b[\w\s,-]*\])$/
// A value that puts nothing under `pull_request` (block form).
const NO_FILTER = new Set(['', 'null', '~', '{}'])
// One plain block-sequence entry: `- name`.
const SEQ_ITEM = /^-\s+([\w-]+)\s*(?:#.*)?$/

/** @param {string} text */
const toLines = (text) => text.replace(/\r\n?/g, '\n').split('\n')

/** @param {string} line */
const indentOf = (line) => line.length - line.trimStart().length

/** @param {string} line */
const isNoise = (line) => {
  const t = line.trim()
  return t === '' || t.startsWith('#')
}

/** A scalar as written after `key:`: trailing comment and one pair of quotes removed. @param {string} raw */
function scalar(raw) {
  const v = raw.replace(/\s+#.*$/, '').trim()
  const quoted = /^(["'])(.*)\1$/.exec(v)
  return quoted ? quoted[2] : v
}

/**
 * The keys of a mapping whose entries sit at the indentation of its first content line, and
 * every line at that indentation this reading cannot take as a key (or that repeats one).
 * @param {string[]} lines
 * @returns {{ keys: Map<string, { at: number, value: string }>, unreadable: string[] }}
 */
function keysOf(lines) {
  const keys = new Map()
  const unreadable = []
  const first = lines.find((l) => !isNoise(l))
  if (first === undefined) return { keys, unreadable }
  const indent = indentOf(first)
  for (const [at, line] of lines.entries()) {
    if (isNoise(line) || indentOf(line) !== indent) continue
    const m = KEY.exec(line.trim())
    if (m === null) unreadable.push(`a line this check cannot read as a key (${line.trim()})`)
    else if (keys.has(m[2])) unreadable.push(`\`${m[2]}\` written twice`)
    else keys.set(m[2], { at, value: m[3] })
  }
  return { keys, unreadable }
}

/** The lines under `lines[at]` that sit deeper than it (its block). @param {string[]} lines @param {number} at */
function blockUnder(lines, at) {
  const own = indentOf(lines[at])
  const out = []
  for (const line of lines.slice(at + 1)) {
    if (!isNoise(line) && indentOf(line) <= own) break
    out.push(line)
  }
  return out
}

/**
 * The names of a plain block sequence (`- a` per line, comments allowed), or null when any
 * content line is something else.
 * @param {string[]} lines @returns {string[] | null}
 */
function sequenceNames(lines) {
  const names = []
  for (const line of lines) {
    if (isNoise(line)) continue
    const m = SEQ_ITEM.exec(line.trim())
    if (m === null) return null
    names.push(m[1])
  }
  return names
}

/**
 * The names a `key:` lists: a bare scalar, a plain flow sequence, or a block sequence under
 * it; null when it is written any other way.
 * @param {string[]} lines @param {{ at: number, value: string }} entry
 * @returns {string[] | null}
 */
function namesOf(lines, entry) {
  const v = scalar(entry.value)
  if (v === '') return sequenceNames(blockUnder(lines, entry.at))
  const flow = /^\[([\w\s,-]*)\]$/.exec(v)
  if (flow)
    return flow[1]
      .split(',')
      .map((n) => n.trim())
      .filter((n) => n !== '')
  return /^[\w-]+$/.test(v) ? [v] : null
}

/** A top-level key of the workflow, or null. @param {string[]} lines @param {string} name */
function topLevel(lines, name) {
  for (const [at, line] of lines.entries()) {
    if (indentOf(line) !== 0 || isNoise(line)) continue
    const m = KEY.exec(line)
    if (m && m[2] === name) return { at, value: m[3] }
  }
  return null
}

/**
 * A step: its keys as scalars, its `env:` (null when it has none, 'unreadable' when it is not
 * a block mapping this reading can see), and what of it this reading could not see.
 * @typedef {{ values: Map<string, string>, env: Map<string, string> | null | 'unreadable', unreadable: string[] }} Step
 */

/**
 * One step item's lines as a Step.
 * @param {string[]} item @returns {Step}
 */
function stepOf(item) {
  const { keys, unreadable } = keysOf(item)
  const values = new Map([...keys].map(([k, { value }]) => [k, scalar(value)]))
  const entry = keys.get('env')
  /** @type {Step['env']} */
  let env = null
  if (entry !== undefined) {
    const block = keysOf(blockUnder(item, entry.at))
    env =
      scalar(entry.value) !== '' || block.unreadable.length > 0
        ? 'unreadable'
        : new Map([...block.keys].map(([k, { value }]) => [k, scalar(value)]))
  }
  return { values, env, unreadable }
}

/**
 * The steps of one job, or null when `steps:` is not a block sequence this reading can see.
 * @param {string[]} body the job's lines below its heading
 * @returns {Step[] | null}
 */
function stepsOf(body) {
  const steps = keysOf(body).keys.get('steps')
  if (steps === undefined || scalar(steps.value) !== '') return null
  const list = blockUnder(body, steps.at)
  const first = list.find((l) => !isNoise(l))
  if (first === undefined || !/^\s*-(\s|$)/.test(first)) return null
  const dash = indentOf(first)
  /** @type {string[][]} */
  const items = []
  for (const line of list) {
    if (isNoise(line)) continue
    if (indentOf(line) < dash) return null
    if (indentOf(line) === dash) {
      if (!/^\s*-(\s|$)/.test(line)) return null
      items.push([line.replace(/^(\s*)-/, '$1 ')])
    } else items.at(-1)?.push(line)
  }
  return items.map(stepOf)
}

/**
 * Whether the workflow runs on every pull request (see the header).
 * @param {string[]} lines
 */
function runsOnEveryPullRequest(lines) {
  const on = topLevel(lines, 'on')
  if (on === null) return false
  const inline = scalar(on.value)
  if (inline !== '') return PR_INLINE.test(inline)
  const block = blockUnder(lines, on.at)
  const first = block.find((l) => !isNoise(l))
  if (first === undefined) return false
  if (first.trimStart().startsWith('-'))
    return sequenceNames(block)?.includes('pull_request') ?? false
  const { keys, unreadable } = keysOf(block)
  const pr = keys.get('pull_request')
  return (
    unreadable.length === 0 &&
    pr !== undefined &&
    NO_FILTER.has(scalar(pr.value)) &&
    blockUnder(block, pr.at).every(isNoise)
  )
}

/**
 * Why a `run:` defaults block (top-level, under `defaults:`) could move or re-shell a step.
 * @param {string[]} lines the lines of the block that holds `defaults:` @param {number} at
 * @param {string} what
 */
function defaultsProblems(lines, at, what) {
  const { keys, unreadable } = keysOf(blockUnder(lines, at))
  const out = unreadable.map((u) => `${what}: ${u}`)
  for (const key of keys.keys()) if (key !== 'run') out.push(`${what} sets \`${key}\``)
  const run = keys.get('run')
  if (run === undefined) return out
  const under = blockUnder(blockUnder(lines, at), run.at)
  const inner = keysOf(under)
  out.push(...inner.unreadable.map((u) => `${what}.run: ${u}`))
  if (scalar(run.value) !== '') out.push(`${what}.run is not a block this check can read`)
  for (const [key, { value }] of inner.keys) {
    if (key !== 'shell' || scalar(value) !== 'bash') {
      out.push(`${what}.run sets ${key}: ${scalar(value)}, which can move or re-shell every step`)
    }
  }
  return out
}

/** The workflow-level reasons (trigger, defaults, env). @param {{ file: string, lines: string[] }} ctx */
function workflowProblems({ file, lines }) {
  const out = []
  if (!runsOnEveryPullRequest(lines)) out.push(`${file} does not run on every pull request`)
  const defaults = topLevel(lines, 'defaults')
  if (defaults !== null) out.push(...defaultsProblems(lines, defaults.at, `${file}'s defaults:`))
  if (topLevel(lines, 'env') !== null)
    out.push(`${file} sets a top-level env:, which reaches every step`)
  return out
}

/**
 * The job-level reasons: a condition, a need, a matrix, defaults, env, a non-blocking red, an
 * unread line.
 * @param {string[]} body @param {string} where
 */
function jobLevelProblems(body, where) {
  const { keys, unreadable } = keysOf(body)
  const out = unreadable.map((u) => `${where}: ${u}`)
  if (keys.has('if')) out.push(`${where} is conditional (job-level if:)`)
  if (keys.has('needs')) {
    out.push(`${where} waits on other jobs (needs:), and a skipped need skips it`)
  }
  if (keys.has('defaults')) {
    out.push(`${where} sets job-level defaults:, which can move or re-shell its steps`)
  }
  if (keys.has('strategy')) {
    out.push(`${where} runs under strategy:, so its result is a matrix's, not one job's`)
  }
  if (keys.has('env')) out.push(`${where} sets job-level env:, which reaches every step`)
  const coe = keys.get('continue-on-error')
  const value = coe === undefined ? 'false' : scalar(coe.value)
  if (value !== 'false') out.push(`${where} carries continue-on-error: ${value}`)
  return out
}

/**
 * What a step's `env:` sets beyond `allowed` (each name with its exact value).
 * @param {Step} step @param {string} what @param {Record<string, string>} allowed
 */
function envProblems(step, what, allowed) {
  if (step.env === null) return []
  if (step.env === 'unreadable') return [`${what} sets an env: this check cannot read`]
  return [...step.env]
    .filter(([name, value]) => allowed[name] !== value)
    .map(([name]) => `${what} sets env ${name}, which can change what it does`)
}

/**
 * Why `step` cannot carry the hand-off (empty when it can).
 * @param {Step} step @param {string} what
 * @param {{ env?: Record<string, string>, allowedIf?: string[] }} [opts] `env`: the
 *   variables (name → exact value) it may set; `allowedIf`: the conditions it may carry
 */
function stepProblems(step, what, { env = {}, allowedIf = [REUSE_CONDITION] } = {}) {
  const out = step.unreadable.map((u) => `${what}: ${u}`)
  const coe = step.values.get('continue-on-error')
  if (coe !== undefined && coe !== 'false') out.push(`${what} carries continue-on-error: ${coe}`)
  const cond = step.values.get('if')
  if (cond !== undefined && !allowedIf.includes(cond))
    out.push(`${what} is conditional (if: ${cond})`)
  const shell = step.values.get('shell')
  if (shell !== undefined && shell !== 'bash') out.push(`${what} runs under shell: ${shell}`)
  const dir = step.values.get('working-directory')
  if (dir !== undefined) out.push(`${what} runs in working-directory: ${dir}`)
  return [...out, ...envProblems(step, what, env)]
}

// The job token is the one variable lane-reuse.mjs takes from its step: the gh CLI's credential
// for asking the API about this repository's runs. Pinned to that exact value; every other input
// it reads (GITHUB_SHA, GITHUB_EVENT_NAME, …) is the runner's, and a step env could replace it.
const REUSE_ENV = { GH_TOKEN: '${{ github.token }}' }
// The reuse step may be limited to pushes (quality-gate.yml): a step that does not run sets no
// `hit`, so every guarded step runs.
const REUSE_IF = ["github.event_name == 'push'"]
// The needs context is the summary script's input (summarize-gate.mjs reads NEEDS_JSON).
const FAN_IN_ENV = { NEEDS_JSON: '${{ toJSON(needs) }}' }

/**
 * Every `id: reuse` step must run exactly `REUSE_COMMAND --job "<the job's name>"` (its
 * `name:`, else its id, as GitHub names it), under bash, with no env but the job token:
 * anything after the command (`; echo hit=true >> …`), a custom `shell:` or a replaced
 * runner variable could set the output that skips the check.
 * @param {Step[]} steps @param {{ id: string, body: string[] }} job @param {string} where
 */
function reuseProblems(steps, job, where) {
  const name = keysOf(job.body).keys.get('name')
  const want = `${REUSE_COMMAND} --job "${name === undefined ? job.id : scalar(name.value)}"`
  const what = `${where}'s \`reuse\` step`
  return steps
    .filter((s) => s.values.get('id') === 'reuse')
    .flatMap((s) => [
      ...(s.values.get('run') === want
        ? []
        : [
            `${what} does not run exactly \`${want}\`, so \`if: ${REUSE_CONDITION}\` could skip the check on any run`,
          ]),
      ...stepProblems(s, what, { env: REUSE_ENV, allowedIf: REUSE_IF }),
    ])
}

/** A gate-summary step: one that runs FAN_IN_COMMAND. @param {Step} step */
const isFan = (step) => (step.values.get('run') ?? '').startsWith(FAN_IN_COMMAND)

/** The top-level `defaults.run.shell`, or null. @param {string[]} lines */
function workflowShell(lines) {
  const defaults = topLevel(lines, 'defaults')
  if (defaults === null) return null
  const block = blockUnder(lines, defaults.at)
  const run = keysOf(block).keys.get('run')
  if (run === undefined) return null
  const shell = keysOf(blockUnder(block, run.at)).keys.get('shell')
  return shell === undefined ? null : scalar(shell.value)
}

/**
 * Why a summary step could exit 0 over a red lane (empty when it cannot).
 * @param {Step} step @param {string} what @param {string | null} shell the workflow's default
 */
function fanStepProblems(step, what, shell) {
  const run = step.values.get('run') ?? ''
  const piped = `${FAN_IN_COMMAND} 2>&1 | tee -a "$GITHUB_STEP_SUMMARY"`
  const out = stepProblems(step, what, { env: FAN_IN_ENV, allowedIf: [] })
  if (run === FAN_IN_COMMAND) return out
  if (run !== piped) return [`${what} can exit 0 over a red lane (run: ${run})`, ...out]
  const bash = (step.values.get('shell') ?? shell) === 'bash'
  return bash
    ? out
    : [
        `${what} can exit 0 over a red lane: its pipeline runs without \`shell: bash\` (pipefail), so it reports tee's status`,
        ...out,
      ]
}

/**
 * One summary job's reasons: it must run whatever the lane's result, wait for the lane, keep
 * its own red, and every summary step must be able to go red.
 * @param {{ file: string, lines: string[] }} ctx
 * @param {{ id: string, body: string[], steps: Step[] | null }} fan @param {string} id
 * @param {string} where
 */
function oneFanProblems(ctx, fan, id, where) {
  const name = `${ctx.file}#${fan.id}`
  const { keys, unreadable } = keysOf(fan.body)
  const out = unreadable.map((u) => `${name}: ${u}`)
  const cond = keys.get('if')
  if (
    cond === undefined ||
    !/^(?:always\(\)|\$\{\{\s*always\(\)\s*\}\})$/.test(scalar(cond.value))
  ) {
    out.push(
      `${name} is not \`if: always()\`, so a red in ${where} skips the summary instead of failing it`,
    )
  }
  const needs = keys.get('needs')
  const names = needs === undefined ? null : namesOf(fan.body, needs)
  if (!names?.includes(id)) {
    out.push(`${where} is not among ${name}'s needs:, so the required check does not wait for it`)
  }
  const coe = keys.get('continue-on-error')
  if (coe !== undefined && scalar(coe.value) !== 'false') {
    out.push(`${name} carries continue-on-error: ${scalar(coe.value)}`)
  }
  if (keys.has('defaults'))
    out.push(`${name} sets job-level defaults:, which can re-shell its summary`)
  if (keys.has('env')) out.push(`${name} sets job-level env:, which reaches its summary`)
  const shell = workflowShell(ctx.lines)
  const summaries = (fan.steps ?? []).filter(isFan)
  if (summaries.length === 0) {
    out.push(
      `${name} names \`${FAN_IN_COMMAND}\` but runs it in no step this check can read, so nothing shows it can go red`,
    )
  }
  for (const step of summaries) {
    out.push(...fanStepProblems(step, `${name}'s summary step`, shell))
  }
  return out
}

/**
 * The fan-in a branch rule requires must wait for the job, whatever its result, and be able
 * to go red. A summary job is any job whose text (comments aside) names FAN_IN_COMMAND, so a
 * `run: |` block that ends in `|| true` is a summary this check cannot read, not a job it
 * passes over while a decoy step elsewhere satisfies it.
 * @param {{ file: string, lines: string[], jobs: { id: string, body: string[], steps: Step[] | null }[] }} ctx
 * @param {string} id @param {string} where
 */
function fanInProblems(ctx, id, where) {
  const fans = ctx.jobs.filter((j) => j.body.some((l) => !isNoise(l) && l.includes(FAN_IN_COMMAND)))
  if (fans.length === 0) {
    return [
      `${where}: no job in ${ctx.file} runs \`${FAN_IN_COMMAND}\` (the summary a branch rule requires), so nothing shows its red blocks a merge`,
    ]
  }
  return fans.flatMap((fan) => oneFanProblems(ctx, fan, id, where))
}

/**
 * Why one job cannot carry the hand-off (empty when it can), or null when it is no candidate:
 * it does not run `command` as a step, and its text does not name it either.
 * @param {{ file: string, lines: string[], jobs: { id: string, body: string[], steps: Step[] | null }[] }} ctx
 * @param {{ id: string, body: string[], steps: Step[] | null }} job
 * @param {{ command: string, after: string }} want
 * @returns {string[] | null}
 */
function jobProblems(ctx, job, { command, after }) {
  const where = `${ctx.file}#${job.id}`
  const { steps } = job
  if (steps === null) {
    const named = job.body.some((l) => l.includes(command))
    return named ? [`${where}'s \`steps:\` is not a block sequence this check can read`] : null
  }
  const at = steps.findIndex((s) => s.values.get('run') === command)
  if (at === -1) return null
  const start = steps.findIndex((s) => s.values.get('run') === after)
  return [
    ...workflowProblems(ctx),
    ...jobLevelProblems(job.body, where),
    ...(start === -1 || start > at
      ? [`${where} runs \`${command}\` with no earlier \`${after}\` step`]
      : stepProblems(steps[start], `${where}'s \`${after}\` step`)),
    ...stepProblems(steps[at], `${where}'s \`${command}\` step`),
    ...reuseProblems(steps, job, where),
    ...fanInProblems(ctx, job.id, where),
  ]
}

/**
 * Where `command` runs fail-closed in the workflows, proven from their text.
 * @param {{ file: string, text: string }[]} workflows each file's label and text
 * @param {{ command: string, after: string }} want `command`: the exact `run:` of the step
 *   that enforces the check; `after`: the exact `run:` of a step that must precede it in the
 *   same job (the stack starting)
 * @returns {{ lane: string | null, problems: string[] }} `lane` is `<file>#<job>` when one
 *   job proves the hand-off; otherwise every reason each candidate fell short
 */
export function provenHandOff(workflows, want) {
  const problems = []
  const unread = []
  for (const { file, text } of workflows) {
    const parsed = jobsOf(text)
    if (parsed === null) continue
    unread.push(...parsed.problems.map((p) => `${file}: ${p}`))
    const jobs = parsed.jobs.map((j) => {
      const body = j.lines.slice(1)
      return { id: j.id, body, steps: stepsOf(body) }
    })
    const ctx = { file, lines: toLines(text), jobs }
    for (const job of jobs) {
      const found = jobProblems(ctx, job, want)
      if (found === null) continue
      if (found.length === 0) return { lane: `${file}#${job.id}`, problems: [] }
      problems.push(...found)
    }
  }
  if (problems.length === 0) {
    const names = workflows.map((w) => w.file).join(', ') || 'no workflow file'
    problems.push(`no job runs \`${want.command}\` as a step (read: ${names})`)
  }
  return { lane: null, problems: [...problems, ...unread] }
}

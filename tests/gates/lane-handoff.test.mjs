// tools/lib/lane-handoff.mjs — the proof types-drift's CI-posture hand-off rests on. The gate
// passes in CI's `static` job only when this finds a job that starts the stack and then runs
// the gate fail-closed, so every way a lane can stop being that job has to be a finding here,
// and the shipped quality-gate.yml has to be the job it finds.
// SOURCE: template/base/tools/lib/lane-handoff.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  provenHandOff,
  REUSE_CONDITION,
} from '../../template/base/tools/lib/lane-handoff.mjs'

const WANT = { command: 'node tools/check-types-drift.mjs --require-stack', after: 'supabase start' }
const SHIPPED = readFileSync(
  fileURLToPath(new URL('../../template/base/github/workflows/quality-gate.yml', import.meta.url)),
  'utf8',
)
const LANE = 'quality-gate.yml#runtime-rls'

const DEFAULT_STEPS = [
  '      - name: Start',
  '        run: supabase start',
  '      - name: Drift',
  `        if: ${REUSE_CONDITION}`,
  `        run: ${WANT.command}`,
]
const DEFAULT_SUMMARY = [
  '  summary:',
  '    if: always()',
  '    needs: [other, lane]',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - run: node tools/ci/summarize-gate.mjs 2>&1 | tee -a "$GITHUB_STEP_SUMMARY"',
  '        shell: bash',
]
const PIPED = 'node tools/ci/summarize-gate.mjs 2>&1 | tee -a "$GITHUB_STEP_SUMMARY"'
const BASH_DEFAULTS = ['defaults:', '  run:', '    shell: bash']

/**
 * One workflow whose `lane` job runs `steps` (YAML lines, already indented as list items),
 * beside an unrelated `other` job and a `summary` fan-in that waits on both.
 * @param {{ on?: string, top?: string[], jobKeys?: string[], stepsLine?: string, steps?: string[], summary?: string[] }} [opts]
 */
function workflow({
  on = 'on:\n  pull_request:\n  push:\n    branches: [main]',
  top = [],
  jobKeys = [],
  stepsLine = '    steps:',
  steps = DEFAULT_STEPS,
  summary = DEFAULT_SUMMARY,
} = {}) {
  return [
    'name: w',
    on,
    ...top,
    'jobs:',
    '  other:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - run: echo hi',
    '  lane:',
    '    runs-on: ubuntu-latest',
    ...jobKeys.map((k) => `    ${k}`),
    stepsLine,
    ...steps,
    ...summary,
    '',
  ].join('\n')
}

const prove = (text, file = 'w.yml') => provenHandOff([{ file, text }], WANT)

/** The shipped workflow with `from` replaced (once, and it must be there) by `to`. */
function shippedWith(from, to) {
  assert.ok(SHIPPED.includes(from), `the shipped workflow no longer contains: ${from}`)
  return SHIPPED.replace(from, to)
}
const RUNTIME_RLS_HEAD = '  runtime-rls:\n    name: runtime (rls isolation + pgTAP, real postgres)\n'
const REUSE_RUN = 'run: node tools/ci/lane-reuse.mjs --job "runtime (rls isolation + pgTAP, real postgres)"'
const SUMMARY_STEP = '      - name: Summarize every lane (a skip is recorded, never a pass)\n'
const SUMMARY = "quality-gate.yml#gate-summary's summary step"

// ── The shipped merge gate ──────────────────────────────────────────────────────────────

test('the SHIPPED quality-gate.yml proves the hand-off, to runtime-rls', () => {
  assert.deepEqual(prove(SHIPPED, 'quality-gate.yml'), { lane: LANE, problems: [] })
})

test('the shipped workflow stops proving it when the flag, the step or the stack start goes', () => {
  const flagless = shippedWith(`run: ${WANT.command}`, 'run: node tools/check-types-drift.mjs')
  assert.equal(prove(flagless).lane, null)
  assert.match(prove(flagless).problems.join('\n'), /no job runs/)
  const startless = SHIPPED.replaceAll('run: supabase start', 'run: echo no stack')
  assert.match(prove(startless).problems.join('\n'), /runtime-rls runs .* with no earlier `supabase start`/)
})

test('the shipped workflow: runtime-rls waiting on a path-filtered lane (needs:) is no hand-off', () => {
  const r = prove(shippedWith(RUNTIME_RLS_HEAD, `${RUNTIME_RLS_HEAD}    needs: [db-scale]\n`), 'quality-gate.yml')
  assert.deepEqual(r.problems, [`${LANE} waits on other jobs (needs:), and a skipped need skips it`])
})

test('the shipped workflow: the gate summary must wait for runtime-rls, whatever its result', () => {
  const dropped = prove(shippedWith('      - runtime-rls\n', ''), 'quality-gate.yml')
  assert.deepEqual(dropped.problems, [
    `${LANE} is not among quality-gate.yml#gate-summary's needs:, so the required check does not wait for it`,
  ])
  const notAlways = prove(shippedWith('    if: always()\n    needs:\n', '    needs:\n'), 'quality-gate.yml')
  assert.deepEqual(notAlways.problems, [
    `quality-gate.yml#gate-summary is not \`if: always()\`, so a red in ${LANE} skips the summary instead of failing it`,
  ])
})

test('the shipped workflow: a `reuse` step that is not exactly lane-reuse.mjs breaks the reuse clause', () => {
  const notExactly = `${LANE}'s \`reuse\` step does not run exactly \`${REUSE_RUN.slice('run: '.length)}\`, so \`if: ${REUSE_CONDITION}\` could skip the check on any run`
  for (const run of [
    'run: echo "hit=true" >> "$GITHUB_OUTPUT"',
    `${REUSE_RUN}; echo hit=true >> "$GITHUB_OUTPUT"`,
    `${REUSE_RUN} || echo hit=true >> "$GITHUB_OUTPUT"`,
    'run: node tools/ci/lane-reuse.mjs --job "another lane"',
  ]) {
    assert.deepEqual(prove(shippedWith(REUSE_RUN, run), 'quality-gate.yml').problems, [notExactly], run)
  }
  const shelled = shippedWith(REUSE_RUN, `${REUSE_RUN}\n        shell: "sh -c 'echo hit=true >> $GITHUB_OUTPUT' {0}"`)
  assert.deepEqual(prove(shelled, 'quality-gate.yml').problems, [
    `${LANE}'s \`reuse\` step runs under shell: sh -c 'echo hit=true >> $GITHUB_OUTPUT' {0}`,
  ])
})

// Review 3: the summary STEP was never judged, so each of these still printed HANDED OFF.
test('the shipped workflow: a summary step that can exit 0 over a red lane is no hand-off', () => {
  const r = (text) => prove(text, 'quality-gate.yml').problems
  const tee = "its pipeline runs without `shell: bash` (pipefail), so it reports tee's status"
  assert.deepEqual(r(shippedWith('defaults:\n  run:\n    shell: bash\n', '')), [
    `${SUMMARY} can exit 0 over a red lane: ${tee}`,
  ])
  assert.deepEqual(r(shippedWith(`run: ${PIPED}`, 'run: node tools/ci/summarize-gate.mjs || true')), [
    `${SUMMARY} can exit 0 over a red lane (run: node tools/ci/summarize-gate.mjs || true)`,
  ])
  assert.deepEqual(r(shippedWith(SUMMARY_STEP, `${SUMMARY_STEP}        continue-on-error: true\n`)), [
    `${SUMMARY} carries continue-on-error: true`,
  ])
  assert.deepEqual(r(shippedWith(SUMMARY_STEP, `${SUMMARY_STEP}        if: success()\n`)), [
    `${SUMMARY} is conditional (if: success())`,
  ])
  assert.deepEqual(r(shippedWith(SUMMARY_STEP, `${SUMMARY_STEP}        shell: sh\n`)), [
    `${SUMMARY} can exit 0 over a red lane: ${tee}`,
    `${SUMMARY} runs under shell: sh`,
  ])
  assert.deepEqual(
    r(shippedWith('          NEEDS_JSON: ${{ toJSON(needs) }}\n', "          NEEDS_JSON: '{}'\n")),
    [`${SUMMARY} sets env NEEDS_JSON, which can change what it does`],
  )
})

// ── What proves it ──────────────────────────────────────────────────────────────────────

test('a minimal lane proves it, in every trigger and key spelling that hides nothing', () => {
  for (const opts of [
    {},
    { jobKeys: ['continue-on-error: false'] },
    { jobKeys: ['"timeout-minutes" : 30'] },
    { on: 'on: [push, pull_request]' },
    { on: '"on": pull_request' },
    { on: 'on:\n  - push\n  - pull_request' },
    { on: 'on:\n  pull_request: {}\n  push:' },
    { top: BASH_DEFAULTS },
    { top: BASH_DEFAULTS, summary: DEFAULT_SUMMARY.filter((l) => !l.includes('shell: bash')) },
    { summary: DEFAULT_SUMMARY.filter((l) => !l.includes('shell: bash')).map((l) => l.replace(PIPED, 'node tools/ci/summarize-gate.mjs')) },
    { summary: DEFAULT_SUMMARY.map((l) => l.replace('if: always()', 'if: ${{ always() }}')) },
    { summary: DEFAULT_SUMMARY.map((l) => l.replace('if: always()', "if: '${{always()}}'")) },
    {
      steps: [
        '      - id: reuse',
        "        if: github.event_name == 'push'",
        '        env:',
        '          GH_TOKEN: ${{ github.token }}',
        '        run: node tools/ci/lane-reuse.mjs --job "lane"',
        ...DEFAULT_STEPS,
      ],
    },
    { summary: DEFAULT_SUMMARY.map((l) => l.replace('needs: [other, lane]', 'needs: lane')) },
    {
      summary: DEFAULT_SUMMARY.map((l) =>
        l.replace('    needs: [other, lane]', '    needs:\n      # the lane\n      - lane'),
      ),
    },
  ]) {
    assert.deepEqual(prove(workflow(opts)), { lane: 'w.yml#lane', problems: [] }, JSON.stringify(opts))
  }
})

// ── What does not ───────────────────────────────────────────────────────────────────────

test('no job runs the command (absent, block scalar, wrong flags) → one finding naming the files read', () => {
  for (const steps of [
    ['      - run: supabase start', '      - run: node tools/check-types-drift.mjs'],
    ['      - run: supabase start', '      - run: |', `          ${WANT.command}`],
  ]) {
    const r = prove(workflow({ steps }))
    assert.equal(r.lane, null)
    assert.deepEqual(r.problems, [`no job runs \`${WANT.command}\` as a step (read: w.yml)`])
  }
  assert.deepEqual(provenHandOff([], WANT).problems, [
    `no job runs \`${WANT.command}\` as a step (read: no workflow file)`,
  ])
})

test('the stack must start EARLIER in the same job', () => {
  const late = prove(workflow({ steps: [`      - run: ${WANT.command}`, '      - run: supabase start'] }))
  assert.deepEqual(late.problems, [`w.yml#lane runs \`${WANT.command}\` with no earlier \`supabase start\` step`])
  const none = prove(workflow({ steps: [`      - run: ${WANT.command}`] }))
  assert.match(none.problems[0], /no earlier `supabase start`/)
})

test('a conditional, waiting, re-defaulted or non-blocking job is not a lane the check can be handed to', () => {
  /** @type {[string[], string][]} */
  const cases = [
    [["if: github.event_name == 'schedule'"], 'w.yml#lane is conditional (job-level if:)'],
    [['continue-on-error: true'], 'w.yml#lane carries continue-on-error: true'],
    [['needs: [other]'], 'w.yml#lane waits on other jobs (needs:), and a skipped need skips it'],
    [['needs: other'], 'w.yml#lane waits on other jobs (needs:), and a skipped need skips it'],
    [
      ['defaults:', '  run:', '    working-directory: apps'],
      'w.yml#lane sets job-level defaults:, which can move or re-shell its steps',
    ],
    [
      ['strategy:', '  matrix:', '    shard: [1, 2]'],
      "w.yml#lane runs under strategy:, so its result is a matrix's, not one job's",
    ],
    [['env:', '  SUPABASE_DB_URL: postgres://elsewhere'], 'w.yml#lane sets job-level env:, which reaches every step'],
  ]
  for (const [jobKeys, problem] of cases) {
    assert.deepEqual(prove(workflow({ jobKeys })).problems, [problem], jobKeys.join(' / '))
  }
})

test('a conditional, non-blocking, re-shelled or moved STEP breaks it; only the reuse clause is allowed', () => {
  const at = (extra, start = []) =>
    prove(workflow({ steps: ['      - run: supabase start', ...start, `      - run: ${WANT.command}`, ...extra] }))
      .problems
  const drift = `w.yml#lane's \`${WANT.command}\` step`
  assert.deepEqual(at([], ['        if: false']), ["w.yml#lane's `supabase start` step is conditional (if: false)"])
  assert.deepEqual(at(['        continue-on-error: true']), [`${drift} carries continue-on-error: true`])
  assert.deepEqual(at(['        shell: pwsh']), [`${drift} runs under shell: pwsh`])
  assert.deepEqual(at(['        working-directory: apps/web']), [`${drift} runs in working-directory: apps/web`])
  assert.deepEqual(at(['        shell: bash']), [])
  assert.deepEqual(at(['        env:', '          SKIP_TYPES_DRIFT: "1"']), [
    `${drift} sets env SKIP_TYPES_DRIFT, which can change what it does`,
  ])
  assert.deepEqual(at([], ['        env:', '          SUPABASE_WORKDIR: elsewhere']), [
    "w.yml#lane's `supabase start` step sets env SUPABASE_WORKDIR, which can change what it does",
  ])
  assert.deepEqual(at(['        env: { CI: "false" }']), [`${drift} sets an env: this check cannot read`])
})

// Finding 1 of the review: a key this reading did not see was a key it did not judge.
test('QUOTED or SPACED keys are read, and a line that is no readable key is a finding', () => {
  assert.deepEqual(prove(workflow({ jobKeys: ['"if": false'] })).problems, [
    'w.yml#lane is conditional (job-level if:)',
  ])
  assert.deepEqual(prove(workflow({ jobKeys: ["'continue-on-error': true"] })).problems, [
    'w.yml#lane carries continue-on-error: true',
  ])
  const spaced = prove(
    workflow({
      steps: ['      - run: supabase start', `      - run: ${WANT.command}`, '        continue-on-error : true'],
    }),
  )
  assert.deepEqual(spaced.problems, [`w.yml#lane's \`${WANT.command}\` step carries continue-on-error: true`])
  const tagged = prove(workflow({ jobKeys: ['!!str if: false'] }))
  assert.deepEqual(tagged.problems, ['w.yml#lane: a line this check cannot read as a key (!!str if: false)'])
  const twice = prove(workflow({ jobKeys: ['continue-on-error: false', 'continue-on-error: true'] }))
  assert.deepEqual(twice.problems, ['w.yml#lane: `continue-on-error` written twice'])
  const stepLine = prove(
    workflow({ steps: ['      - run: supabase start', `      - run: ${WANT.command}`, '        ? if', '        : false'] }),
  )
  assert.deepEqual(stepLine.problems, [
    `w.yml#lane's \`${WANT.command}\` step: a line this check cannot read as a key (? if)`,
    `w.yml#lane's \`${WANT.command}\` step: a line this check cannot read as a key (: false)`,
  ])
})

// Finding 3 of the review: a one-line `on:` that is a flow MAPPING can carry filters.
test('a workflow that does not run on every pull request cannot take the check', () => {
  for (const on of [
    "on:\n  push:\n    branches: [main]\n  schedule:\n    - cron: '1 1 * * *'",
    'on:\n  pull_request:\n    paths: [supabase/**]',
    "on: { pull_request: { paths: 'supabase/**' } }",
    'on: {pull_request: {}}',
    'on: [push]',
    'on: [push, pull_request_target]',
    'on: pull_request_target',
    'on:\n  - push\n  - pull_request_target',
    'on:\n  pull_request:\n  "push" :\n    branches: [main]\n  ? workflow_dispatch',
    'name-only: true',
  ]) {
    const r = prove(workflow({ on }))
    assert.equal(r.lane, null, on)
    assert.deepEqual(r.problems, ['w.yml does not run on every pull request'], on)
  }
})

test('workflow-level defaults may select bash and nothing else', () => {
  const r = (lines) => prove(workflow({ top: ['defaults:', ...lines] })).problems
  assert.deepEqual(r(['  run:', '    working-directory: apps']), [
    "w.yml's defaults:.run sets working-directory: apps, which can move or re-shell every step",
  ])
  assert.deepEqual(r(['  run:', '    shell: pwsh']), [
    "w.yml's defaults:.run sets shell: pwsh, which can move or re-shell every step",
  ])
  assert.deepEqual(prove(workflow({ top: ['env:', '  CI: "false"'] })).problems, [
    'w.yml sets a top-level env:, which reaches every step',
  ])
})

test('the job must be among the needs of an `if: always()` summary fan-in', () => {
  assert.deepEqual(prove(workflow({ summary: [] })).problems, [
    'w.yml#lane: no job in w.yml runs `node tools/ci/summarize-gate.mjs` (the summary a branch rule requires), so nothing shows its red blocks a merge',
  ])
  const without = DEFAULT_SUMMARY.map((l) => l.replace('needs: [other, lane]', 'needs: [other]'))
  assert.deepEqual(prove(workflow({ summary: without })).problems, [
    "w.yml#lane is not among w.yml#summary's needs:, so the required check does not wait for it",
  ])
  const unconditional = DEFAULT_SUMMARY.filter((l) => !l.includes('if: always()'))
  assert.deepEqual(prove(workflow({ summary: unconditional })).problems, [
    'w.yml#summary is not `if: always()`, so a red in w.yml#lane skips the summary instead of failing it',
  ])
  for (const cond of ["always() && github.event_name == 'push'", '${{ always() && false }}', '!cancelled()', '${{ always() }} && x']) {
    const r = prove(workflow({ summary: DEFAULT_SUMMARY.map((l) => l.replace('if: always()', `if: ${cond}`)) }))
    assert.deepEqual(
      r.problems,
      ['w.yml#summary is not `if: always()`, so a red in w.yml#lane skips the summary instead of failing it'],
      cond,
    )
  }
})

test('every summary step must be able to go red: bare, or piped only under bash, unconditional, env-free', () => {
  const summaryWith = (/** @type {(l: string) => string[]} */ edit) =>
    prove(workflow({ summary: DEFAULT_SUMMARY.flatMap(edit) })).problems
  const step = "w.yml#summary's summary step"
  const tee = "its pipeline runs without `shell: bash` (pipefail), so it reports tee's status"
  assert.deepEqual(summaryWith((l) => (l.includes('shell: bash') ? [] : [l])), [`${step} can exit 0 over a red lane: ${tee}`])
  assert.deepEqual(
    prove(workflow({ top: ['defaults:', '  run:', '    working-directory: .'], summary: DEFAULT_SUMMARY.filter((l) => !l.includes('shell: bash')) })).problems,
    ["w.yml's defaults:.run sets working-directory: ., which can move or re-shell every step", `${step} can exit 0 over a red lane: ${tee}`],
  )
  for (const run of [
    'node tools/ci/summarize-gate.mjs || true',
    'node tools/ci/summarize-gate.mjs; exit 0',
    'node tools/ci/summarize-gate.mjs | tee -a "$GITHUB_STEP_SUMMARY"',
    `${PIPED} || true`,
  ]) {
    assert.deepEqual(summaryWith((l) => [l.replace(PIPED, run)]), [`${step} can exit 0 over a red lane (run: ${run})`], run)
  }
  const after = (/** @type {string[]} */ extra) => summaryWith((l) => (l.includes('shell: bash') ? [l, ...extra] : [l]))
  assert.deepEqual(after(['        continue-on-error: true']), [`${step} carries continue-on-error: true`])
  assert.deepEqual(after(['        if: ${{ always() }}']), [`${step} is conditional (if: \${{ always() }})`])
  assert.deepEqual(after(['        env:', '          NEEDS_JSON: "{}"']), [`${step} sets env NEEDS_JSON, which can change what it does`])
  assert.deepEqual(after(['        env:', '          NEEDS_JSON: ${{ toJSON(needs) }}']), [])
  const jobKey = (/** @type {string[]} */ keys) =>
    summaryWith((l) => (l === '    runs-on: ubuntu-latest' ? [l, ...keys.map((k) => `    ${k}`)] : [l]))
  assert.deepEqual(jobKey(['continue-on-error: true']), ['w.yml#summary carries continue-on-error: true'])
  assert.deepEqual(jobKey(['defaults:', '  run:', '    shell: sh']), ['w.yml#summary sets job-level defaults:, which can re-shell its summary'])
  assert.deepEqual(jobKey(['env:', '  NEEDS_JSON: "{}"']), ['w.yml#summary sets job-level env:, which reaches its summary'])
})

// Review 3 (low): the summary job was found by its READABLE steps, so a decoy job with a
// clean summary step satisfied the check while the real one hid `|| true` in a block scalar.
test('a job that names the summary but runs it in no readable step is a finding, decoy or not', () => {
  const decoy = [
    '  decoy:',
    '    if: always()',
    '    needs: [lane]',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - run: node tools/ci/summarize-gate.mjs',
  ]
  const blockScalar = DEFAULT_SUMMARY.flatMap((l) =>
    l.includes(PIPED)
      ? ['      - run: |', '          node tools/ci/summarize-gate.mjs || true']
      : l.includes('shell: bash')
        ? []
        : [l],
  )
  assert.deepEqual(prove(workflow({ summary: [...decoy, ...blockScalar] })).problems, [
    "w.yml#summary names `node tools/ci/summarize-gate.mjs` but runs it in no step this check can read, so nothing shows it can go red",
  ])
  assert.deepEqual(prove(workflow({ summary: [...decoy, ...DEFAULT_SUMMARY] })), { lane: 'w.yml#lane', problems: [] })
  const shipped = shippedWith(
    `        run: ${PIPED}\n`,
    `        run: |\n          ${PIPED} || true\n`,
  )
  const withDecoy = shipped.replace(
    '\njobs:\n',
    '\njobs:\n  decoy:\n    if: always()\n    needs: [runtime-rls]\n    runs-on: ubuntu-latest\n    steps:\n      - run: node tools/ci/summarize-gate.mjs\n',
  )
  assert.deepEqual(prove(withDecoy, 'quality-gate.yml').problems, [
    "quality-gate.yml#gate-summary names `node tools/ci/summarize-gate.mjs` but runs it in no step this check can read, so nothing shows it can go red",
  ])
})

test('a `reuse` step must be lane-reuse.mjs, or the reuse clause could skip the check', () => {
  const r = prove(
    workflow({
      steps: [
        '      - id: reuse',
        '        run: echo "hit=true" >> "$GITHUB_OUTPUT"',
        '      - run: supabase start',
        `        if: ${REUSE_CONDITION}`,
        `      - run: ${WANT.command}`,
        `        if: ${REUSE_CONDITION}`,
      ],
    }),
  )
  assert.deepEqual(r.problems, [
    `w.yml#lane's \`reuse\` step does not run exactly \`node tools/ci/lane-reuse.mjs --job "lane"\`, so \`if: ${REUSE_CONDITION}\` could skip the check on any run`,
  ])
  const reuse = (/** @type {string[]} */ extra) =>
    prove(
      workflow({
        steps: ['      - id: reuse', '        run: node tools/ci/lane-reuse.mjs --job "lane"', ...extra, ...DEFAULT_STEPS],
      }),
    ).problems
  const what = "w.yml#lane's `reuse` step"
  assert.deepEqual(reuse([]), [])
  assert.deepEqual(reuse(['        env:', '          GITHUB_SHA: deadbeef']), [`${what} sets env GITHUB_SHA, which can change what it does`])
  assert.deepEqual(reuse(['        env:', '          GH_TOKEN: ${{ secrets.OTHER }}']), [`${what} sets env GH_TOKEN, which can change what it does`])
  assert.deepEqual(reuse(['        if: always()']), [`${what} is conditional (if: always())`])
})

test('the first proving job wins across files; findings from a failed candidate are kept', () => {
  const bad = workflow({ jobKeys: ['if: false'] })
  const r = provenHandOff(
    [
      { file: 'a.yml', text: bad },
      { file: 'b.yml', text: workflow() },
    ],
    WANT,
  )
  assert.deepEqual(r, { lane: 'b.yml#lane', problems: [] })
  const both = provenHandOff([{ file: 'a.yml', text: bad }], WANT)
  assert.deepEqual(both, { lane: null, problems: ['a.yml#lane is conditional (job-level if:)'] })
})

// Finding 6 of the review: the flow-sequence case once rewrote the OTHER job's `steps:`, so it
// passed without ever reaching the lane job's.
test('a `steps:` this reading cannot see is a finding naming the job, never a proof', () => {
  const flow = prove(
    workflow({
      stepsLine: `    steps: [{ run: supabase start }, { run: ${WANT.command} }]`,
      steps: [],
    }),
  )
  assert.deepEqual(flow, {
    lane: null,
    problems: ["w.yml#lane's `steps:` is not a block sequence this check can read"],
  })
  const outdented = prove(
    workflow({ steps: ['      - run: supabase start', '    oops: 1', `      - run: ${WANT.command}`] }),
  )
  assert.equal(outdented.lane, null)
  const notSequence = prove(workflow({ steps: ['      run: supabase start', `      run2: ${WANT.command}`] }))
  assert.deepEqual(notSequence.problems, ["w.yml#lane's `steps:` is not a block sequence this check can read"])
  assert.equal(prove('name: x\non: pull_request\n').lane, null)
})

test('a job heading the jobs reader cannot see is reported beside the verdict', () => {
  const r = prove(workflow().replace('  lane:\n', '  "lane" x:\n'))
  assert.equal(r.lane, null)
  assert.match(r.problems.join('\n'), /w\.yml: line \d+ under `jobs:` is not a job id/)
})

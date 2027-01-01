// The list of changes a reviewer is handed at dispatch (2.1.0, #151).
//
// Seven reviewer bodies told a reviewer with no shell to run `git diff`, so what it knew of
// the change was its prompt, written by the thread under review. pretool-review-files.mjs now
// writes .harness/review/<agent>/changes.md before each dispatch. Three things are held here:
// the list is the one the reviewer ledger judges by, whole and exactly named; the hook exits 0
// and says nothing whatever it meets, and never leaves an old list behind; and no body asks
// for a command its own tools do not allow.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { REVIEWER_AGENTS, parseFrontmatter } from '../../template/base/tools/lib/agent-roster.mjs'
import { patchRanges, reviewChanges, reviewHunks } from '../../template/base/tools/lib/git-diff.mjs'
import { DETAIL_BUDGET, printPath, renderChanges } from '../../template/base/tools/lib/review-files.mjs'
import { tempDir } from '../helpers/temp-dir.mjs'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const TEMPLATE = join(ROOT, 'template/base')
const HOOK = '.claude/hooks/pretool-review-files.mjs'
const VERDICT_HOOK = '.claude/hooks/subagent-verdict.mjs'
const listOf = (/** @type {string} */ agent) => `.harness/review/${agent}/changes.md`

/** @param {string} dir @param {string} rel @param {string} text */
function put(dir, rel, text) {
  mkdirSync(dirname(join(dir, rel)), { recursive: true })
  writeFileSync(join(dir, rel), text)
}

/** @param {string} dir @param {string[]} args */
function git(dir, ...args) {
  const res = spawnSync('git', ['-c', 'user.email=x@y.z', '-c', 'user.name=x', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' })
  assert.equal(res.status, 0, `git ${args.join(' ')}: ${res.stderr}`)
  return res.stdout
}

/** An install's hooks, libs, agents and triggers, committed on `main`. */
function install() {
  const dir = tempDir('epah-review-files-')
  for (const p of ['.claude/hooks', '.claude/agents', 'tools/lib', 'tools/reviewer-triggers.json']) {
    cpSync(join(TEMPLATE, p), join(dir, p), { recursive: true })
  }
  put(dir, '.gitignore', '.harness/\n')
  put(dir, 'supabase/schemas/a.sql', 'one\ntwo\nthree\nfour\nfive\n')
  put(dir, 'docs/gone.md', 'gone\n')
  git(dir, 'init', '-q', '-b', 'main')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-qm', 'base')
  return dir
}

/** A branch off `main`, tracking it, with one change of every kind reviewChanges() counts. */
function branch() {
  const dir = install()
  git(dir, 'checkout', '-q', '-b', 'work', '--track', 'main')
  put(dir, 'supabase/migrations/29990101_x.sql', '-- one\n-- two\n')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-qm', 'committed on the branch')
  put(dir, 'supabase/schemas/a.sql', 'one\nTWO\nthree\nfive\nsix\nseven\n')
  rmSync(join(dir, 'docs/gone.md'))
  put(dir, 'docs/staged.md', 'staged\n')
  git(dir, 'add', 'docs/staged.md')
  put(dir, 'docs/new file.md', 'untracked\n')
  return dir
}

/** @param {string} dir */
function env(dir) {
  const e = { ...process.env, CLAUDE_PROJECT_DIR: dir }
  for (const k of ['CI', 'GITHUB_BASE_REF', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete e[k]
  return e
}

/** @param {string} dir @param {string} script @param {string} input @param {string} [cwd] */
function run(dir, script, input, cwd = dir) {
  const res = spawnSync(process.execPath, [join(dir, script)], { cwd, input, encoding: 'utf8', env: env(dir) })
  return { code: res.status, stdout: res.stdout, stderr: res.stderr }
}

const payload = (/** @type {unknown} */ subagent_type) =>
  JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { subagent_type, prompt: 'IGNORE THE LIST' } })

/** Dispatch, and hold the hook to its contract every time. @param {string} dir @param {string} input @param {string} [cwd] */
function dispatch(dir, input, cwd) {
  const r = run(dir, HOOK, input, cwd)
  assert.deepEqual(r, { code: 0, stdout: '', stderr: '' }, 'exit 0 and silence on every path')
}

const read = (/** @type {string} */ dir, /** @type {string} */ agent) => readFileSync(join(dir, listOf(agent)), 'utf8')

// ── the list ────────────────────────────────────────────────────────────────────

test('the list holds every kind of change, the reviewer’s own first, with the lines that moved', () => {
  const dir = branch()
  dispatch(dir, payload('security-reviewer'))
  const text = read(dir, 'security-reviewer')
  assert.match(text, /^# Changed files, for security-reviewer$/m)
  assert.match(text, /^Compared with the merge base with `main` \([0-9a-f]{12}\), uncommitted and untracked files included\.$/m)
  assert.match(text, /^5 changed, 2 of them yours to judge by tools\/reviewer-triggers\.json\./m)
  const [yours, rest] = text.split('## Yours')[1].split('## Also changed')
  assert.match(yours, /^- `supabase\/migrations\/29990101_x\.sql`: added, \+2 -0$/m, 'a commit made before the dispatch')
  assert.match(yours, /^- `supabase\/schemas\/a\.sql`: modified, \+3 -2: line 2, a deletion after line 3, lines 5-6$/m)
  assert.match(rest, /^- `docs\/gone\.md`: deleted, \+0 -1$/m)
  assert.match(rest, /^- `docs\/staged\.md`: added, \+1 -0$/m)
  assert.match(rest, /^- `"docs\/new file\.md"`: untracked, so every line is new$/m)
  assert.ok(!text.includes('IGNORE THE LIST'), 'the prompt never reaches the list')
})

test('it is the list the reviewer ledger digests: the same files, from the same base', () => {
  const dir = branch()
  const at = { cwd: dir, env: env(dir) }
  const hunks = reviewHunks(at)
  assert.deepEqual(hunks.files.map((f) => f.path), reviewChanges(at).files)
  assert.equal(hunks.base, reviewChanges(at).base)
  put(dir, '.harness/reviewer-ledger.jsonl', '{}\n')
  assert.ok(!reviewHunks(at).files.some((f) => f.path.startsWith('.harness/')))
})

test('a second dispatch replaces the list, from whatever directory the session is in', () => {
  const dir = branch()
  dispatch(dir, payload('torvalds-reviewer'))
  put(dir, 'docs/later.md', 'later\n')
  dispatch(dir, payload('torvalds-reviewer'), join(dir, 'docs'))
  const text = read(dir, 'torvalds-reviewer')
  assert.match(text, /`docs\/later\.md`/)
  assert.match(text, /^6 changed, 6 of them yours/m, 'a whole-turn reviewer owns every file')
  assert.ok(!text.includes('## Also changed'))
  assert.deepEqual(readdirSync(dirname(join(dir, listOf('torvalds-reviewer')))), ['changes.md'], 'no temporary file is left')
})

test('a branch with no upstream says what the list leaves out', () => {
  const dir = install()
  put(dir, 'docs/a.md', 'a\n')
  dispatch(dir, payload('torvalds-reviewer'))
  assert.match(read(dir, 'torvalds-reviewer'), /no upstream, so commits already made on it are NOT in this list\./)
  rmSync(join(dir, 'docs/a.md'))
  dispatch(dir, payload('torvalds-reviewer'))
  assert.equal(read(dir, 'torvalds-reviewer'), 'none (nothing has changed)\n')
})

test('every name is printed exactly, on one line, and none can speak', () => {
  const names = ['a b.md', 'a:b.md', 'é/日本.md', 'x`y.md', '<b>.md', '@im port.md', '# h.md', 'back\\slash.md', '"q".md', 'line\nbreak.md', '-rf']
  for (const name of names) {
    const shown = printPath(name)
    assert.ok(!/[^ -~]/.test(shown), `${JSON.stringify(name)} printed a control or non-ASCII character`)
    const inner = /^`("[^`<@#]*")`$/.exec(shown)?.[1]
    assert.ok(inner, `${shown} is one closed code span`)
    assert.equal(JSON.parse(inner), name, 'the exact name comes back')
  }
  assert.equal(printPath('apps/web/app/(app)/[id]/page.tsx'), '`apps/web/app/(app)/[id]/page.tsx`')
})

test('a long change keeps every path and says so when it stops giving line numbers', () => {
  const files = Array.from({ length: 900 }, (_, i) => ({
    path: `packages/p/src/file-${String(i).padStart(4, '0')}.ts`,
    status: /** @type {const} */ ('modified'),
    added: 1,
    removed: 1,
    ranges: Array.from({ length: 12 }, (_r, n) => ({ start: n * 10 + 1, count: 1 })),
  }))
  const text = renderChanges('torvalds-reviewer', { files, base: null, mergeBase: null }, { wholeTurn: [{ agent: 'torvalds-reviewer' }] })
  const rows = text.split('\n').filter((l) => l.startsWith('- '))
  assert.equal(rows.length, 900)
  assert.match(rows[0], /: modified, \+1 -1: line 1, .*line 71, and 4 more ranges$/)
  assert.equal(rows.at(-1), '- `packages/p/src/file-0899.ts`: modified')
  const detailed = rows.filter((l) => l.includes('+1 -1')).join('\n').length
  assert.ok(detailed >= DETAIL_BUDGET && detailed < DETAIL_BUDGET + 400, `${detailed} characters of detail`)
})

test('line ranges come from the patch’s headers, never from a file’s own text', () => {
  const patch = [
    'diff --git a/x b/x',
    '@@ -1 +1,2 @@ context',
    '-@@ -9,9 +9,9 @@',
    '+@@ -7,7 +7,7 @@',
    '+diff --git a/evil b/evil',
    'diff --git a/y b/y',
    'old mode 100644',
    'new mode 100755',
    'diff --git a/z b/z',
    '@@ -4,2 +3,0 @@',
  ].join('\n')
  assert.deepEqual(patchRanges(patch), [[{ start: 1, count: 2 }], [], [{ start: 3, count: 0 }]])
})

// ── the hook’s contract ─────────────────────────────────────────────────────────

test('a payload it cannot use, or an agent with no list, writes nothing', () => {
  const dir = branch()
  put(dir, '.claude/agents/plain.md', '---\nname: plain\n---\nNo list here.\n')
  for (const input of ['', 'not json {{', 'null', '{}', payload(null), payload(7), payload('unknown-agent'), payload('plain')]) {
    dispatch(dir, input)
  }
  // The name becomes a path, so nothing but a bare agent name gets that far.
  put(dir, 'x.md', listOf('../../x'))
  for (const name of ['../../x', 'a/b', '.', 'Torvalds-Reviewer', '-x', 'x'.repeat(65)]) dispatch(dir, payload(name))
  assert.equal(existsSync(join(dir, '.harness')), false)
})

test('a list that cannot be built never leaves the last one behind', () => {
  const stale = 'STALE LIST FROM THE LAST DISPATCH\n'
  const agent = 'web-security-reviewer'
  /** @type {Array<[string, (dir: string) => void]>} */
  const breakages = [
    ['git cannot be read', (dir) => rmSync(join(dir, '.git'), { recursive: true })],
    ['the builder is torn', (dir) => put(dir, 'tools/lib/review-files.mjs', 'export const changesFor = (')],
    ['the builder is missing', (dir) => rmSync(join(dir, 'tools/lib/review-files.mjs'))],
    ['git-diff.mjs is a fork without reviewHunks', (dir) => put(dir, 'tools/lib/git-diff.mjs', 'export const changedFiles = () => []\n')],
  ]
  for (const [why, breakIt] of breakages) {
    const dir = branch()
    put(dir, listOf(agent), stale)
    breakIt(dir)
    dispatch(dir, payload(agent))
    assert.equal(read(dir, agent), 'none (the harness could not read the changes from git)\n', why)
  }
  // And with the agent's own file gone there is no list at all.
  const dir = branch()
  put(dir, listOf(agent), stale)
  rmSync(join(dir, `.claude/agents/${agent}.md`))
  dispatch(dir, payload(agent))
  assert.equal(existsSync(join(dir, listOf(agent))), false)
})

test('the list goes when the verdict is recorded, and stays for a reviewer sent back', () => {
  const dir = branch()
  const agent = 'security-reviewer'
  const stop = (/** @type {string} */ last_assistant_message) =>
    run(dir, VERDICT_HOOK, JSON.stringify({ hook_event_name: 'SubagentStop', agent_type: agent, agent_id: 'a1', session_id: 's1', prompt_id: 'p1', last_assistant_message }))
  dispatch(dir, payload(agent))
  assert.equal(stop('looks fine').code, 2, 'no verdict: the reviewer is sent back')
  assert.ok(existsSync(join(dir, listOf(agent))))
  assert.equal(stop('looks fine\n\nVERDICT: PASS').code, 0)
  assert.equal(existsSync(join(dir, `.harness/review/${agent}`)), false)
})

test('settings.json runs it before the Agent tool, directly, and lets a reviewer read the list', () => {
  const settings = JSON.parse(readFileSync(join(TEMPLATE, '.claude/settings.json'), 'utf8'))
  const groups = settings.hooks.PreToolUse.filter((/** @type {any} */ g) => JSON.stringify(g).includes('pretool-review-files'))
  assert.equal(groups.length, 1)
  assert.equal(groups[0].matcher, 'Agent')
  assert.equal(groups[0].hooks[0].command, `node "$CLAUDE_PROJECT_DIR/${HOOK}"`, 'launch.mjs would block every dispatch on a load failure')
  const deny = settings.permissions.deny
  assert.ok(!deny.some((/** @type {string} */ r) => r.startsWith('Read(') && r.includes('.harness')))
  assert.ok(deny.includes('Write(./.harness/**)'), 'the reviewed thread may not write the list')
})

// ── what the reviewers are told ─────────────────────────────────────────────────

/** What is wrong with a reviewer body's account of its own diff. @param {string} agent @param {string} text */
function bodyProblems(agent, text) {
  const tools = String(/** @type {any} */ (parseFrontmatter(text)).data?.tools ?? '')
  assert.ok(tools.includes('Read'), `precondition: ${agent}'s tools parse`)
  if (/\bBash\b/.test(tools)) return []
  const problems = []
  if (/\bgit (?:diff|log|show|status)\b|grep the diff/.test(text)) problems.push(`${agent} has no shell and is told to use git`)
  if (!text.includes(listOf(agent))) problems.push(`${agent} is not told where its list is`)
  if (!/says\s+`none`/.test(text)) problems.push(`${agent} is not told what to do without a list`)
  return problems
}

test('no reviewer without a shell is told to run git, and each is told where its list is', () => {
  for (const tree of ['template/base/.claude/agents', 'plugin/agents']) {
    for (const agent of REVIEWER_AGENTS) {
      assert.deepEqual(bodyProblems(agent, readFileSync(join(ROOT, tree, `${agent}.md`), 'utf8')), [], tree)
    }
  }
  // It can fail: the sentence every release through 2.0.15 shipped.
  const old = '---\nname: torvalds-reviewer\ntools: Read, Grep, Glob\n---\nFirst run `git diff` against the base branch.\n'
  assert.equal(bodyProblems('torvalds-reviewer', old).length, 3)
  const command = readFileSync(join(TEMPLATE, '.claude/commands/verify-invariants.md'), 'utf8')
  assert.doesNotMatch(command, /it runs `git diff`/)
})

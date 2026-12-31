// tools/lib/review-files.mjs — the list of changes a reviewer is given at dispatch (2.1.0, #151).
//
// THE GAP. The reviewers hold Read, Grep and Glob and no shell, by design, and seven of their
// bodies told them to run `git diff`. So a reviewer learned what changed only from its
// dispatch prompt, which is written by the thread whose work is under review. The reviewer
// ledger meanwhile counts a PASS as covering every changed file its triggers own, whether or
// not the prompt named it.
//
// THE CHANNEL. .claude/hooks/pretool-review-files.mjs writes this text to
// .harness/review/<agent>/changes.md before each dispatch, and the reviewer's body reads it.
// Neither end is the reviewed thread's to write: the write guard and the bash guard refuse its
// writes under .harness/. It is a list and not the diff: a reviewer reads the files, and what
// the list adds is which files, and where in them.
//
// EVERY PATH IS PRINTED. Past DETAIL_BUDGET characters a file loses its counts and line
// ranges and keeps its line, so the list is never partial and never silently short.
//
// A file name is text its author chose, and this lands in an agent's context. A path the
// closed printer (lib/closed-text.mjs) accepts prints as it is; any other prints as a JSON
// string with everything but plain ASCII escaped, which is still the exact name.
// SOURCE: docs/harness/README.md (what a reviewer reads)
import { readFileSync } from 'node:fs'
import * as closed from './closed-text.mjs'
import { reviewHunks } from './git-diff.mjs'
import { owedByTurn } from './reviewer-verdicts.mjs'

const TRIGGERS = 'tools/reviewer-triggers.json'

/** Characters of detailed lines; every later file prints its path and status only. */
export const DETAIL_BUDGET = 9000
/** Line ranges printed for one file; the rest are counted. */
const RANGES_PER_FILE = 8

/** The exact path inside a code span, whatever characters it holds. @param {string} p */
export function printPath(p) {
  if (closed.path.ok(p)) return closed.path.print(p)
  const escaped = [...Array(p.length).keys()]
    .map((i) => p[i])
    .map((c) =>
      /[ -~]/.test(c) && !/[`<@#\\"]/.test(c)
        ? c
        : `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
    )
    .join('')
  return `\`"${escaped}"\``
}

/** @param {import('./git-diff.mjs').HunkRange} r */
const printRange = ({ start, count }) => {
  if (count === 0) return `a deletion after line ${start}`
  return count === 1 ? `line ${start}` : `lines ${start}-${start + count - 1}`
}

/** @param {import('./git-diff.mjs').HunkFile} f */
function printDetail(f) {
  if (f.status === 'untracked') return 'untracked, so every line is new'
  if (f.added === null) return `${f.status}, binary`
  const counts = `${f.status}, +${f.added} -${f.removed}`
  if (f.status !== 'modified' || f.ranges === null || f.ranges.length === 0) return counts
  const shown = f.ranges.slice(0, RANGES_PER_FILE).map(printRange).join(', ')
  const more = f.ranges.length - RANGES_PER_FILE
  return `${counts}: ${shown}${more > 0 ? `, and ${more} more ranges` : ''}`
}

/** @param {{ base: string | null, mergeBase: string | null }} from */
function printBase({ base, mergeBase }) {
  if (base === null || mergeBase === null) {
    return 'Compared with the last commit: this branch has no upstream, so commits already made on it are NOT in this list.'
  }
  return `Compared with the merge base with ${printPath(base)} (${mergeBase.slice(0, 12)}), uncommitted and untracked files included.`
}

/**
 * The text of changes.md. Pure.
 * @param {string} agent
 * @param {{ files: import('./git-diff.mjs').HunkFile[], base: string | null, mergeBase: string | null }} changes
 * @param {any} triggers parsed tools/reviewer-triggers.json, or null
 */
export function renderChanges(agent, changes, triggers) {
  const { files } = changes
  if (files.length === 0) return 'none (nothing has changed)\n'
  const owns = (/** @type {{ path: string }} */ f) =>
    owedByTurn([f.path], triggers).some((o) => o.agent === agent)
  const yours = files.filter(owns)
  const rest = files.filter((f) => !yours.includes(f))
  let spent = 0
  const print = (/** @type {import('./git-diff.mjs').HunkFile} */ f) => {
    const detail = spent < DETAIL_BUDGET ? printDetail(f) : f.status
    const line = `- ${printPath(f.path)}: ${detail}`
    spent += line.length + 1
    return line
  }
  const out = [
    `# Changed files, for ${agent}`,
    '',
    printBase(changes),
    `${files.length} changed, ${yours.length} of them yours to judge by ${TRIGGERS}. Line numbers are of the file as it is now. Removed lines are counted, not shown.`,
  ]
  if (yours.length > 0) out.push('', '## Yours', '', ...yours.map(print))
  if (rest.length > 0) out.push('', '## Also changed', '', ...rest.map(print))
  return `${out.join('\n')}\n`
}

/** The trigger table, or null: without it every file is listed as "also changed". */
function readTriggers() {
  try {
    return JSON.parse(readFileSync(TRIGGERS, 'utf8'))
  } catch {
    return null
  }
}

/** changes.md for this agent and this tree. @param {string} agent @throws when git cannot be read */
export const changesFor = (agent) => renderChanges(agent, reviewHunks(), readTriggers())

#!/usr/bin/env node
// PreToolUse hook, matcher `Agent` (2.1.0, #151) — before a reviewer is dispatched, write the
// list of what changed to .harness/review/<agent>/changes.md, which its body tells it to read.
//
// WHY A FILE AND WHY HERE. The reviewers hold no shell, so none can run `git diff`, and until
// this hook the only account of the change they had was the prompt, written by the thread
// under review. PreToolUse completes before the tool runs, so the file is there at the
// subagent's first Read (CONTROL-PLANE-FACTS, Fact 19, observed at Claude Code 2.1.355).
// tools/lib/review-files.mjs says what the list holds.
//
// THE CONTRACT IS THE OPPOSITE OF A GUARD'S. It decides nothing about the dispatch: it exits 0
// on EVERY path and prints nothing. So it is invoked DIRECTLY and not through launch.mjs,
// whose exit 2 on a load failure would block every subagent, and it does not import
// lib/hookio.mjs, whose handlers turn a throw into exit 2. gate-integrity accepts the direct
// form.
//
// THE OLD LIST GOES FIRST. The file is deleted before anything that can fail, and the new one
// arrives whole, by rename. So a list that could not be built leaves no file, or one that
// says `none`, and never the previous dispatch's. The body treats both the same: it says so
// and reviews the files its prompt names. A missing list never makes a BLOCK, because a
// hook's fault is not the author's to fix. subagent-verdict.mjs deletes the file again when
// the reviewer's verdict is recorded.
//
// WHICH AGENTS. Any whose own file names its list, so there is no second roster to drift.
// It never reads the prompt.
// SOURCE: https://code.claude.com/docs/en/hooks (PreToolUse runs before the tool; exit codes)
// SOURCE: design/CONTROL-PLANE-FACTS.md (Fact 19)
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import process from 'node:process'

export const HARNESS_HOOK_VERSION = '2.1.0'

process.on('uncaughtException', () => process.exit(0))
process.on('unhandledRejection', () => process.exit(0))

const chunks = []
for await (const chunk of process.stdin) chunks.push(chunk)
const agent = JSON.parse(Buffer.concat(chunks).toString('utf8'))?.tool_input?.subagent_type

// The name becomes a path, so it has to be a bare agent name.
if (typeof agent === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(agent)) {
  // A session's shell can sit in a subdirectory; the reviewer reads from the project root.
  if (process.env.CLAUDE_PROJECT_DIR) process.chdir(process.env.CLAUDE_PROJECT_DIR)
  const dir = `.harness/review/${agent}`
  const file = `${dir}/changes.md`
  rmSync(file, { force: true })
  if (readFileSync(`.claude/agents/${agent}.md`, 'utf8').includes(file)) {
    let text = 'none (the harness could not read the changes from git)\n'
    try {
      const { changesFor } = await import('../../tools/lib/review-files.mjs')
      text = changesFor(agent)
    } catch {
      // the fixed line above; the reviewer says it had no list
    }
    mkdirSync(dir, { recursive: true })
    // Two dispatches of one reviewer can run at once: each writes its own temporary file.
    const partial = `${dir}/.changes-${process.pid}.tmp`
    writeFileSync(partial, text)
    renameSync(partial, file)
  }
}

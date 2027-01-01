#!/usr/bin/env node
// `next dev` MUST LEAVE A SCAFFOLD'S WORKING TREE AS IT FOUND IT (#316).
//
// Next 16.4 and later write agent instructions into apps/web/AGENTS.md when the dev server
// starts, under two separate options. A scaffold has its own AGENTS.md, so the shipped
// next.config.ts turns both off. Only the real server can say whether that still works: the
// options belong to Next, and a release can rename one or add a third.
//
// So this starts the server twice. As shipped, nothing new may appear under apps/web. With the
// two options taken out, apps/web/AGENTS.md MUST appear: that run is what shows the first one
// was able to fail. If Next stops writing the file at all, the second run reds, and the
// options and this script can both go.
//
//   usage: node scripts/ci/next-dev-clean.mjs <scaffold> [port]
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const READY_TIMEOUT_MS = 90_000
const OPTIONS = /^ {2}(?:agentRules: false|experimental: \{ agentUpgrade: false \}),\n/gm

const [dir, port = '4317'] = process.argv.slice(2)
if (dir === undefined) {
  console.error('usage: node scripts/ci/next-dev-clean.mjs <scaffold> [port]')
  process.exit(1)
}
const web = join(resolve(dir), 'apps/web')
const configFile = join(web, 'next.config.ts')
const agentFile = join(web, 'AGENTS.md')

const status = () =>
  execFileSync('git', ['status', '--porcelain', '--untracked-files=all', '.'], { cwd: web, encoding: 'utf8' })

/** Start the dev server, ask it for one page, stop it, and say what is new in the tree. */
async function leftBehind() {
  const before = status()
  const server = spawn(join(web, 'node_modules/.bin/next'), ['dev', '--webpack', '--port', port], {
    cwd: web,
    detached: true,
  })
  const exited = new Promise((done) => server.on('exit', done))
  let output = ''
  for (const stream of [server.stdout, server.stderr]) {
    stream.on('data', (chunk) => {
      output += chunk
    })
  }
  const deadline = Date.now() + READY_TIMEOUT_MS
  while (!output.includes('Ready in') && Date.now() < deadline && server.exitCode === null) await sleep(200)
  const ready = output.includes('Ready in')
  // A page request, because the files are written after "Ready" and a page is what a person
  // opens next. The page's own answer is not under test: this scaffold has no backend.
  if (ready) await fetch(`http://127.0.0.1:${port}/sign-in`).then((r) => r.text(), () => null)
  if (server.pid !== undefined && server.exitCode === null) process.kill(-server.pid, 'SIGTERM')
  await exited
  if (!ready) throw new Error(`next dev was not ready in ${READY_TIMEOUT_MS / 1000} s:\n${output}`)
  return status()
    .split('\n')
    .filter((line) => line !== '' && !before.includes(line))
}

const shipped = readFileSync(configFile, 'utf8')
const problems = []
try {
  const left = await leftBehind()
  if (left.length > 0) problems.push(`next dev left these behind in a scaffold:\n${left.join('\n')}`)

  const without = shipped.replace(OPTIONS, '')
  if (without === shipped) problems.push('next.config.ts holds neither option, so there is nothing to compare')
  writeFileSync(configFile, without)
  await leftBehind()
  if (!existsSync(agentFile)) {
    problems.push('without the two options next dev wrote no apps/web/AGENTS.md, so the clean run proves nothing')
  }
} finally {
  writeFileSync(configFile, shipped)
  rmSync(agentFile, { force: true })
}
if (problems.length > 0) {
  for (const problem of problems) console.error(`::error::${problem}`)
  process.exit(1)
}
console.log('OK: next dev left apps/web as it found it, and wrote apps/web/AGENTS.md once the two options were gone')

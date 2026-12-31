#!/usr/bin/env node
// ADD THE REGISTER ROWS A MODULE'S README TELLS A PERSON TO ADD, EXACTLY AS WRITTEN.
//
// `enable` never writes a guard-protected register, so eval-live leaves `resilience` red until
// a person copies one row out of the module's README. The modules lane does the copying, from
// the README the scaffold received, so a row that is wrong on the page is red here.
//
//   usage: node scripts/ci/add-documented-rows.mjs <scaffold>
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const [dir] = process.argv.slice(2)
if (dir === undefined) {
  console.error('usage: node scripts/ci/add-documented-rows.mjs <scaffold>')
  process.exit(1)
}

const README = 'docs/modules/eval-live/README.md'
const REGISTER = 'tools/resilience.json'
const section = readFileSync(join(dir, README), 'utf8').split('### The `resilience` row to add')[1] ?? ''
const row = /```json\n([\s\S]*?)```/.exec(section)?.[1]
if (row === undefined) {
  console.error(`::error::${README} no longer shows the row to add to ${REGISTER}`)
  process.exit(1)
}
const file = join(dir, REGISTER)
const register = JSON.parse(readFileSync(file, 'utf8'))
register.seams.push(JSON.parse(row))
writeFileSync(file, `${JSON.stringify(register, null, 2)}\n`)
console.log(`${REGISTER}: added the row ${README} documents`)

#!/usr/bin/env node
// Gate: duplication (G17) — copy-paste rot cannot ship green. No machine check caught a
// block pasted across files, so the maintainability pillar's "deterministically
// world-class" claim was violable by the oldest smell there is. This is a zero-dep,
// deterministic token clone detector over apps/*/src + packages/*/src: it tokenizes each
// source (comments and whitespace stripped, string/number literals normalized so a paste
// that only swapped a constant still matches), slides a MIN_TOKENS window, and flags any
// run of ≥ MIN_TOKENS tokens that appears in two places. Exact-ish (type-1) matching, so
// a red is a genuine paste, not two functions that merely rhyme.
//
// NOT a floor step (the 21-gate floor is frozen): this runs as a Stop-chain step and a
// blocking CI lane. Ramped — on an install whose baseVersion predates the check it emits a
// NOTE instead of failing, so a consumer's pre-existing copy-paste never ambushes an
// `update`; in this lineage it ships in 0.1.0, so it is live from the first install.
// Reviewed accepted clones live in tools/duplication-allow.json (by content fingerprint,
// so an accepted clone stays accepted when it moves).
// SOURCE: docs/harness/README.md (skip-local / fail-closed-CI asymmetry) [corpus: harness/doctrine]
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { duplicationScanRoots, isGeneratedPath, isScannedName } from './lib/duplication-scope.mjs'
import { walkFiles } from './lib/fs-walk.mjs'
// A NAMESPACE import (2.1.0, #185) for `noteComplete` alone: it is new, and an install may run
// this gate over a forked tools/lib/gate.mjs that `update` parked. A named import of an export
// that file lacks fails at link time; through the namespace it is undefined, the guarded call
// is a no-op, and only the record is lost.
import * as gateLib from './lib/gate.mjs'
import { fail, failures, ok, skipOrFail } from './lib/gate.mjs'

const GATE = 'duplication'
const ALLOW = 'tools/duplication-allow.json'

// THE READ MODES (2.1.0, #186). `--sweep --json` prints the Single Home sweep's one document
// (every family's records and every leg's terminator) and `--explain '<key12>'` prints one
// record of it, both from lib/sweep.mjs. It is imported only here, so the Stop run, with no
// flag, is L0 alone: it loads no parser and no extractor, and prints no new line.
const argv = process.argv.slice(2)
if (argv.includes('--sweep') || argv.includes('--explain')) {
  const { sweepMain } = await import('./lib/sweep.mjs')
  process.exit(await sweepMain(argv))
}

// A clone must be at least this many tokens AND span this many lines — high enough that
// two structurally-similar-but-independent blocks don't trip, low enough that a real
// pasted function (~15+ lines) is caught. Tuned against the DRY reference scaffold.
const MIN_TOKENS = 70
const MIN_LINES = 6

// The scan roots and their exclusions live in lib/duplication-scope.mjs (2.1.0, #186), the
// one list this scan and the Single Home extractor both read: apps/*/src, the flat
// packages/*/src, the layered packages/*/*/src, apps/web/{app,lib}; tests, `.d.ts` and
// generated modules excluded.
const SCAN_ROOTS = duplicationScanRoots()
if (SCAN_ROOTS.length === 0) {
  skipOrFail(
    GATE,
    'no apps/*/src, packages/*/*/src or apps/web/{app,lib} to scan (no product source yet)',
  )
}

// ---- reviewed exemptions ------------------------------------------------------------
const allow = new Set()
if (existsSync(ALLOW)) {
  let parsed
  try {
    parsed = JSON.parse(readFileSync(ALLOW, 'utf8'))
  } catch (e) {
    fail(
      GATE,
      `${ALLOW} is not valid JSON (${e.message}) — the exemption list must be reviewable data`,
    )
  }
  if (!Array.isArray(parsed.allow)) {
    fail(
      GATE,
      `${ALLOW} must carry an "allow" ARRAY of {"fingerprint": string, "reason": string} entries`,
    )
  }
  for (const entry of parsed.allow) {
    const okShape =
      entry !== null &&
      typeof entry === 'object' &&
      typeof entry.fingerprint === 'string' &&
      typeof entry.reason === 'string' &&
      entry.reason.trim() !== ''
    if (!okShape) {
      fail(
        GATE,
        `${ALLOW}: every entry must be {"fingerprint": string, "reason": non-empty string} — got ${JSON.stringify(entry)}`,
      )
    }
    allow.add(entry.fingerprint)
  }
}

// ---- tokenizer ----------------------------------------------------------------------
// One regex, one pass. Whitespace and comments are matched (and skipped); strings /
// template literals become a single normalized `"S"` token and numbers `"N"`, so a paste
// that changed only a literal still matches; every other identifier/keyword/operator/
// punctuation char is a literal token. Regex literals are not special-cased (rare in
// product source; at worst a `/` splits a would-be clone, never a false match).
const TOKEN_RE =
  /(\s+)|(\/\/[^\n]*)|(\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\d[\w.]*)|([A-Za-z_$][\w$]*|[^\s])/g

/** @returns {{ value: string, line: number }[]} */
function tokenize(text) {
  const tokens = []
  let line = 1
  for (const m of text.matchAll(TOKEN_RE)) {
    const [whole, ws, lineComment, blockComment, str, num, other] = m
    if (ws !== undefined || lineComment !== undefined) {
      line += (whole.match(/\n/g) ?? []).length
      continue
    }
    if (blockComment !== undefined || str !== undefined) {
      const startLine = line
      line += (whole.match(/\n/g) ?? []).length
      if (blockComment !== undefined) continue
      tokens.push({ value: 'S', line: startLine })
      continue
    }
    if (num !== undefined) {
      tokens.push({ value: 'N', line })
      continue
    }
    if (other !== undefined) tokens.push({ value: other, line })
  }
  return tokens
}

// ---- fingerprint + extend clone detection -------------------------------------------
const files = []
for (const root of SCAN_ROOTS) {
  for (const rel of walkFiles(root, { filter: isScannedName })) {
    const path = `${root}/${rel}`
    if (isGeneratedPath(path)) continue
    files.push({ path, tokens: tokenize(readFileSync(path, 'utf8')) })
  }
}

const hashWindow = (tokens, start) => {
  let s = ''
  for (let k = 0; k < MIN_TOKENS; k += 1) s += `${tokens[start + k].value} `
  return createHash('sha1').update(s).digest('hex')
}

// A clone must be duplicated CODE, not a repeating DATA LITERAL — and the difference is not
// cosmetic, it is the difference between a true finding and a gate nobody can keep green.
//
// The tokenizer normalizes every string to `S` and every number to `N` (deliberately: a paste
// that swapped only a constant must still match). But that means a pure data table —
// `'nav.primary': 'Primary',` ninety-one times in a message catalog, a colour map, a lookup
// object — tokenizes to `S : S ,` repeating forever. EVERY window matches every other window,
// and the detector reports the table as duplicating itself. It did exactly that to the i18n
// catalog the moment it existed.
//
// Structure, not size, is what separates the two: real code names things. It has identifiers,
// keywords, operators. A data table has literals and punctuation and almost nothing else. So a
// run only counts as a clone if it contains enough DISTINCT non-literal tokens to be code.
// Eight is comfortably below any function worth extracting (`const`, a name, `=`, `(`, `)`,
// `{`, `return`, `}` is already eight) and far above any key/value table, which has two or
// three (`S`, `N`, `:`, `,`, and the braces).
// A NAME IS NOT STRUCTURE. Counting every non-literal token undercounts nothing but
// OVERCOUNTS the one case this heuristic exists to catch: a table whose values are
// member expressions rather than bare literals. `canvas: ramps.neutral[950],` repeated
// eight times is as much a data table as `'nav.primary': 'Primary',` repeated ninety —
// but it contributes `canvas`, `surface`, `edge`, `ink`, `ramps`, `.`, `neutral`, … and
// sails past the threshold. That is exactly how the shipped design-tokens palette
// (`color.ts` themes.dark / themes.light) reported itself as a clone on a clean tree.
//
// So two token positions are DATA, not code, and are discounted:
//   - an object-literal key   (`canvas` in `canvas: …`)     — the name of a slot
//   - a member property name  (`neutral` in `ramps.neutral`) — the name of a slot
// What survives is genuine structure: keywords, operators, calls, and the identifiers
// being operated ON (`ramps` still counts once). Real code keeps its score; a lookup
// table collapses to two or three.
const CODE_TOKEN_MIN = 8
const LITERAL = new Set(['S', 'N', ':', ',', '{', '}', '[', ']', '(', ')', ';', '.'])

function looksLikeData(tokens, start, len) {
  const distinct = new Set()
  for (let k = 0; k < len; k += 1) {
    const value = tokens[start + k].value
    if (LITERAL.has(value)) continue
    // Slot names carry no structure: skip `X` in `X:` and in `.X`.
    if (tokens[start + k + 1]?.value === ':') continue
    if (tokens[start + k - 1]?.value === '.') continue
    distinct.add(value)
  }
  return distinct.size < CODE_TOKEN_MIN
}

// A WHOLE-WINDOW DATA MARGIN IS NOT PART OF A CLONE (2.0.14). looksLikeData judges a run
// WHOLE, so a data table that runs straight into a short stretch of code passed as code. Take
// the web and mobile message catalogs: two runs of `S : S ,` rows that both end
// `} as const satisfies Record<string, Message>` and `export type`. When the two catalogs had
// the same number of rows after the point where the scan aligned them, the matching run was
// hundreds of data tokens plus that twelve-token tail. The tail's ten names cleared
// CODE_TOKEN_MIN, so the run reported as a clone. Only the rows took it past MIN_TOKENS.
//
// So a run is sized by its CODE CORE: the run minus an edge margin that is itself a whole
// window of data. A margin token is a literal (`S`, `N`), `:`, `,`, or a name directly before
// a `:` inside the run (the `X` in `X:`). A margin counts only when it is at least MIN_TOKENS
// long: seventy tokens of pure literals are data by this gate's own rule, while a shorter one
// stays part of the clone. That keeps a short literal table in front of pasted code inside the
// clone, where the copies' first difference may fall (a renamed first key). The core must then
// clear MIN_TOKENS and MIN_LINES itself. Data inside a code clone always counts toward it. The
// fingerprint and the reported sites are still the whole run's, so a clone that still reports
// keeps the fingerprint an allowlist entry names. Nothing new can report: every trimmed token is
// one looksLikeData never counts, and the core is never longer than the run.
const DATA_EDGE = new Set(['S', 'N', ':', ','])
const NAME = /^[A-Za-z_$][\w$]*$/

/** The [from, to) code core of the run tokens[start, start + len). */
function codeCore(tokens, start, len) {
  const end = start + len
  const isEdge = (k) =>
    DATA_EDGE.has(tokens[k].value) ||
    (k + 1 < end && tokens[k + 1].value === ':' && NAME.test(tokens[k].value))
  let from = start
  let to = end
  while (from < to && isEdge(from)) from += 1
  while (to > from && isEdge(to - 1)) to -= 1
  // A margin shorter than one window is not data by the gate's rule: it stays in the clone.
  if (from < to && from - start < MIN_TOKENS) from = start
  if (from < to && end - to < MIN_TOKENS) to = end
  return { from, to }
}

// windowHash -> first place it was seen. A later window matching it is a clone tail; we
// extend token-by-token to the maximal matching run and record the region once.
const firstSeen = new Map()
const clones = []
for (const file of files) {
  const { tokens } = file
  let i = 0
  while (i + MIN_TOKENS <= tokens.length) {
    const h = hashWindow(tokens, i)
    const prev = firstSeen.get(h)
    // Same-file self-overlap (a window matching itself shifted < MIN_TOKENS) is not a clone.
    const selfOverlap = prev !== undefined && prev.file === file && i - prev.index < MIN_TOKENS
    if (prev !== undefined && !selfOverlap) {
      const sameFile = prev.file === file
      let len = MIN_TOKENS
      while (
        i + len < tokens.length &&
        // Only within ONE file must the two regions not overlap; across files there is
        // no overlap to guard, so a cross-file clone extends to its full matching run.
        (!sameFile || prev.index + len < i) &&
        prev.file.tokens[prev.index + len] !== undefined &&
        prev.file.tokens[prev.index + len].value === tokens[i + len].value
      ) {
        len += 1
      }
      const aStart = prev.file.tokens[prev.index].line
      const aEnd = prev.file.tokens[prev.index + len - 1].line
      const bStart = tokens[i].line
      const bEnd = tokens[i + len - 1].line
      // A stable content fingerprint (normalized token run), so a reviewed-accepted clone
      // stays accepted after it moves lines.
      const fp = createHash('sha1')
        .update(
          tokens
            .slice(i, i + len)
            .map((t) => t.value)
            .join(' '),
        )
        .digest('hex')
        .slice(0, 12)
      // Sized by the code core (codeCore above); the two sites hold the same values, so one
      // pair of offsets trims both.
      const core = codeCore(tokens, i, len)
      const coreLen = core.to - core.from
      const lines = (t, from, to) => (to > from ? t[to - 1].line - t[from].line + 1 : 0)
      const at = prev.index - i
      const coreLines = Math.max(
        lines(prev.file.tokens, core.from + at, core.to + at),
        lines(tokens, core.from, core.to),
      )
      const bigEnough = coreLen >= MIN_TOKENS && coreLines >= MIN_LINES
      if (bigEnough && !looksLikeData(tokens, i, len) && !allow.has(fp)) {
        clones.push({
          fp,
          tokens: len,
          a: `${prev.file.path}:${aStart}-${aEnd}`,
          b: `${file.path}:${bStart}-${bEnd}`,
        })
      }
      i += len // skip past the clone
    } else {
      if (prev === undefined) firstSeen.set(h, { file, index: i })
      i += 1
    }
  }
}

const errs = clones.map(
  (c) =>
    `clone (${c.tokens} tokens, fingerprint ${c.fp}) — ${c.a} duplicates ${c.b}. Extract the shared logic into one function/module; if the repetition is genuinely irreducible, add {"fingerprint": "${c.fp}", "reason": …} to ${ALLOW} (reviewed).`,
)

// Ramp: an install predating this check carries copy-paste it never held them to — NOTE,
// don't ambush the update. In this lineage the check ships in 0.1.0: every fresh scaffold
// is turn-fatal.
// 0.4.0 DELETED THIS RAMP rather than expiring it. Its minVersion sat below v0.1.3,
// this lineage's oldest release, so gate.mjs returned false at `base >= minVersion` for
// every install that has ever existed: the escape was never reachable and the check has
// always been unconditional in practice. Removing the branch changes no behaviour on any
// real tree — it deletes a deadline that could not arrive.
// SOURCE: scripts/check-ramp-ledger.mjs (never-armed ramps)
//
// THE LEG TERMINATOR (2.1.0, #185). `duplication` is the first converted producer: its L0 leg,
// this whole-tree scan, records that it ran to a verdict, immediately before that verdict,
// so a green tree and a red one both write it. The no-source skip and a malformed allow file
// exit earlier and write none, and neither does a crash. The red text and the verdict do not
// change; the families' records arrive with the extractor (#186).
// SOURCE: docs/harness/gates-catalog.md ("Shared behavior")
gateLib.noteComplete?.({ producer: 'duplication', leg: 'l0' })
failures(GATE, errs)
ok(
  GATE,
  `${files.length} source file(s) scanned, no clones ≥ ${MIN_TOKENS} tokens / ${MIN_LINES} lines`,
)

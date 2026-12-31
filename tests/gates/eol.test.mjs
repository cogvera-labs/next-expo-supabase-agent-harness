// The end-of-life closure (0.9.9) — the control that asks whether a dependency's VENDOR
// still supports it, which nothing in the chain asked before. `framework-floor.json` asks
// whether a pin is PATCHED; a package below a floor has a fix waiting for it, and a package
// whose vendor has walked away has none, ever.
//
// Three halves, and the split between them IS the design:
//   - parseDeprecations / productionClosure / judgeDeprecations are CLOCKLESS and OFFLINE.
//     They read the npm registry's own `deprecated` message out of the RESOLVED lockfile,
//     which pnpm copies in at resolve time — a committed third-party artefact, so the check
//     rides chain step 12 without asking a live endpoint anything.
//   - judgeSupported is REVIEWED DATA, because there is nothing to derive: Expo publishes no
//     per-SDK end-of-life date in any machine-readable form, so a computed date would be
//     this repo's arithmetic behind a vendor's name.
//   - staleEolReview is CLOCKFUL. It rides the scheduled `floor-review` job only, and its
//     `today` is a parameter so this file can backdate a review without owning a calendar.
//
// THE LOAD-BEARING TEST IS THE PEER-EDGE ONE. `expo-router` peer-depends on
// `@testing-library/react-native`, pnpm records a resolved peer as an ordinary snapshot edge,
// and without the correction that drags jest 29 — and the deprecated `glob@7` and `inflight`
// inside it — into the "production" closure of a tree where the testing library is a
// devDependency. A control that reds a correct tree is a control somebody deletes.
// SOURCE: template/base/tools/lib/eol.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  arrivedAcceptances,
  eolReviewWindow,
  judgeDeprecations,
  judgeSupported,
  parseDeprecations,
  productionClosure,
  staleEolReview,
} from '../../template/base/tools/lib/eol.mjs'
import {
  MAX_REVIEW_WINDOW_DAYS,
  parseLockVersions,
} from '../../template/base/tools/lib/framework-floor.mjs'
import { cmpDotted } from '../../template/base/tools/lib/gate.mjs'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const SHIPPED = join(ROOT, 'template/base/tools/eol.json')
const shipped = () => JSON.parse(readFileSync(SHIPPED, 'utf8'))
const PATH = 'tools/eol.json'

// A lockfile fixture in the real v9 shape, small enough to reason about completely.
//
// `dev-tool` is a devDependency that pulls the deprecated `old-glob`; `app-runtime` is a
// production dependency that pulls the deprecated `old-uuid` through `build-helper`. And
// `app-runtime` PEER-depends on `dev-tool`, which is the shape that produced a live false
// positive before productionClosure learned to read peerDependencies: the peer edge makes
// `old-glob` look production-reachable when the only thing supplying `dev-tool` is a
// devDependency.
const LOCK = `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      app-runtime:
        specifier: ^1.0.0
        version: 1.2.0
    devDependencies:
      dev-tool:
        specifier: ^2.0.0
        version: 2.1.0

packages:

  app-runtime@1.2.0:
    resolution: {integrity: sha512-aaa}
    peerDependencies:
      dev-tool: '*'

  build-helper@3.0.0:
    resolution: {integrity: sha512-bbb}

  dev-tool@2.1.0:
    resolution: {integrity: sha512-ccc}

  old-glob@7.2.3:
    resolution: {integrity: sha512-ddd}
    deprecated: Old versions of glob are not supported, and contain widely publicized security vulnerabilities

  old-uuid@7.0.3:
    resolution: {integrity: sha512-eee}
    deprecated: uuid@10 and below is no longer supported.

snapshots:

  app-runtime@1.2.0(dev-tool@2.1.0):
    dependencies:
      build-helper: 3.0.0
      dev-tool: 2.1.0

  build-helper@3.0.0:
    dependencies:
      old-uuid: 7.0.3

  dev-tool@2.1.0:
    dependencies:
      old-glob: 7.2.3

  old-glob@7.2.3: {}

  old-uuid@7.0.3: {}
`

const REGISTER = {
  reviewedOn: '2026-08-12',
  reviewedUntil: '2026-09-12',
  products: [
    {
      id: 'app-runtime',
      package: 'app-runtime',
      match: 'major',
      supported: ['1'],
      policy: 'The vendor supports the latest two major lines, and says so on this page.',
      source: 'https://example.invalid/support',
    },
  ],
  deprecated: [
    {
      package: 'old-glob',
      majors: ['7'],
      scope: 'development',
      reason: 'the test runner picks it, nothing here selects it, and it discharges with that runner',
    },
    {
      package: 'old-uuid',
      majors: ['7'],
      scope: 'production',
      removalTarget: '0.10.0',
      reason: 'reached through the build helper in the production closure; re-reviewed at 0.10.0',
    },
  ],
}

const clone = (o) => JSON.parse(JSON.stringify(o))

/** Judge a register against the fixture lockfile. */
const judge = (register, over = {}) => {
  const { deprecated, scanned } = parseDeprecations(LOCK)
  const { production, dependents } = productionClosure(LOCK)
  return judgeDeprecations({
    register,
    path: PATH,
    deprecated,
    scanned,
    production,
    dependents,
    haveLock: true,
    ...over,
  })
}

// ---- the artefact this whole closure rests on -----------------------------------------
test('the registry deprecation message is read out of the lockfile verbatim', () => {
  const { deprecated, scanned } = parseDeprecations(LOCK)
  assert.equal(scanned, 5)
  assert.deepEqual([...deprecated.keys()].sort(), ['old-glob@7.2.3', 'old-uuid@7.0.3'])
  // Verbatim, not paraphrased: the entire evidentiary value is that a third party wrote it.
  assert.match(deprecated.get('old-glob@7.2.3'), /^Old versions of glob are not supported/)
})

test('a folded block scalar is gathered, not truncated to an empty deprecation', () => {
  const folded = LOCK.replace(
    '    deprecated: uuid@10 and below is no longer supported.',
    '    deprecated: >-\n      uuid@10 and below is\n      no longer supported.',
  )
  const { deprecated } = parseDeprecations(folded)
  assert.equal(deprecated.get('old-uuid@7.0.3'), 'uuid@10 and below is no longer supported.')
})

// ---- the production closure, and the peer edge that made it wrong ----------------------
test('the production closure follows real edges and excludes devDependencies', () => {
  const { production } = productionClosure(LOCK)
  assert.ok(production.has('app-runtime@1.2.0'))
  assert.ok(production.has('build-helper@3.0.0'))
  assert.ok(production.has('old-uuid@7.0.3'), 'reached through a production dependency')
  assert.ok(!production.has('dev-tool@2.1.0'), 'a devDependency root is not production')
})

test('a peer satisfied by a devDependency is NOT a production edge — the false positive', () => {
  const { production } = productionClosure(LOCK)
  // Without the peerDependencies correction, app-runtime -> dev-tool -> old-glob puts a
  // deprecated test-only package in the production closure and reds a correct tree.
  assert.ok(!production.has('old-glob@7.2.3'))
})

test('a peer satisfied by a PRODUCTION dependency stays an edge — the correction is narrow', () => {
  // dev-tool promoted to a production root: old-glob is now genuinely production-reachable,
  // and dropping every peer edge indiscriminately would have hidden it.
  const promoted = LOCK.replace(
    '    devDependencies:\n      dev-tool:\n        specifier: ^2.0.0\n        version: 2.1.0',
    '      dev-tool:\n        specifier: ^2.0.0\n        version: 2.1.0',
  )
  const { production } = productionClosure(promoted)
  assert.ok(production.has('old-glob@7.2.3'))
})

test('dependents name what pulls a package in, so the message can say what to do about it', () => {
  const { dependents } = productionClosure(LOCK)
  assert.deepEqual([...dependents.get('old-glob@7.2.3')], ['dev-tool@2.1.0'])
})

// ---- the census, both directions -------------------------------------------------------
test('the fixture register agrees with the fixture census — the clean case is real', () => {
  const { problems, judged, unsupportedInProduction } = judge(REGISTER)
  assert.deepEqual(problems, [])
  assert.equal(judged, 2)
  assert.equal(unsupportedInProduction, 1)
})

test('a deprecated package with no row reds, quoting the vendor and naming the parent', () => {
  const reg = clone(REGISTER)
  reg.deprecated = reg.deprecated.filter((r) => r.package !== 'old-glob')
  const { problems } = judge(reg)
  assert.equal(problems.length, 1)
  assert.match(problems[0], /old-glob@7\.2\.3 is DEPRECATED BY ITS VENDOR/)
  assert.match(problems[0], /Old versions of glob are not supported/)
  assert.match(problems[0], /arrives through dev-tool@2\.1\.0/)
})

test('a row whose subject the lockfile no longer deprecates reds — acceptances cannot rot', () => {
  const reg = clone(REGISTER)
  reg.deprecated.push({ package: 'gone', majors: ['1'], scope: 'development', reason: 'x'.repeat(20) })
  assert.match(judge(reg).problems.join('\n'), /which this lockfile does not resolve as deprecated/)
})

test('acceptance is per MAJOR LINE — the vendor’s next major is a new decision', () => {
  const reg = clone(REGISTER)
  reg.deprecated.find((r) => r.package === 'old-glob').majors = ['6']
  assert.match(judge(reg).problems.join('\n'), /old-glob@7\.2\.3 is DEPRECATED BY ITS VENDOR/)
})

// ---- scope is computed, not believed --------------------------------------------------
test('scope UNDERSTATED reds — a production dependency called development', () => {
  const reg = clone(REGISTER)
  const row = reg.deprecated.find((r) => r.package === 'old-uuid')
  row.scope = 'development'
  delete row.removalTarget
  assert.match(
    judge(reg).problems.join('\n'),
    /recorded as `development` scope, but the lockfile puts it in the PRODUCTION dependency closure/,
  )
})

test('scope OVERSTATED reds too — the register must agree with the tree both ways', () => {
  const reg = clone(REGISTER)
  const row = reg.deprecated.find((r) => r.package === 'old-glob')
  row.scope = 'production'
  row.removalTarget = '0.10.0'
  assert.match(
    judge(reg).problems.join('\n'),
    /recorded as `production` scope, but the lockfile reaches it only through devDependencies/,
  )
})

test('a production acceptance with no removalTarget reds — a debt with no date is permanent', () => {
  const reg = clone(REGISTER)
  delete reg.deprecated.find((r) => r.package === 'old-uuid').removalTarget
  assert.match(judge(reg).problems.join('\n'), /`removalTarget` is undefined/)
})

test('a removalTarget on a development row reds — nothing would ever judge it', () => {
  const reg = clone(REGISTER)
  reg.deprecated.find((r) => r.package === 'old-glob').removalTarget = '0.10.0'
  assert.match(judge(reg).problems.join('\n'), /belongs to production acceptances/)
})

test('an empty reason reds — an undocumented decision is indistinguishable from an oversight', () => {
  const reg = clone(REGISTER)
  reg.deprecated.find((r) => r.package === 'old-glob').reason = '   '
  assert.match(judge(reg).problems.join('\n'), /empty `reason`/)
})

// ---- anti-vacuity --------------------------------------------------------------------
test('a broken scanner is a hard finding, not a silent green', () => {
  const { problems } = judge(REGISTER, { deprecated: new Map(), scanned: 0 })
  assert.equal(problems.length, 1)
  assert.match(problems[0], /matched ZERO package entries/)
})

test('a CLEAN tree is not an error — zero deprecations is a legitimate state', () => {
  const clean = LOCK.replace(/^ {4}deprecated:.*$/gm, '    engines: {node: ">=18"}')
  const { deprecated, scanned } = parseDeprecations(clean)
  assert.equal(deprecated.size, 0)
  const { production, dependents } = productionClosure(clean)
  const { problems } = judgeDeprecations({
    register: { deprecated: [] },
    path: PATH,
    deprecated,
    scanned,
    production,
    dependents,
    haveLock: true,
  })
  assert.deepEqual(problems, [])
})

// ---- the arrival half, clockless ------------------------------------------------------
test('a production acceptance ARRIVES at its removalTarget and not before', () => {
  const rows = REGISTER.deprecated
  const at = (running) => arrivedAcceptances({ rows, path: PATH, running, cmp: cmpDotted })
  assert.deepEqual(at('0.9.9'), [], 'cmpDotted is numeric per segment, so 0.9.9 < 0.10.0')
  assert.deepEqual(at(null), [], 'no installed release means nothing to compare against')
  assert.match(at('0.10.0').join('\n'), /it has ARRIVED/)
  assert.match(at('1.0.0').join('\n'), /it has ARRIVED/)
})

test('a development acceptance never arrives — only production rows carry the debt', () => {
  const rows = [{ package: 'old-glob', scope: 'development', removalTarget: '0.1.0' }]
  assert.deepEqual(arrivedAcceptances({ rows, path: PATH, running: '9.9.9', cmp: cmpDotted }), [])
})

// ---- the vendor support floor ---------------------------------------------------------
const support = (register, pins) =>
  judgeSupported({
    register,
    path: PATH,
    catalogPins: new Map(Object.entries(pins)),
    resolved: parseLockVersions(LOCK),
  })

test('a pin on a supported line passes and is COUNTED — judged is reported, not implied', () => {
  const { problems, judged } = support(REGISTER, { 'app-runtime': '1.2.0' })
  assert.deepEqual(problems, [])
  assert.equal(judged, 1)
})

test('a pin on a line the vendor no longer supports reds, quoting the vendor and the URL', () => {
  const { problems } = support(REGISTER, { 'app-runtime': '0.9.0' })
  assert.equal(problems.length, 1)
  assert.match(problems[0], /is on the 0 line, which tools\/eol\.json does not list/)
  assert.match(problems[0], /The vendor's own words: "The vendor supports the latest two major/)
  assert.match(problems[0], /https:\/\/example\.invalid\/support/)
})

test('a supported set with no vendor QUOTE reds — otherwise it is our opinion, not theirs', () => {
  const reg = clone(REGISTER)
  reg.products[0].policy = 'trust us'
  assert.match(support(reg, {}).problems.join('\n'), /must carry the VENDOR'S OWN WORDS/)
})

test('a supported set with no SOURCE URL reds — the next reviewer must be able to re-read it', () => {
  const reg = clone(REGISTER)
  reg.products[0].source = 'the docs'
  assert.match(support(reg, {}).problems.join('\n'), /must be the URL the policy was read from/)
})

test('an empty supported set reds — it would red every version including the right one', () => {
  const reg = clone(REGISTER)
  reg.products[0].supported = []
  assert.match(support(reg, {}).problems.join('\n'), /must be a non-empty array/)
})

test('minor-series matching is a distinct mode — a 0.x vendor policy needs it', () => {
  const reg = {
    products: [
      {
        id: 'rn',
        package: 'react-native',
        match: 'minor',
        supported: ['0.86'],
        policy: 'We are committed to maintaining the latest three minor series of this library.',
        source: 'https://example.invalid/releases',
      },
    ],
  }
  assert.deepEqual(support(reg, { 'react-native': '0.86.2' }).problems, [])
  assert.match(support(reg, { 'react-native': '0.83.1' }).problems.join('\n'), /on the 0\.83 line/)
})

// ---- support exceptions: a pin kept on a line the vendor has dropped (2.0.15) -----------
// The register is reviewed data, so before exceptions existed the cheapest way past a red
// here was to leave a dropped line in `supported`, which makes the file say something false
// about the vendor. These prove the honest record works, is printed, and cannot go stale.
const RN = {
  products: [
    {
      id: 'rn',
      package: 'react-native',
      match: 'minor',
      supported: ['0.89', '0.88', '0.87'],
      policy: 'We are committed to maintaining the latest three minor series of this library.',
      source: 'https://example.invalid/releases',
      exceptions: [
        {
          line: '0.86',
          removalTarget: '2.1.0',
          reason: 'The SDK this scaffold is on pins this line, and the next SDK moves it off.',
        },
      ],
    },
  ],
}

test('an exception carries an unsupported pin, and the caller is told so it can print it', () => {
  const { problems, judged, carried } = support(RN, { 'react-native': '0.86.2' })
  assert.deepEqual(problems, [])
  assert.equal(judged, 1)
  assert.equal(carried.length, 1)
  assert.match(carried[0], /react-native@0\.86\.2 is on the 0\.86 line, which its VENDOR no longer supports/)
  assert.match(carried[0], /as an exception until harness 2\.1\.0: The SDK this scaffold is on/)
})

test('the same pin with the exception removed reds — the exception is what carries it', () => {
  const reg = clone(RN)
  delete reg.products[0].exceptions
  const { problems, carried } = support(reg, { 'react-native': '0.86.2' })
  assert.equal(problems.length, 1)
  assert.match(problems[0], /is on the 0\.86 line, which tools\/eol\.json does not list/)
  assert.deepEqual(carried, [])
})

test('an exception covers ONE line — another unsupported line beside it still reds', () => {
  const { problems } = support(RN, { 'react-native': '0.85.3' })
  assert.match(problems.join('\n'), /react-native@0\.85\.3 is on the 0\.85 line/)
})

test('an exception whose pin has moved reds — it cannot outlive its subject', () => {
  const { problems, carried } = support(RN, { 'react-native': '0.88.2' })
  assert.equal(problems.length, 1)
  assert.match(problems[0], /the exception for react-native 0\.86 matches no version this tree pins or resolves \(0\.88\.2\)/)
  assert.deepEqual(carried, [])
})

test('an exception for a product the tree does not have is silent, like the product', () => {
  const { problems, judged } = support(RN, {})
  assert.deepEqual(problems, [])
  assert.equal(judged, 0)
})

test('a malformed exception reds: no target, no reason, a range for a line, or a supported line', () => {
  const withException = (over) => {
    const reg = clone(RN)
    Object.assign(reg.products[0].exceptions[0], over)
    return support(reg, { 'react-native': '0.86.2' }).problems.join('\n')
  }
  assert.match(withException({ removalTarget: undefined }), /`removalTarget` is undefined — it must be a release/)
  assert.match(withException({ removalTarget: '2027-03-31' }), /`removalTarget` is "2027-03-31" — it must be a release/)
  assert.match(withException({ reason: 'later' }), /`reason` must say why/)
  assert.match(withException({ line: '0.x' }), /`line` must name ONE version line/)
  assert.match(withException({ line: '0' }), /`line` must name ONE version line/)
  assert.match(withException({ line: '0.87' }), /the same line is in `supported`/)
  const notAList = clone(RN)
  notAList.products[0].exceptions = notAList.products[0].exceptions[0]
  assert.match(
    support(notAList, { 'react-native': '0.86.2' }).problems.join('\n'),
    /`exceptions` must be an array/,
  )
})

test('a support exception ARRIVES at its removalTarget and not before', () => {
  const at = (running) =>
    arrivedAcceptances({ rows: [], products: RN.products, path: PATH, running, cmp: cmpDotted })
  assert.deepEqual(at('2.0.15'), [])
  assert.deepEqual(at(null), [], 'no installed release means nothing to compare against')
  assert.match(at('2.1.0').join('\n'), /keeps react-native on 0\.86, a line its VENDOR no longer supports/)
  assert.match(at('2.1.0').join('\n'), /it has ARRIVED/)
})

// ---- entries for one SDK line: one register, two kinds of tree (2.1.0) ------------------
// The harness's copy reaches projects on Expo SDK 57 and on 58, and jest 29 and jest 30 drag in
// different deprecated packages. `appliesWhen` says which tree an entry describes. What these
// hold is that the condition only ever takes an entry OUT: it must not excuse a package on a
// tree it does not describe, and must not weaken either direction where it does apply.
const conditional = (index, appliesWhen) => {
  const reg = clone(REGISTER)
  reg.deprecated[index].appliesWhen = appliesWhen
  return reg
}
const lockVersions = parseLockVersions(LOCK)

test('a row that applies to this tree judges exactly as an unconditional one', () => {
  const reg = conditional(0, { package: 'dev-tool', majors: ['2'] })
  assert.deepEqual(judge(reg, { resolved: lockVersions }).problems, [])
  // Still both ways: with its subject gone from the lockfile it is stale.
  const { problems } = judge(reg, { resolved: lockVersions, deprecated: new Map([['old-uuid@7.0.3', 'x']]) })
  assert.match(problems.join('\n'), /deprecated\[0\] accepts old-glob@7\.x, which this lockfile does not resolve/)
})

test('a row for another tree accepts NOTHING — the package it names reds as unlisted', () => {
  const reg = conditional(0, { package: 'dev-tool', majors: ['3'] })
  const { problems } = judge(reg, { resolved: lockVersions })
  assert.equal(problems.length, 1)
  assert.match(problems[0], /old-glob@7\.2\.3 is DEPRECATED BY ITS VENDOR and no row/)
})

test('a row for another tree is not stale, and a condition on an absent package never applies', () => {
  const reg = clone(REGISTER)
  const elsewhere = { package: 'other-runner', majors: ['1'] }
  reg.deprecated.push({ package: 'gone', majors: ['1'], scope: 'development', reason: 'only the other runner brings it', appliesWhen: elsewhere })
  assert.deepEqual(judge(reg, { resolved: lockVersions }).problems, [])
  // The same row with no condition is stale here, so the silence above is the condition's.
  delete reg.deprecated[2].appliesWhen
  assert.match(judge(reg, { resolved: lockVersions }).problems.join('\n'), /deprecated\[2\] accepts gone@1\.x/)
})

test('a malformed condition reds rather than quietly dropping the row', () => {
  for (const bad of [{}, { package: 'dev-tool' }, { package: 'dev-tool', majors: [] }, { package: '', majors: ['2'] }, { package: 'dev-tool', majors: ['2.x'] }, 'dev-tool@2', null]) {
    assert.match(judge(conditional(0, bad), { resolved: lockVersions }).problems.join('\n'), /`appliesWhen` must be/, JSON.stringify(bad))
  }
  const reg = clone(RN)
  reg.products[0].exceptions[0].appliesWhen = { package: 'expo' }
  assert.match(support(reg, { 'react-native': '0.86.2' }).problems.join('\n'), /`appliesWhen` must be/)
})

test('a conditional exception carries the pin on its own SDK line, and nothing on another', () => {
  const reg = clone(RN)
  reg.products[0].exceptions[0].appliesWhen = { package: 'expo', majors: ['57'] }
  // The catalog's pin decides before an install, the lockfile after one.
  const on57 = support(reg, { expo: '57.0.9', 'react-native': '0.86.2' })
  assert.deepEqual(on57.problems, [])
  assert.equal(on57.carried.length, 1)
  assert.deepEqual(support(reg, { expo: '58.1.5', 'react-native': '0.88.2' }).problems, [], 'not stale on the line it is not for')
  assert.match(support(reg, { expo: '58.1.5', 'react-native': '0.86.2' }).problems.join('\n'), /is on the 0\.86 line, which/)
})

test('a date on an entry for another tree does not arrive on this one', () => {
  const rows = conditional(1, { package: 'app-runtime', majors: ['1'] }).deprecated
  const at = (resolved) => arrivedAcceptances({ rows, path: PATH, running: '0.10.0', cmp: cmpDotted, resolved })
  assert.match(at(lockVersions).join('\n'), /it has ARRIVED/)
  assert.deepEqual(at(new Map([['app-runtime', new Set(['2.0.0'])]])), [])
})

test('a product absent from both the catalog and the lockfile is silent, not red', () => {
  // A scaffold that dropped apps/mobile has no `expo`, and demanding one would be this gate
  // asserting a product shape the harness does not require. Absent from BOTH sources — an
  // empty catalog is not enough, since the lockfile half would still find it.
  const { problems, judged } = judgeSupported({
    register: REGISTER,
    path: PATH,
    catalogPins: new Map(),
    resolved: new Map(),
  })
  assert.deepEqual(problems, [])
  assert.equal(judged, 0)
})

// ---- the review window: legitimacy (clockless) and lapse (clockful) -------------------
test('the review window is bounded, and the bound is the framework floor’s own constant', () => {
  const reg = clone(REGISTER)
  reg.reviewedUntil = '2099-01-01'
  const problems = eolReviewWindow({ register: reg, path: PATH, maxWindowDays: MAX_REVIEW_WINDOW_DAYS })
  assert.equal(problems.length, 1)
  assert.match(problems[0], /over the 31-day maximum/)
})

test('a window that expired before it opened reds', () => {
  const reg = clone(REGISTER)
  reg.reviewedUntil = '2026-08-01'
  assert.match(
    eolReviewWindow({ register: reg, path: PATH, maxWindowDays: MAX_REVIEW_WINDOW_DAYS }).join('\n'),
    /is BEFORE reviewedOn/,
  )
})

test('a non-ISO review date reds rather than being silently unjudgeable', () => {
  const reg = clone(REGISTER)
  reg.reviewedOn = 'last Tuesday'
  assert.match(
    eolReviewWindow({ register: reg, path: PATH, maxWindowDays: MAX_REVIEW_WINDOW_DAYS }).join('\n'),
    /must both be ISO dates/,
  )
})

test('the CLOCKFUL half lapses on a date and not before — `today` is a parameter', () => {
  assert.deepEqual(staleEolReview({ register: REGISTER, path: PATH, today: '2026-09-12' }), [])
  assert.match(
    staleEolReview({ register: REGISTER, path: PATH, today: '2026-09-13' }).join('\n'),
    /its review lapsed on 2026-09-12/,
  )
})

// ---- the SHIPPED register, judged as shipped ------------------------------------------
test('the shipped register is internally well-formed and bounded', () => {
  const reg = shipped()
  assert.deepEqual(
    eolReviewWindow({ register: reg, path: PATH, maxWindowDays: MAX_REVIEW_WINDOW_DAYS }),
    [],
  )
  assert.ok(reg.deprecated.length > 0, 'a register with no rows proves nothing about this tree')
  assert.ok(reg.products.length > 0)
  // Every production acceptance carries a date, and every development one does not.
  for (const row of reg.deprecated) {
    if (row.scope === 'production') assert.match(String(row.removalTarget), /^\d+\.\d+\.\d+$/)
    else assert.equal(row.removalTarget, undefined)
  }
})

test('the shipped support rows quote a real vendor policy at a real URL', () => {
  const { problems } = judgeSupported({
    register: shipped(),
    path: PATH,
    catalogPins: new Map(),
    resolved: new Map(),
  })
  assert.deepEqual(problems, [])
})

test('the shipped support rows accept the catalog’s own pins, with no exception', () => {
  const catalog = readFileSync(join(ROOT, 'template/base/pnpm-workspace.yaml'), 'utf8')
  const pin = (name) => new RegExp(`^  ${name}: (\\S+)`, 'm').exec(catalog)?.[1]
  const pins = new Map([
    ['expo', pin('expo')],
    ['react-native', pin('react-native')],
  ])
  assert.ok(pins.get('expo') !== undefined && pins.get('react-native') !== undefined)
  const { problems, judged, carried } = judgeSupported({
    register: shipped(),
    path: PATH,
    catalogPins: pins,
    resolved: new Map(),
  })
  assert.deepEqual(problems, [], 'each shipped pin sits on a line its vendor supports')
  assert.equal(judged, 2)
  assert.deepEqual(carried, [], 'a fresh scaffold carries no unsupported product')
})

test('the shipped register is also right for a project still on Expo SDK 57', () => {
  // `update` plants this file, and `--refresh-seeded` delivers it, into trees whose SDK the
  // project has not moved yet. Their pins are carried, by name, until the exception's date.
  const { problems, carried } = judgeSupported({
    register: shipped(),
    path: PATH,
    catalogPins: new Map([['expo', '57.0.9'], ['react-native', '0.86.2']]),
    resolved: new Map(),
  })
  assert.deepEqual(problems, [])
  assert.deepEqual(carried.map((line) => line.split(' ')[0]), ['react-native@0.86.2'])
  // And the packages each line resolves are covered on that line, with no row left over.
  const census = (jest, expo, deprecated, production) =>
    judgeDeprecations({
      register: shipped(), path: PATH, scanned: 1, haveLock: true, dependents: new Map(), production: new Set(production),
      deprecated: new Map(deprecated.map((key) => [key, 'deprecated'])),
      resolved: new Map([['jest', new Set([jest])], ['expo', new Set([expo])]]),
    }).problems
  const both = ['eslint@9.39.5', 'glob@7.2.3', 'inflight@1.0.6']
  const on57 = [...both, 'abab@2.0.6', 'domexception@4.0.0', 'fontfaceobserver@2.3.0', 'whatwg-encoding@2.0.0']
  const on58 = [...both, 'glob@10.5.0', 'glob@13.0.7', 'whatwg-encoding@3.1.1']
  assert.deepEqual(census('29.7.0', '57.0.9', on57, ['fontfaceobserver@2.3.0']), [])
  assert.deepEqual(census('30.5.2', '58.1.5', on58, []), [])
  assert.equal(census('30.5.2', '58.1.5', on57, []).length > 0, true, 'the SDK 57 set is not accepted on SDK 58')
})

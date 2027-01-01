// The DEEP accessibility sweep (gate-a11y-deep module) — the automated,
// enforceable half of the module, keyed to the SAME canonical manifest
// (src/routes.ts) the route-manifest gate closes over. Routes are looked up by
// ID in DRIVERS below, and the two lists are closed over each other: a screen you
// register reds here, by name, until DRIVERS says how to put it in each of its
// data states. Per route × per reachable canonical data state it asserts
// what the base floor (eslint-plugin-react-native-a11y at error +
// primitives-a11y contracts) cannot see at the SCREEN level:
//
//   1. every interactive accessibility element (button/link/tab/switch/…)
//      exposes a non-empty ACCESSIBLE NAME — the string TalkBack/VoiceOver
//      actually announce (computed by RNTL exactly as the platform does:
//      aria-label/accessibilityLabel, else descendant text);
//   2. every TextInput carries an explicit label prop — placeholder text and
//      typed values are NOT labels (a placeholder disappears the moment the
//      user types; a value masks the field's purpose), so this check reads
//      the label props directly instead of the accessible-name fallback;
//   3. the manifest's state surface itself is VISIBLE to assistive tech
//      (toBeVisible fails on display:none, opacity:0 and
//      accessibility-hidden ancestors — deeper than the states sweep's
//      presence check);
//   4. the error state's retry affordance is reachable BY ROLE with its
//      catalog name — recovery must exist on the announced surface, not
//      just as a testID for the functional suite.
//
// ACTIONS HONESTY (mirrors states-sweep.test.tsx): the actions route's data
// source is a static in-process registry — loading and error are unreachable
// and this suite does not fake them; its swept surfaces are the default
// (ready) modal and the no-match empty state.
//
// ONE FILE, TWO SCAFFOLDS (2.1.0): the module goes into a default scaffold and
// into one made with `--with-demo`. Home's query is `system.me` in the first and
// `notes.list` in the second, and only the second has a matrix route, so both
// queries are stubbed, and nothing here imports a type only the example has.
//
// Machine checks end where judgement begins: docs/runbooks/screen-reader-checklist.md
// holds the on-device TalkBack/VoiceOver pass this sweep cannot replace
// (announcement ORDER, gesture navigation, real focus movement), and the CI
// device lane owns painted pixels and Fabric-flattening detachment.
// SOURCE: https://reactnative.dev/docs/accessibility (accessibilityLabel / role semantics)
// SOURCE: https://www.w3.org/TR/WCAG22/ (SC 4.1.2 name-role-value; SC 2.5.3 label-in-name)
import type { ActorView } from '@app/contracts'
import type { ActionOutcome } from '@app/errors'
import { appError } from '@app/errors'
import { fireEvent, renderRouter, screen } from 'expo-router/testing-library'
import { en } from '../src/i18n/catalog'
import { ROUTES } from '../src/routes'
import { installMockServer, mockApiClient, uninstallMockServer } from '../src/testing/mock-server'
import { installMockSupabase, mockSupabaseClient } from '../src/testing/mock-supabase'

// The screens reach the API through `useApi()` and Supabase through the provider.
// Both are stubbed at the SEAM rather than at fetch, matching the flow suites —
// the mock server is a procedure-level double now, not an HTTP one.
jest.mock('../src/lib/supabase/provider', () => ({
  SupabaseProvider: ({ children }: { readonly children: unknown }) => children,
  useSupabase: () => mockSupabaseClient(),
}))
jest.mock('../src/lib/trpc/use-api', () => ({ useApi: () => mockApiClient() }))

// NOTE: there is deliberately no `jest.mock('../src/host', …)` here. That module
// does not exist — the session lives in src/host/large-secure-store.ts, reached
// only through the Supabase provider, which the mock above already replaces. A
// jest.mock of a missing path is not inert: jest throws "Cannot find module" and
// the whole suite fails to run, which is how this file sat red.

type DataState = 'loading' | 'empty' | 'error' | 'ready'

/** What every populated surface shows, whichever query filled it. */
const FIXTURE = 'Deep sweep fixture'

const SIGNED_IN: ActorView = {
  activeOrg: null,
  displayName: 'Sam',
  email: null,
  id: '9b2b1c7e-2a44-4a3e-8f5d-6c1a2b3c4d5e',
  orgs: [],
}
const SEATED: ActorView = {
  ...SIGNED_IN,
  orgs: [
    {
      id: '00000000-0000-4000-8000-000000000002',
      name: FIXTURE,
      role: 'owner',
      slug: 'deep-sweep',
    },
  ],
}

// One row of the example's notes list. Its type exists only with the example, where
// installMockServer below checks this literal against it.
const NOTE = {
  createdAt: '2026-01-01T00:00:00.000Z',
  excerpt: 'alpha body',
  hasBody: true,
  id: '00000000-0000-4000-8000-000000000001',
  isArchived: false,
  title: FIXTURE,
  updatedAt: '2026-01-01T00:00:00.000Z',
}

// A query answers with the ENVELOPE (`ActionOutcome<T>`), so an error state is
// `{ ok: false }` on the data channel and never a thrown 500 — the same rule every
// screen is written against. A double that threw would exercise a path the real
// client cannot produce.
function query<T>(
  state: DataState,
  data: { readonly empty: T; readonly ready: T },
): () => Promise<ActionOutcome<T>> {
  if (state === 'loading') return () => new Promise<never>(() => undefined)
  if (state === 'error') {
    return () =>
      Promise.resolve({ ok: false, error: appError.unknown({ message: 'sweep-induced failure' }) })
  }
  return () => Promise.resolve({ ok: true, data: data[state] })
}

function installApi(state: DataState): void {
  // Through a variable, not a literal in the call: each scaffold's double declares only the
  // procedures its own screens make, and an unused one here is not a mistake.
  const procedures = {
    notesList: query(state, {
      empty: { items: [], nextCursor: null },
      ready: { items: [NOTE], nextCursor: null },
    }),
    systemHealth: () => ({ ok: true as const, version: '0.0.0' }),
    systemMe: query(state, { empty: SIGNED_IN, ready: SEATED }),
  }
  installMockServer(procedures)
}

interface Driver {
  /** Each state this route can really be in, with what puts it there. */
  readonly states: Partial<Record<DataState, () => void>>
  /** A step the user takes to reach a state once the screen is open. */
  readonly act?: Partial<Record<DataState, () => Promise<void>>>
  /** The testID of the populated surface; without one, the fixture row is looked for. */
  readonly ready?: string
}

const FROM_API: Driver = {
  states: {
    loading: () => {
      installApi('loading')
    },
    empty: () => {
      installApi('empty')
    },
    error: () => {
      installApi('error')
    },
    ready: () => {
      installApi('ready')
    },
  },
}

/** The identity provider's own read, with a healthy API behind the shell around it. */
function installFactors(behavior: Parameters<typeof installMockSupabase>[0]): void {
  installMockSupabase(behavior)
  installApi('empty')
}

// BY ID, never by position: the manifest's order is not part of its contract, and reading
// ROUTES[1] as "matrix" is how this file came to sweep the wrong screens from 2.0.0 on.
const DRIVERS: Readonly<Record<string, Driver>> = {
  home: FROM_API,
  matrix: FROM_API,
  actions: {
    states: {
      empty: () => {
        installApi('empty')
      },
      ready: () => {
        installApi('empty')
      },
    },
    act: {
      empty: async () => {
        const search = await screen.findByTestId('actions-search')
        await fireEvent.changeText(search, 'zzzz no such action')
      },
    },
    ready: 'actions-search',
  },
  security: {
    states: {
      loading: () => {
        installFactors({ holdListFactors: true })
      },
      empty: () => {
        installFactors({})
      },
      error: () => {
        installFactors({ listFactorsFailure: 'sweep-induced failure' })
      },
      ready: () => {
        installFactors({ factors: [{ id: 'factor-1', friendly_name: FIXTURE }] })
      },
    },
  },
}

/** Routes only the worked example has: a driver for one of these may go unused. */
const EXAMPLE_ROUTES: readonly string[] = ['matrix']

interface SweptRoute {
  readonly id: string
  readonly path: string
  readonly states: Readonly<Record<'loading' | 'empty' | 'error', string>>
}
const SWEPT: readonly SweptRoute[] = ROUTES

const CASES = SWEPT.flatMap((route) => {
  const driver = DRIVERS[route.id]
  if (driver === undefined) return []
  return (['loading', 'empty', 'error', 'ready'] as const).flatMap((state) => {
    const install = driver.states[state]
    if (install === undefined) return []
    return [{ act: driver.act?.[state], id: route.id, install, ready: driver.ready, route, state }]
  })
})

beforeEach(() => {
  installMockSupabase()
})

afterEach(() => {
  uninstallMockServer()
})

// The RN roles a user can OPERATE — each must announce a non-empty name.
// (Static/text roles — header, alert, text, cell — carry their content as the
// announcement; the interactive set is where a silent control strands a
// screen-reader user mid-task.)
// SOURCE: https://reactnative.dev/docs/accessibility#accessibilityrole
// cspell:ignore togglebutton imagebutton -- verbatim RN accessibilityRole values
const INTERACTIVE_ROLES = [
  'button',
  'togglebutton',
  'link',
  'imagebutton',
  'checkbox',
  'radio',
  'switch',
  'tab',
  'menuitem',
  'search',
  'combobox',
  'adjustable',
  'spinbutton',
] as const

// Sweep-wide tallies for the anti-vacuity verdict at the bottom: a sweep that
// audited zero interactive elements is a sweep asserting nothing.
let auditedInteractive = 0
let auditedInputs = 0

/** Human-readable pointer for a failing element (the test name carries route+state). */
function describeElement(el: { type: unknown; props: Record<string, unknown> }): string {
  const type = typeof el.type === 'string' ? el.type : 'composite'
  const testId = typeof el.props['testID'] === 'string' ? `#${el.props['testID']}` : ''
  return `${type}${testId}`
}

// Every interactive element must expose a non-empty accessible name. The
// verdict comes from RNTL's OWN accessible-name computation (the `name`
// option of *ByRole matches it), never a private reimplementation — the
// unnamed set is exactly (all with role) minus (those matching name /\S/).
function expectInteractiveElementsNamed(): void {
  const offenders: string[] = []
  for (const role of INTERACTIVE_ROLES) {
    const all = screen.queryAllByRole(role)
    if (all.length === 0) continue
    const named = new Set(screen.queryAllByRole(role, { name: /\S/ }))
    for (const el of all) {
      auditedInteractive += 1
      if (!named.has(el)) offenders.push(`${describeElement(el)} [role=${role}]`)
    }
  }
  expect(offenders).toEqual([])
}

// Every TextInput must be labelled EXPLICITLY (label props only — the
// accessible-name text-content fallback would let a typed value or a
// placeholder mask a missing label).
function expectInputsLabelled(): void {
  const offenders: string[] = []
  // Host TextInput elements, by host-component NAME: the test renderer's tree holds host
  // elements only, so a name is all there is to match.
  const inputs = screen.container.queryAll((node) => node.type === 'TextInput')
  for (const el of inputs) {
    auditedInputs += 1
    const props = el.props as Record<string, unknown>
    const label =
      props['aria-label'] ??
      props['accessibilityLabel'] ??
      props['aria-labelledby'] ??
      props['accessibilityLabelledBy']
    if (typeof label !== 'string' || label.trim() === '') {
      offenders.push(describeElement(el))
    }
  }
  expect(offenders).toEqual([])
}

describe('the sweep and the route manifest name the same screens', () => {
  it('every registered route has a driver above, so no screen ships unswept', () => {
    const undriven = SWEPT.filter((route) => DRIVERS[route.id] === undefined)
    expect(undriven.map((route) => route.id)).toEqual([])
  })

  it('every driver has its route: one you renamed or removed is named here', () => {
    const registered = new Set(SWEPT.map((route) => route.id))
    const missing = Object.keys(DRIVERS).filter((id) => !registered.has(id))
    expect(missing.filter((id) => !EXAMPLE_ROUTES.includes(id))).toEqual([])
  })
})

describe('deep a11y per route and canonical state', () => {
  it.each(CASES)('$id, $state: visible to assistive tech, every control named', async (swept) => {
    swept.install()
    await renderRouter('./app', { initialUrl: swept.route.path })
    await swept.act?.()
    if (swept.state !== 'ready') {
      expect(await screen.findByTestId(swept.route.states[swept.state])).toBeVisible()
    } else if (swept.ready === undefined) {
      expect(await screen.findByText(FIXTURE)).toBeVisible()
    } else {
      expect(await screen.findByTestId(swept.ready)).toBeVisible()
    }
    if (swept.state === 'error') {
      // Recovery on the ANNOUNCED surface: role=button + the catalog name — a retry
      // reachable only by testID is invisible to a screen-reader user.
      expect(screen.getByRole('button', { name: en['common.retry'] })).toBeVisible()
    }
    expectInteractiveElementsNamed()
    expectInputsLabelled()
  })
})

describe('sweep anti-vacuity', () => {
  it('the manifest is not empty (an empty sweep is a vacuous pass)', () => {
    expect(ROUTES.length).toBeGreaterThan(0)
  })

  it('the sweep audited real surfaces: interactive elements AND labelled inputs were seen', () => {
    // Declared last in the file — jest runs describe blocks in declaration
    // order, so the tallies above are final here. Zero audited interactive
    // elements would mean every screen rendered bare of controls (or the
    // role queries silently broke): either way the sweep proved nothing and
    // must say so.
    expect(auditedInteractive).toBeGreaterThan(0)
    expect(auditedInputs).toBeGreaterThan(0)
  })
})

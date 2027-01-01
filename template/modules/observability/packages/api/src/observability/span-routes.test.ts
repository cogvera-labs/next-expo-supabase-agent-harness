import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { appRouter } from '../index.js'

// Span-per-procedure contract (observability module). Doctrine: the tRPC API is
// mounted at a SINGLE Next route handler (apps/web/app/api/trpc/[trpc]/route.ts),
// so there is no HTTP route TABLE to walk — the low-cardinality unit is the tRPC
// PROCEDURE PATH (`notes.create`, `system.health`). Each path is a static, dotted
// identifier by construction: it never carries a resolved id, so a server span
// named from it aggregates cleanly instead of exploding one time series per row.
// This suite pins the two halves that are checkable BEFORE the OTel SDK is wired:
//   1. the span-name manifest derives from the REAL router, and every name in it is
//      in the committed action inventory (a procedure cannot dodge the naming
//      contract silently: `pnpm gen` adds its line in the PR that adds the procedure),
//   2. every derived span name is identifier-shaped (no uuid/number segments).
// The it.todo seams below activate when you apply the wiring patch in
// docs/modules/observability/otel-server.patch.md.

// The span-name manifest: every procedure path the router exposes, deduplicated
// and sorted. tRPC v11 flattens nested routers into a SINGLE `_def.procedures`
// record keyed by the full dotted path — the same walk skew.test.ts uses to prove
// no procedure escapes the version-skew guard, so the two contracts read the
// router the one identical way.
function spanNameManifest(): string[] {
  return [...new Set(Object.keys(appRouter._def.procedures))].sort()
}

// Generated from the router by `pnpm gen` and committed, so its diff is where a reviewer
// reads a new procedure's name. Until 2.1.0 the names were typed out here, for the worked
// example's procedures, and the suite was red on every project without them.
function committedInventory(): string[] {
  const file = new URL('../../../../tools/generated/action-inventory.json', import.meta.url)
  const rows = JSON.parse(readFileSync(file, 'utf8')) as readonly { readonly action: string }[]
  return rows.map((row) => row.action)
}

describe('span-per-procedure manifest (walks the real tRPC router)', () => {
  it('has one span name per procedure, each in the committed inventory', () => {
    const names = spanNameManifest()
    // Every scaffold serves this one, so an empty walk of the router cannot pass.
    expect(names).toContain('system.health')
    expect(names).toEqual(committedInventory())
  })

  it('keeps every span name low-cardinality (identifier segments, never resolved ids)', () => {
    for (const name of spanNameManifest()) {
      for (const segment of name.split('.').filter((s) => s !== '')) {
        const looksResolved = /^[0-9a-f-]{8,}$/i.test(segment) || /^\d+$/.test(segment)
        expect(
          !looksResolved,
          `span name "${name}" contains a resolved-looking segment "${segment}" — a tRPC span name must be the static procedure PATH, never a resolved id`,
        ).toBe(true)
      }
    }
  })

  // Activate after applying docs/modules/observability/otel-server.patch.md:
  it.todo(
    'emits exactly one server span per call, named from this manifest (wire @opentelemetry/sdk-trace-node + an InMemorySpanExporter, call each procedure through createCallerFactory(appRouter), assert one span whose name equals the manifest entry)',
  )
  it.todo(
    'propagates log correlation (trace_id/span_id appear on request-scoped @app/observability records emitted during a procedure call)',
  )
})

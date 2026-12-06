// tools/lib/public-read.mjs — THE DECLARED PUBLIC READ (2.0.13), read the same way by the two
// gates that judge it: tenancy (tools/check-tenancy.mjs) and schema-rls
// (tools/check-rls-manifest.mjs). Pure: no fs, no side effects.
//
// tools/tenancy.json publicReadTables is a list of {table, reason}. An entry licenses EXACTLY
// one policy shape on exactly that table: PERMISSIVE, FOR SELECT, USING the literal `true`,
// no WITH CHECK, TO anon and/or authenticated. Nothing else about the table moves. It keeps
// its NOT NULL frozen tenant key, ENABLE + FORCE, the audit trigger, and INSERT / UPDATE /
// DELETE policies judged by predicateForms; it stays in both runtime registries. A `true` in
// any other policy on it, a FOR ALL policy, or an anonymous write is red exactly as it is on
// any tenant table. The entry is a DECLARATION, not a predicate form: predicateForms judges
// what a tenant may reach, and this names the one table whose rows every caller may read.
//
// It is not tools/rls-exempt.json. An exemption drops a table out of every schema-rls check
// (ENABLE / FORCE, the per-operation policies, the predicate rules, both registries); a
// declared read leaves every one of them in force and lifts exactly one predicate.
// SOURCE: PostgreSQL row security — a permissive policy's USING (true) admits every row to the
// roles it names, and permissive policies OR together per command [corpus: postgres/rls-force]

export const PUBLIC_READ_KEY = 'publicReadTables'
/** The floor for a reason: long enough to say WHAT anyone can read, as mfaRailUnused's is. */
export const PUBLIC_READ_MIN_REASON = 40
/** The two client roles the declared read is served to: signed in or not, anyone. */
const PUBLIC_READ_ROLES = Object.freeze(['anon', 'authenticated'])
// `//` is the harness's comment key (data-flow.json): a tool that writes an entry may cite
// where it came from. Any other key would read as a widening the gate does not grant.
const ENTRY_KEYS = new Set(['table', 'reason', '//'])
const TABLE_NAME = /^[a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*)?$/i

/** The table name the policy fold keys it by (`public.` stripped, lower-cased). */
export const publicReadTableName = (table) =>
  table
    .trim()
    .replace(/^public\./i, '')
    .toLowerCase()

/** Whether a predicate body is the literal `true`, the shape schema-rls calls vacuous. */
export const literalTrue = (body) =>
  typeof body === 'string' && ['true', '(true)'].includes(body.replace(/\s+/g, '').toLowerCase())

/**
 * The declared entries of a parsed tools/tenancy.json, or why they are unusable. An ABSENT key
 * is no declared read: the contract is SEEDED, so an install made before 2.0.13 has none, and
 * silence read as nothing public is the strict reading. Anything present and malformed is a
 * problem, never a partial list.
 *
 * @param {unknown} cfg
 * @returns {{ entries: { table: string, reason: string }[], problem: string | null }}
 */
export function publicReadEntries(cfg) {
  const list = cfg !== null && typeof cfg === 'object' ? cfg[PUBLIC_READ_KEY] : undefined
  if (list === undefined) return { entries: [], problem: null }
  if (!Array.isArray(list)) {
    return {
      entries: [],
      problem: `"${PUBLIC_READ_KEY}" must be an array of {"table", "reason"} entries, got ${JSON.stringify(list)}`,
    }
  }
  const seen = new Set()
  for (const e of list) {
    const okShape =
      e !== null &&
      typeof e === 'object' &&
      !Array.isArray(e) &&
      Object.keys(e).every((k) => ENTRY_KEYS.has(k)) &&
      typeof e.table === 'string' &&
      TABLE_NAME.test(e.table.trim()) &&
      typeof e.reason === 'string' &&
      e.reason.trim().length >= PUBLIC_READ_MIN_REASON
    if (!okShape) {
      return {
        entries: [],
        problem: `every "${PUBLIC_READ_KEY}" entry must be {"table", "reason"} (an optional "//" note aside, and no other key), with a reason of at least ${PUBLIC_READ_MIN_REASON} characters saying in plain words what anyone on the internet can read there, got ${JSON.stringify(e)}`,
      }
    }
    const name = publicReadTableName(e.table)
    if (seen.has(name)) {
      return {
        entries: [],
        problem: `"${PUBLIC_READ_KEY}" names '${e.table}' twice: one table, one reviewed declaration`,
      }
    }
    seen.add(name)
  }
  return { entries: list, problem: null }
}

/**
 * Whether policy `p` ({ permissive, roles, using, check }) on `table`, for command `op`, is the
 * one licensed shape. `declared` is the set of publicReadTableName()s. Every other policy on a
 * declared table is judged as on any tenant table.
 *
 * @param {ReadonlySet<string>} declared
 * @param {string} table
 * @param {string} op
 * @param {{ permissive: string, roles: string[], using: string | null, check: string | null }} p
 */
export function isDeclaredPublicRead(declared, table, op, p) {
  return (
    declared.has(table) &&
    op === 'SELECT' &&
    p.permissive !== 'RESTRICTIVE' &&
    literalTrue(p.using) &&
    p.check === null &&
    p.roles.length > 0 &&
    p.roles.every((r) => PUBLIC_READ_ROLES.includes(r))
  )
}

/**
 * The client roles the declared read on `table` does NOT reach: an entry whose read is missing
 * for either role declares something the schema does not do, so the gate reds it as stale.
 *
 * @param {ReadonlySet<string>} declared
 * @param {string} table
 * @param {Iterable<{ op: string, permissive: string, roles: string[], using: string | null, check: string | null }>} policies
 * @returns {string[]}
 */
export function unservedPublicReadRoles(declared, table, policies) {
  const served = new Set()
  for (const p of policies) {
    if (isDeclaredPublicRead(declared, table, p.op, p)) for (const r of p.roles) served.add(r)
  }
  return PUBLIC_READ_ROLES.filter((r) => !served.has(r))
}

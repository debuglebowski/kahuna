import { pool } from "../db"

/**
 * Org members by email — how a connector turns a remote person (a Linear
 * assignee, a calendar attendee) into a Kahuna `user` field value. Case-insensitive;
 * deactivated members are left out, like every member picker and `assertMembers`.
 * An email with no member simply isn't in the map: the caller writes `null`, and
 * the next full sync fills it in once that person joins.
 */
export const membersByEmail = async (
  orgId: string,
  emails: ReadonlyArray<string | null | undefined>,
): Promise<ReadonlyMap<string, string>> => {
  const wanted = [
    ...new Set(emails.filter((e): e is string => Boolean(e)).map((e) => e.trim().toLowerCase())),
  ]
  if (wanted.length === 0) return new Map()
  const r = await pool.query<{ id: string; email: string }>(
    `SELECT u.id, lower(u.email) AS email
       FROM bauth_member m JOIN bauth_user u ON u.id = m.user_id
      WHERE m.organization_id = $1 AND lower(u.email) = ANY($2::text[])
        AND NOT EXISTS (SELECT 1 FROM member_deactivations d
                         WHERE d.org_id = m.organization_id AND d.user_id = m.user_id)`,
    [orgId, wanted],
  )
  return new Map(r.rows.map((row) => [row.email, row.id]))
}

/** One email's member id from a `membersByEmail` map, or null. */
export const memberFor = (
  members: ReadonlyMap<string, string>,
  email: string | null | undefined,
): string | null => (email ? (members.get(email.trim().toLowerCase()) ?? null) : null)

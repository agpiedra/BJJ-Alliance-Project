import { prisma } from "@/lib/prisma";

/**
 * The email identity policy (F2, docs/STAFF_REMOVAL_FOLLOWUPS.md), shared by every account path:
 *  - an address is STORED canonical: trimmed and lower-cased (`normalizeEmail`);
 *  - an address FINDS an account case-insensitively and literally — `lower() = lower()`, never Prisma's
 *    `mode: "insensitive"`, which compiles to an unescaped ILIKE where `_` and `%` match other addresses;
 *  - rows written before the policy keep their casing and are found the same way; nothing rewrites them;
 *  - two accounts that differ only by case are never merged and never picked between — not even by an exact-case
 *    match, on any path, sign-in and password reset included: `ambiguous`. Callers that must not reveal whether an
 *    account exists (sign-in, reset) answer it exactly like `none`.
 *
 * This normalizes what the app writes; it does not make addresses unique. Rows written before the policy, or by any
 * other writer, can still differ only by case until the lower(email) unique index in docs/F2-EMAIL-UNIQUE-INDEX-PROPOSAL.md
 * exists.
 *
 * zod's email rule accepts ASCII only, so JavaScript's toLowerCase() and Postgres's lower() agree on every address
 * these paths accept.
 */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export type AccountMatch = { kind: "none" } | { kind: "one"; id: string } | { kind: "ambiguous" };

export async function findAccountByEmail(email: string): Promise<AccountMatch> {
  // ponytail: no index on lower(email) — a scan of User per lookup; the proposed expression index fixes it.
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM "User" WHERE lower(email) = lower(${email.trim()}) LIMIT 2`;
  if (rows.length === 0) return { kind: "none" };
  return rows.length === 1 ? { kind: "one", id: rows[0].id } : { kind: "ambiguous" };
}

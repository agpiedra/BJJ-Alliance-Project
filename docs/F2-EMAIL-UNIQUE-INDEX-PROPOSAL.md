# F2 follow-up: collision preflight and a `lower(email)` unique index — PROPOSAL

Status: **proposal only.** Nothing here has been run against staging or production. No migration file exists in
`prisma/migrations`. Nothing is approved. Hosted discovery, rewriting users, merging duplicates and applying any hosted
migration each need the owner's explicit approval (decisions D-F2-1..4 in `docs/STAFF_REMOVAL_FOLLOWUPS.md`).

## 1. Why the F2 code change is not enough

The F2 branch stores new addresses lower-cased and looks accounts up with `lower(email) = lower($1)`
(`src/lib/auth/account-by-email.ts`). That normalizes what **the app's own paths** write. It does **not** make
addresses unique without regard to case:

- The only database rule is `User.email @unique`, which is case-sensitive. `Foo@x.com` and `foo@x.com` are both legal
  rows.
- **Existing rows** written before the policy keep their casing. A mixed-case row plus a later lower-case row is not a
  violation. App paths look first and refuse, but that is a check in application code, not a constraint.
- **Other writers** do not go through the helper:
  - an app version from before F2 still serving during a rollout;
  - `prisma/seed.ts` (fixed lower-case literals today);
  - `scripts/verify-production-build.ts` (a generated lower-case address);
  - the first-super-admin bootstrap SQL in `docs/DEPLOYMENT_RUNBOOK.md` (an address typed by hand);
  - manual SQL or Prisma Studio;
  - any future code path that forgets the helper.
- The app's look-then-write is not atomic. Two app requests stay safe only because both store the same lower-case
  value and collide on `@unique`. The look-then-write gives no protection against any writer above.

Only a database constraint closes these gaps: a unique expression index on `lower(email)`.

## 2. Preflight (read-only), per environment, run by the owner

Run against one environment at a time, with the owner's approval for that environment. Both queries only read.

**Not the same check as the existing collision-count script.** `staging-1c5769c-email-case-collisions.ps1` (owner-side tooling,
kept outside this repository)
(owner-approved for staging 2026-11-23, and reused as the duplicate gate of the F2 staging deploy package, where it is also
labelled "P1") prints only two numbers: case-insensitive duplicate groups and the accounts in them. It does **not** report
mixed-case, untrimmed or non-ASCII rows, and it does **not** check whether `User_email_lower_key` exists. It is enough to
gate the F2 code deploy (0 groups); it is not this proposal's P1, which has no pinned script yet and is unapproved.

**P1: counts only, no addresses in the output.**

```sql
SELECT
  (SELECT count(*) FROM "User") AS users,
  (SELECT count(*) FROM (SELECT 1 FROM "User" GROUP BY lower(email) HAVING count(*) > 1) g) AS duplicate_groups,
  (SELECT coalesce(sum(n), 0) FROM (SELECT count(*) AS n FROM "User" GROUP BY lower(email) HAVING count(*) > 1) g) AS rows_in_duplicate_groups,
  (SELECT count(*) FROM "User" WHERE email <> lower(email)) AS mixed_case_rows,
  (SELECT count(*) FROM "User" WHERE email <> btrim(email)) AS untrimmed_rows,
  (SELECT count(*) FROM "User" WHERE email ~ '[^[:ascii:]]') AS non_ascii_rows,
  (SELECT count(*) FROM pg_indexes WHERE tablename = 'User' AND indexname = 'User_email_lower_key') AS index_present;
```

How to read it:

| Column | Gate |
|---|---|
| `duplicate_groups` | Must be **0** before the migration. Otherwise go to P2 and D-F2-2. |
| `mixed_case_rows` | Information only. These rows work under F2 and do not block the index. |
| `untrimmed_rows` | Should be 0. Such a row cannot be found by the app (input is trimmed, the row is not). Report it before going on. |
| `non_ascii_rows` | Should be 0. If not, check that Postgres `lower()` under the database's `LC_CTYPE` gives the same result as the app's `toLowerCase()` for those rows. |
| `index_present` | 0 before the migration, 1 after. |

**P2: only if `duplicate_groups > 0`.** One row per account in a group, to support the manual resolution (D-F2-2).
The output contains addresses. Keep it out of tickets, chats and logs.

```sql
SELECT lower(u.email) AS address_key, u.id, u.email, u."createdAt", u.active, u."isSuperAdmin",
  (SELECT count(*) FROM "OrganizationMembership" m WHERE m."userId" = u.id) AS memberships,
  (SELECT count(*) FROM "Student" s WHERE s."userId" = u.id) AS linked_students
FROM "User" u
WHERE lower(u.email) IN (SELECT lower(email) FROM "User" GROUP BY 1 HAVING count(*) > 1)
ORDER BY 1, u."createdAt", u.id;
```

Resolution is by hand, one group at a time, decided by the owner. Never by script, never "keep the oldest". This
follows the same pattern as `docs/MULTI_ACADEMY_AND_KIDS_BELTS.md`: re-run P1 until `duplicate_groups = 0`, then
migrate.

## 3. The migration (proposed; not created)

`prisma/migrations/<timestamp>_user_email_lower_unique/migration.sql`:

```sql
-- F2: one account per address, whatever its case. Fails if any case-only duplicate exists (run the preflight first).
-- Plain CREATE UNIQUE INDEX: blocks writes to "User" while it builds (sign-up, acceptance, password changes, the
-- sign-in bookkeeping in sign-in-jwt-callback.ts); expected to be brief on a table this size. Reads are not blocked.
CREATE UNIQUE INDEX "User_email_lower_key" ON "User" (lower("email"));
```

- **Ship it alone,** in its own deploy, after the F2 code is live and P1 shows `duplicate_groups = 0`. A failed migration
  blocks **every** later migration (verified below), so it must not ride along with unrelated schema work.
- **`CONCURRENTLY`** should be possible: Prisma's docs say Migrate does not wrap PostgreSQL migrations in a transaction (not tried here). A failed concurrent
  build, however, leaves an `INVALID` index that must be dropped by hand before a retry. Not recommended unless P1
  shows a large `users` count.
- **Prisma schema:** Prisma 7's schema language cannot declare an expression index. It stays in SQL only, like this
  repository's existing partial unique indexes (for example `DuesActivation_one_live_per_organization`).
- **Afterwards:** remove the `ponytail:` scan note in `account-by-email.ts`. The lookup becomes an index scan (verified
  below).

Rollback: `DROP INDEX "User_email_lower_key";`, then a follow-up migration that records the drop.

## 4. Verified locally (disposable scratch database on the local test container; deleted afterwards)

Postgres 16.15, `en_US.utf8`. The repository's 2026-12-11 migration history plus the proposed migration, in a copied
migrations folder. Nothing was added to `prisma/migrations`.

| Check | Result |
|---|---|
| `prisma migrate diff --from-migrations … --to-schema prisma/schema.prisma` (the `pnpm db:check-drift` comparison (a)), without and with the new migration | Empty both times. The raw index does not show as drift, and no `DROP INDEX` is generated. |
| P1 with one planted case-only pair and one mixed-case row | `duplicate_groups 1`, `rows_in_duplicate_groups 2`, `mixed_case_rows 2`, the other counts 0. |
| P2 on the same data | Lists exactly the two accounts of the group. |
| `migrate deploy` with the duplicate present | Fails with **P3018**, SQLSTATE 23505, and the index is not created. The error `DETAIL` **prints the duplicated address**: hosted deploy logs would contain it. |
| A second `migrate deploy` before recovery | **P3009**. Every later migration is blocked. |
| Recovery: remove the duplicate (simulated), then `prisma migrate resolve --rolled-back <name>`, then `migrate deploy` | Applied. |
| Inserting `MIXED@example.TEST` beside `Mixed@Example.test` | Refused, 23505, on `User_email_lower_key`. |
| The same refusal through the app's Prisma client | `PrismaClientKnownRequestError` **P2002**, `constraint.index = "User_email_lower_key"`. |
| `EXPLAIN` of the helper's query | `Index Scan using "User_email_lower_key"`. |

## 5. Not covered (open)

- No creation path catches P2002 today. That is already true for `User_email_key`: a lost race returns a server error,
  not a form message. The new index does not change this. Mapping it to `emailTaken` would be a separate change.
- How long the write block lasts on a hosted table: not measured. P1's `users` count is the input for that estimate.
- `Invitation.email` and `Student.email` are not covered. Both are contact data, not account identity, under the F2
  policy.

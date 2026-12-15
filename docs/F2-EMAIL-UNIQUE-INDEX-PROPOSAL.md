# F2 follow-up: collision preflight and a `lower(email)` unique index — PROPOSAL

Status: **proposal; the migration is not approved.** The P1 preflight (§2) exists as an owner-side pinned script, rev 3,
which was validated offline and accepted by the owner on 2026-12-14. That acceptance covers the offline validation only.
Nothing here has been run against staging or production, and no migration file exists in `prisma/migrations`. Each of
these still needs its own explicit owner approval: any hosted P1 run, P2, any data correction (rewriting or merging
users), and creating or applying the migration (decisions D-F2-1..4 in `docs/STAFF_REMOVAL_FOLLOWUPS.md`).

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

Run against one environment at a time, with the owner's approval for that environment. Every query here only reads.

**Not the same check as the existing collision-count script.** `staging-1c5769c-email-case-collisions.ps1` (owner-side tooling,
kept outside this repository)
(owner-approved for staging 2026-11-23, and reused as the duplicate gate of the F2 staging deploy package, where it is also
labelled "P1") prints only two numbers: case-insensitive duplicate groups and the accounts in them. It does **not** report
mixed-case, untrimmed or non-ASCII rows, and it does **not** check whether `User_email_lower_key` exists. It is enough to
gate the F2 code deploy (0 groups); it is not this proposal's P1, which has its own pinned
script (offline validated 2026-12-14; no hosted run approved).

**P1: no addresses in the output.** Corrected 2026-12-14 (owner-approved). An earlier draft of this query
counted the index through `pg_indexes` (no schema, no validity), detected untrimmed rows with `btrim()` (spaces only) and
ignored the locale. The queries below are run by a pinned owner-side script, kept outside this repository, with no
hosted approval. Its pins are for staging only; another environment needs its own reviewed and pinned script. Its
safeguards:

- **Two kinds of check.** *Field-format validation* checks that every value read from the database has the expected
  form (for example a database name of safe characters, a numeric version, an md5 fingerprint component). It runs in
  two stages, each before what it covers is printed: first all metadata fields (identity, migrations, fingerprints,
  index flags, locale), then, after the metadata checks below have passed, the user aggregate counts (each a plain
  number, and consistent with each other). A malformed value stops the run without being echoed.
  *Identity-pin comparison* then compares the validated values with the pinned staging values: database name,
  project marker, read-only transaction, server version, UTF8 encoding, applied migrations (count, none unfinished,
  latest name) and the schema fingerprint.
- **What it prints.** Only values that passed format validation: identity metadata (database name, server version,
  read-only flag, whether the marker matches, encoding), migration metadata (applied, unfinished, latest name), the
  aggregate schema fingerprints with and without the target index, the target index flags, and the locale information
  (provider, ctype, locale, email collation). Identity, migration, fingerprint and index lines are printed before the
  pin comparison, so a mismatch is visible. The **user aggregate counts** are printed only after every identity,
  fingerprint, index, locale and count-consistency check has passed. Never an address, id or name, never server error
  text. It loads no `.env` file and writes no file.
- **Fingerprint and index agree.** Each of the eight fingerprint components is format-checked, not only the aggregate.
  The second fingerprint (FPX) is the same query with only the target index `User_email_lower_key` excluded, so FP and
  FPX may differ only in the aggregate and index components. With the target index absent they must agree completely;
  an existing, invalid or unexpected target index stops the run.
- **Locale.** Locale provider, locale and the email column's collation must be on the reviewed list below.
- **One verdict, by precedence:** STOP (connection, output format, identity, migrations, fingerprint, target index,
  locale, inconsistent counts) before `BLOCKED` (duplicate groups) before `REVIEW` (untrimmed or non-ASCII rows) before
  `CLEAR-FOR-INDEX`. Only `CLEAR-FOR-INDEX` permits the migration.
- **Before only.** Its after-migration mode stays disabled for hosted use until the real migration exists and is pinned.

```sql
SELECT
  (SELECT count(*) FROM "User") AS users,
  (SELECT count(*) FROM (SELECT 1 FROM "User" GROUP BY lower(email) HAVING count(*) > 1) g) AS duplicate_groups,
  (SELECT coalesce(sum(n), 0) FROM (SELECT count(*) AS n FROM "User" GROUP BY lower(email) HAVING count(*) > 1) g) AS rows_in_duplicate_groups,
  (SELECT count(*) FROM "User" WHERE email <> lower(email)) AS mixed_case_rows,
  -- every character JavaScript trim() removes, not only U+0020 (btrim)
  (SELECT count(*) FROM "User" WHERE email ~ E'^[\\u0009-\\u000D\\u0020\\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000\\uFEFF]|[\\u0009-\\u000D\\u0020\\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000\\uFEFF]$') AS untrimmed_rows,
  (SELECT count(*) FROM "User" WHERE email ~ E'[^\\u0001-\\u007F]') AS non_ascii_rows;

-- The target index, from the catalog (schema-qualified; a failed CREATE INDEX CONCURRENTLY leaves an INVALID index)
SELECT count(*) AS index_present,
       count(*) FILTER (WHERE i.indrelid = to_regclass('public."User"') AND i.indisunique AND NOT i.indisexclusion
                          AND i.indisvalid AND i.indisready AND i.indislive AND i.indpred IS NULL
                          AND i.indnatts = 1 AND i.indnkeyatts = 1 AND i.indkey[0] = 0 AND am.amname = 'btree'
                          AND pg_get_expr(i.indexprs, i.indrelid) = 'lower(email)' AND coalesce(oc.opcdefault, false)
                          AND i.indcollation[0] = (SELECT oid FROM pg_collation WHERE collname = 'default' AND collnamespace = 'pg_catalog'::regnamespace)) AS index_valid
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
JOIN pg_index i ON i.indexrelid = c.oid
JOIN pg_am am ON am.oid = c.relam
LEFT JOIN pg_opclass oc ON oc.oid = i.indclass[0]
WHERE c.relname = 'User_email_lower_key';

-- The case-mapping locale lower() uses (not user data)
SELECT pg_encoding_to_char(d.encoding) AS encoding, d.datlocprovider AS provider, d.datctype AS ctype, d.datlocale AS locale,
       (SELECT co.collname FROM pg_attribute a JOIN pg_collation co ON co.oid = a.attcollation
         WHERE a.attrelid = to_regclass('public."User"') AND a.attname = 'email') AS email_collation
FROM pg_database d WHERE d.datname = current_database();
```

How to read it:

| Column | Gate |
|---|---|
| `duplicate_groups` | Must be **0**, but 0 alone does not permit the migration (see the gate below). Above 0 the verdict is `BLOCKED`: resolution goes through D-F2-2, and P2 needs its own approval. Checked before the two review counts. |
| `mixed_case_rows` | Information only. These rows work under F2 and do not block the index. |
| `untrimmed_rows` | Must be **0**. Above 0, when no higher-priority STOP or `BLOCKED` condition exists, the verdict is `REVIEW` and the migration is blocked. Such a row cannot be found by the app (input is trimmed, the row is not). |
| `non_ascii_rows` | Must be **0**. Above 0, when no higher-priority STOP or `BLOCKED` condition exists, the verdict is `REVIEW` and the migration is blocked: Postgres `lower()` and JavaScript `toLowerCase()` may disagree on those rows. |
| `index_present` / `index_valid` | Before the migration both 0. After it both 1. `index_present = 1` with `index_valid = 0` is an invalid or wrong index, dropped by hand only under its own approval. |
| locale | `lower()` follows the email column's collation (normally the database default). Encoding must be UTF8. Only reviewed locales continue (libc `C`, `POSIX`, `C.UTF-8`, `en_XX.UTF-8`; builtin `C`, `C.UTF-8`; ICU `und`, `root`, `en*`) with the column on the `default` collation. Under ICU `tr-TR`, for example, `lower('I')` is `ı`, so anything else is stopped for review. |

**Migration gate.** The migration may be applied only when P1 returns `CLEAR-FOR-INDEX` inside the separately approved
migration session. That verdict requires all of: identity, migrations and fingerprint match their pins; the target
index is absent; the locale is on the reviewed list; `duplicate_groups = 0`; `untrimmed_rows = 0`; and
`non_ascii_rows = 0`. A manual review cannot override `REVIEW`. Clearing it needs either a separately authorized
remediation of those rows, or a separately reviewed and approved revision of this policy and of the pinned script, with
a new hash. A P1 run outside that session is information only and never replaces it.

**P2: only if `duplicate_groups > 0`, and only with its own owner approval.** One row per account in a group, to
support the manual resolution (D-F2-2).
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
follows the same pattern as `docs/MULTI_ACADEMY_AND_KIDS_BELTS.md`: after the corrections, the migration still waits for
the migration gate above (`CLEAR-FOR-INDEX` in the approved migration session).

## 3. The migration (proposed; not created)

`prisma/migrations/<timestamp>_user_email_lower_unique/migration.sql`:

```sql
-- F2: one account per address, whatever its case. Fails if any case-only duplicate exists. Apply only after P1 returns
-- CLEAR-FOR-INDEX in the same approved migration session.
-- Plain CREATE UNIQUE INDEX: blocks writes to "User" while it builds (sign-up, acceptance, password changes, the
-- sign-in bookkeeping in sign-in-jwt-callback.ts); expected to be brief on a table this size. Reads are not blocked.
CREATE UNIQUE INDEX "User_email_lower_key" ON "User" (lower("email"));
```

- **Ship it alone,** in its own deploy, after the F2 code is live and only when P1 returns `CLEAR-FOR-INDEX` inside the
  approved migration session (§2, migration gate). A failed migration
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

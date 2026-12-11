# Staff removal: follow-ups tracked separately (2026-11-23)

Found while reviewing "Remove from academy" (branch `feat/staff-remove-from-academy`, worktree `bjj-staff-removal`,
uncommitted). Neither item is part of that change. Each needs its own approval.

## F1. Academy picker after losing the current academy

**Current behaviour, recorded by `tests/integration/staff-remove-session.test.ts`:**
- A person in two academies, whose session currently points at academy A, is removed (or deactivated) there.
- On their next request their session is still valid and still selects A. The page gate re-checks membership, gets
  `NO_MEMBERSHIP` and redirects to `/{locale}/no-organization-access`.
- That page says the account "isn't linked to any organization" and offers only Sign out, although they still belong
  to academy B.
- Signing back in resolves to B (A's remembered choice is cleared by removal; B is their only active membership), and
  B works. Their B membership and assignments are unchanged.

This is not new: Deactivate leads to the same page today (`src/lib/tenant/context.ts` `getTenantContext` →
`resolveContext` for the session's selected academy; `src/lib/tenant/redirect-path.ts`).

**Improvement to design:** when the selected academy no longer grants access but the user has other active memberships,
re-resolve the way sign-in does: one membership → that academy; several → `/select-organization`. Questions to settle:
- Where to do it: in `getTenantContext`, or in the redirect target.
- How the session's selector gets updated.
- That a removed academy can never be re-selected.
- The copy on `/no-organization-access` for people who really have no membership.

**Fix (branch `fix/f1-academy-picker`, not merged, not deployed):**
- Where: `getTenantContext`. When the selected organization returns `NO_MEMBERSHIP` and `User.active` is true, it re-runs
  `resolveActiveOrganizationForSignIn`: one remaining membership → that one (through `resolveContext` again); several →
  `NEEDS_ORGANIZATION_SELECTION`; none → `NO_MEMBERSHIP` as before. A deactivated user keeps `NO_MEMBERSHIP`.
- Selector: a page render cannot rewrite the token, so it still names A until the person picks one, signs in again, or
  passes `/api/access/refresh`. That route now also rewrites the selector when it differs from the resolved organization.
- Re-selection: the resolution, the picker page and its action only offer active memberships in ACTIVE organizations.
- Out of scope, unchanged: a selected organization that is not ACTIVE (`ORG_NOT_ACTIVE` → `/organization-unavailable`),
  and the copy on `/no-organization-access`.

**Browser validation, 2026-11-30 (local dev server + disposable DB; email blocked by the recipient policy):**
- Users: 3 academies registered through /register-academy, approved by the super-admin, Owners via invitation links
  (CLI `approve-organization.ts` manual link, as the panel withdraws links when email is blocked); 5 coaches invited
  on /admin/staff and accepted (new account or "Join"). Removal = Owner's Deactivate then Remove from academy.
- One remaining (A,B; session A): next page → B's dashboard; A's student URL → 404; selector still A after
  navigation, rewritten to B by /api/access/refresh.
- Stale mutation: "Regenerate code" on A's student page, rendered before removal and submitted after it → "Could not
  regenerate"; code hash and `updatedAt` unchanged; one `organization.accessRefused` audit row in A; nothing in B.
- Several remaining (A,B,C; session A): → /select-organization listing B and C only; picking C → C.
- None remaining (A only): → /no-organization-access.
- Deactivated user (`User.active=false`, set in the DB: no product UI does this): the session is rejected outright →
  /login; the tenant gate is never reached (the F1 guard is covered by the integration test).
- Suspended selected organization (B,C; session C; C suspended in /platform): → /organization-unavailable, not B.

## F2. Email addresses are not normalized consistently (pre-existing)

| Path | What it does with the address |
|---|---|
| Public signup (`o/[orgSlug]/signup/actions.ts`) | `z.string().email()`, no trim or lowercase; account looked up and created with the typed casing |
| Academy registration (`register-academy/actions.ts`) | same for `contactEmail`; approval (`approve-organization.ts`) finds or creates the Owner account by that exact address |
| Login (`login/actions.ts`, `verify-credentials.ts`) | exact lookup, so the typed casing must match the stored one |
| Staff invite (`staff-actions.ts` + `inviteStaffMember`) | trims and lowercases, then finds an existing account case-insensitively (`findFirst`) and stores THAT account's casing |
| Invitation acceptance (`accept-invitation/actions.ts`) | exact lookup by the invitation's address; creates a new account if none matches exactly |
| Database | `User_email_key` is a plain unique index, so it is case-sensitive |

**Consequences:**
- Two accounts that differ only in letter case can exist for one mailbox.
- If both exist, the invite's `findFirst` picks one of them arbitrarily.
- A person can be locked out at login by typing a different case.
- For removal specifically, revocation was exact-address, so a surviving case-variant invitation would have created a
  second account with access. **Fixed in the removal branch:** removal now revokes case-insensitively, with a test.

**Not fixed:** normalization itself. That needs a design covering existing mixed-case rows, a case-folded unique index
or `citext`, login lookup, and merging any existing duplicates. It touches every account path.

### F2 policy (branch `fix/f2-email-normalization`, code only — not merged, not deployed)

One helper, `src/lib/auth/account-by-email.ts`, used by every path in the table above:

1. **Stored canonical.** Signup, academy registration, manual organization creation, approval's placeholder Owner and
   invitation acceptance store `trim().toLowerCase()`. zod's email rule is ASCII-only, so JavaScript and Postgres
   lower-casing agree.
2. **Found case-insensitively and literally** (`lower(email) = lower($1)`, never Prisma's `mode: "insensitive"`, an
   unescaped ILIKE). Existing mixed-case rows keep working and are NOT rewritten.
3. **Case-only duplicates are never merged and never picked, on any path.** Not by an exact-case match either.
   - Approval, manual creation, invitation acceptance and the platform-admin grant refuse with `ambiguousAccount`
     before writing anything. In the pending-approvals list this shows as a localized sentence, not the code.
   - Signup answers `emailTaken`. Staff invite already refused (#172).
   - Sign-in and password reset answer a duplicate exactly like an unknown address: the same `invalidCredentials` /
     `{ ok: true }`, the same dummy bcrypt compare, no token, no email. So ambiguity does not disclose that the accounts
     exist. Both holders stay locked out until the owner resolves the duplicate (D-F2-2).

4. **Acceptance retires every other open link to the same mailbox** in the organization (`lower() = lower()`, like
   removal), not only the exact address. Reproduced first (`staff-promotion.test.ts`, "case-variant sibling link"):
   the accepted link left a case-variant link live. After the Owner set the person to Student only, that link
   promoted them again (to DIRECTOR, with an assignment and a second `staff.promote` audit row).

**What this does NOT do: it does not enforce uniqueness.** Normalized writes keep the app's own new rows lower-case. The
database rule is still the case-sensitive `User_email_key`, so existing mixed-case rows, and every writer that bypasses
the helper, can still create a case-only duplicate. Those writers include an older app version during a rollout, the
seed, the build-verification script, the runbook's bootstrap SQL and manual SQL. The app's look-then-write is not
atomic either. Only a unique index on `lower(email)` closes these gaps: see `docs/F2-EMAIL-UNIQUE-INDEX-PROPOSAL.md`
(preflight, migration, recovery, all verified on a local scratch database only).

Tests:
- `tests/integration/email-identity-policy.test.ts`: 15 cases; 13 failed on main `6e79892` before the change.
- `login-throttle.test.ts` 12b: uniform action and endpoint refusal for duplicates.
- `invitation-lifecycle.test.ts`: the duplicate cases snapshot accounts, passwords, memberships and invitations before
  and after.
- `tests/unit/pending-row-actions.test.tsx`: the localized approval error.

Left as they were:
- Staff invite keeps its own equivalent query.
- `Student.email` (contact data) keeps the casing staff type; only signup's unclaimed-student check compares
  case-insensitively.
- Approval's own resend and settlement still match the Owner link by EXACT contact address (`sameRecipient`).
- Operator scripts `scripts/approve-organization.ts` and `scripts/promotion-accounting.ts` keep an exact approver or
  user lookup. Note that `approve-organization.ts` calls the shared `approveOrganization()`, so it inherits the
  duplicate refusal: an `AmbiguousAccountError` exits the script with an error, before anything is written.

**Owner decisions (not taken):**
- **D-F2-1, existing data.** Run preflight P1 (counts only) per environment, with approval, before deciding:
  `docs/F2-EMAIL-UNIQUE-INDEX-PROPOSAL.md` §2. Staging reported 0 case collisions on 2026-11-23.
- **D-F2-2, duplicates found.** Resolve each group by hand: which account is the person's, and what happens to the
  other's memberships and history. Never by script. Until then, both holders cannot sign in or reset.
- **D-F2-3, rewrite mixed-case rows to lower case?** Not needed for correctness or for the `lower(email)` index. It
  only matters if a plain unique index or `citext` is chosen instead.
- **D-F2-4, database enforcement.** The `lower(email)` unique index as proposed (own deploy, after F2 code is live and
  P1 shows 0 groups). It fails, and blocks every later migration, while any duplicate exists.
- ~~D-F2-5, the sign-in/reset exception~~: decided by the owner 2026-12-11. No exception; duplicates are refused like
  an unknown address (above).

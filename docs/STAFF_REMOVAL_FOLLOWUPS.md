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

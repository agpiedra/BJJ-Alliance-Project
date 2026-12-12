"use server";

import { AuthError } from "next-auth";
import { redirect } from "next/navigation";
import { z } from "zod";
import { signIn } from "@/auth";
import { prisma } from "@/lib/prisma";
import { digestLookupSecret, hashSecret } from "@/lib/crypto";
import { requireEnv } from "@/lib/env";
import { lockOrganizationStaff, syncStaffAssignments, STAFF_ROLES, type StaffMembershipRole } from "@/lib/staff/staff-service";
import { findAccountByEmail, normalizeEmail } from "@/lib/auth/account-by-email";
import type { ActionState } from "@/lib/action-state";

const tokenSchema = z.object({ token: z.string().min(1) });
const passwordSchema = z.string().min(8);

/** Thrown inside the transaction when the invitation is no longer consumable under the lock (used, revoked or expired by
 * then) — rolls everything back. */
class InvitationAlreadyConsumed extends Error {}

/**
 * Accepting an invitation. Same token-consumption idiom as
 * reset-password/actions.ts (hash the submitted token, look up by hash, reject
 * if missing/used/revoked/expired).
 *
 * WHO sets a password is the whole point of the three cases below — this
 * action used to overwrite the password of whichever account owned the invited
 * address, unconditionally, which was right only for the first one:
 *
 * 1. **No account yet** (a staff invitation to a new person): create it with
 *    the password they choose, active, with the invited role.
 * 2. **An unaccepted placeholder** (`active: false` — `approveOrganization`
 *    creates the new Owner's account before they have a password): they set a
 *    real one and the account is activated.
 * 3. **An existing, active account** (someone already in another organization,
 *    or the platform admin invited to their own): the password is NEVER
 *    touched and none is asked for. They gain the membership; that is all.
 *    Nor is a session minted — holding a link proves control of the email
 *    address, not of the account, and the only thing it may grant is the
 *    membership the Owner offered. They sign in with the password they have.
 *
 * The membership (and, for a director/instructor, the academy assignments) is
 * created here, at acceptance — a pending invitation grants nothing. An
 * existing membership is left exactly as it is — an old link can neither
 * change a role nor reactivate someone an Owner has since deactivated — with ONE
 * exception: an ACTIVE student membership plus a staff invitation is PROMOTED in
 * place (same row, login, password and student record; audited before/after), because
 * in a jiu-jitsu academy every instructor is a student.
 */
export async function acceptInvitation(locale: string, _prevState: ActionState, formData: FormData): Promise<ActionState> {
  const parsed = tokenSchema.safeParse({ token: formData.get("token") });
  if (!parsed.success) {
    return { error: "invalidToken", fieldErrors: parsed.error.flatten().fieldErrors };
  }

  const tokenHash = digestLookupSecret(parsed.data.token, requireEnv("CODE_PEPPER"));
  const invitation = await prisma.invitation.findUnique({ where: { tokenHash } });
  if (!invitation || invitation.usedAt || invitation.revokedAt || invitation.expiresAt < new Date()) {
    return { error: "invalidToken" };
  }

  // The account at the invited address in any case (lib/auth/account-by-email.ts). Case-only duplicates are refused
  // before anything is written: joining either one would be a guess.
  const match = await findAccountByEmail(invitation.email);
  if (match.kind === "ambiguous") return { error: "ambiguousAccount" };
  const [existingUser, organization] = await Promise.all([
    match.kind === "one" ? prisma.user.findUnique({ where: { id: match.id } }) : null,
    prisma.organization.findUniqueOrThrow({ where: { id: invitation.organizationId }, select: { defaultLocale: true } }),
  ]);

  // Only a brand-new account, or an unaccepted placeholder, is asked for a password.
  const needsPassword = !existingUser || !existingUser.active;
  let passwordHash: string | null = null;
  let chosenPassword: string | null = null;
  if (needsPassword) {
    const password = passwordSchema.safeParse(formData.get("password"));
    if (!password.success) {
      return { error: "invalidPassword", fieldErrors: { password: password.error.flatten().formErrors } };
    }
    chosenPassword = password.data;
    passwordHash = await hashSecret(password.data);
  }

  // A director/instructor invitation carries its academies; re-validate them now (never
  // trust the row as still-valid: an academy may have been removed since it was issued).
  const staffRole = (STAFF_ROLES as readonly string[]).includes(invitation.role) ? (invitation.role as StaffMembershipRole) : null;
  const academyIds = staffRole && staffRole !== "ADMIN" ? [...new Set(invitation.academyIds)] : [];
  if (staffRole && staffRole !== "ADMIN") {
    const found = academyIds.length
      ? await prisma.academy.count({ where: { organizationId: invitation.organizationId, id: { in: academyIds } } })
      : 0;
    if (academyIds.length === 0 || found !== academyIds.length) return { error: "invalidToken" };
  }

  try {
    await prisma.$transaction(async (tx) => {
      // The organization's invitation lock (shared with issue, settle and staff invitation mutations), FIRST — so a
      // concurrent resend's settlement or a staff revocation is either fully before this or fully after it.
      await lockOrganizationStaff(tx, invitation.organizationId);
      // Fresh time, taken only once the lock is held: a link that expired while this request waited is refused.
      const now = new Date();
      // Consume the invitation first and exactly once: two clicks can't both win. Re-checks everything the pre-read
      // above checked (that read is only an early exit), and records genuine acceptance in `acceptedAt`.
      const consumed = await tx.invitation.updateMany({
        where: { id: invitation.id, usedAt: null, revokedAt: null, expiresAt: { gt: now } },
        data: { usedAt: now, acceptedAt: now },
      });
      if (consumed.count !== 1) throw new InvitationAlreadyConsumed();
      // Every other outstanding link to this MAILBOX for this organization dies with this acceptance, so no second link —
      // both links of a resend whose email outcome was unknown, or a case-variant link — can repeat the setup. Under F2
      // a case variant is the same account (or, with case-only duplicates, refused above), so an exact-address match
      // would leave a live link that could later promote someone the Owner moved back to Student only. LITERAL
      // comparison (`lower() = lower()`), never Prisma's `mode: "insensitive"` (an unescaped ILIKE), as in removal.
      const siblings = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM "Invitation"
        WHERE "organizationId" = ${invitation.organizationId} AND lower(email) = lower(${invitation.email})
          AND id <> ${invitation.id} AND "usedAt" IS NULL AND "revokedAt" IS NULL`;
      if (siblings.length > 0) {
        await tx.invitation.updateMany({
          where: { organizationId: invitation.organizationId, id: { in: siblings.map((row) => row.id) }, usedAt: null, revokedAt: null },
          data: { revokedAt: now },
        });
      }

      let userId: string;
      if (!existingUser) {
        const created = await tx.user.create({
          data: { email: normalizeEmail(invitation.email), passwordHash: passwordHash!, role: invitation.role, locale: organization.defaultLocale, active: true },
        });
        userId = created.id;
      } else {
        userId = existingUser.id;
        if (needsPassword) {
          await tx.user.update({ where: { id: userId }, data: { passwordHash: passwordHash!, active: true } });
        }
      }

      const membership = await tx.organizationMembership.findUnique({
        where: { userId_organizationId: { userId, organizationId: invitation.organizationId } },
      });
      const joined =
        membership ??
        (await tx.organizationMembership.create({
          data: { userId, organizationId: invitation.organizationId, role: invitation.role, active: true },
        }));
      if (!membership && staffRole && staffRole !== "ADMIN") {
        await syncStaffAssignments(tx, userId, invitation.organizationId, staffRole, academyIds);
      }

      // PROMOTION IN PLACE: an ACTIVE student membership plus a staff invitation
      // makes that same membership the invited role — same row, same login, same
      // password, same student record — and assigns the academies. In a jiu-jitsu
      // academy every instructor is a student, and access is membership. It is the
      // ONLY change to an existing membership an invitation may make: anyone already
      // staff, or deactivated since the link was issued, is left exactly as they are
      // (an old link can neither change a role nor reactivate someone).
      const promotes = membership !== null && membership.active && membership.role === "STUDENT" && staffRole !== null;
      if (promotes && staffRole) {
        await tx.organizationMembership.update({ where: { id: membership.id }, data: { role: staffRole } });
        await syncStaffAssignments(tx, userId, invitation.organizationId, staffRole, academyIds);
        await tx.auditLog.create({
          data: {
            actorId: userId,
            organizationId: invitation.organizationId,
            action: "staff.promote",
            entityType: "OrganizationMembership",
            entityId: membership.id,
            before: { role: "STUDENT", academyIds: [] },
            after: { role: staffRole, academyIds },
          },
        });
      }

      await tx.auditLog.create({
        data: {
          actorId: userId,
          organizationId: invitation.organizationId,
          action: "staff.accept",
          entityType: "OrganizationMembership",
          entityId: joined.id,
          after: { role: promotes && staffRole ? staffRole : joined.role, academyIds, createdMembership: !membership, promoted: promotes },
        },
      });
    });
  } catch (error) {
    if (error instanceof InvitationAlreadyConsumed) return { error: "invalidToken" };
    throw error;
  }

  // An existing account is not signed in by a link (case 3).
  if (!needsPassword) return { ok: true };

  try {
    await signIn("credentials", {
      email: invitation.email,
      password: chosenPassword!,
      // The Owner's first stop is the branding wizard; staff go straight to the app.
      redirectTo: `/${locale}/${invitation.role === "ADMIN" ? "onboarding" : "dashboard"}`,
    });
  } catch (error) {
    if (error instanceof AuthError) {
      // Acceptance has COMMITTED: the account and its password exist. A refused sign-in here (the login throttle, or
      // its limiter failing closed — docs/LOGIN_THROTTLING_PLAN.md §6) is not an invalid token, so send the person to
      // sign in. redirect() throws NEXT_REDIRECT, which nothing below catches.
      redirect(`/${locale}/login`);
    }
    throw error;
  }

  return {};
}

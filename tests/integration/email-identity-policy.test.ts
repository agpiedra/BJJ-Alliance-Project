import "dotenv/config";
import { getTestPrismaClient } from "../helpers/test-db";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { deletePlatformBillingForTest } from "../helpers/force-delete";

/**
 * F2 (docs/STAFF_REMOVAL_FOLLOWUPS.md): one email identity policy on every account path.
 *  - New addresses are stored canonical: trimmed and lower-cased.
 *  - An address finds an account case-insensitively and literally (`lower() = lower()`), so existing mixed-case rows
 *    keep working without being rewritten.
 *  - Two accounts that differ only by case are never merged and never picked between — not by an exact-case match
 *    either. Sign-in and reset answer them exactly like an unknown address, so ambiguity discloses nothing.
 * Disposable test-database data only; email is mocked (nothing is sent).
 */
const sendMock = vi.fn(async () => ({ success: true, outcome: "accepted" }));
vi.mock("@/lib/email/send-transactional-email", () => ({ sendTransactionalEmail: () => sendMock() }));
vi.mock("@/lib/after-response", () => ({ scheduleAfterResponse: () => true }));
vi.mock("../../src/lib/notifications/notify-new-signup", () => ({ notifyNewSignup: async () => {} }));
let currentSession: { user: { id: string } } | null = null;
vi.mock("@/auth", () => ({
  auth: () => Promise.resolve(currentSession),
  signIn: (_provider: string, options: { redirectTo: string }) => {
    const error = new Error("NEXT_REDIRECT");
    (error as { digest?: string }).digest = `NEXT_REDIRECT;push;${options.redirectTo};307;`;
    throw error;
  },
}));

const { verifyCredentials } = await import("../../src/lib/auth/verify-credentials");
const { requestPasswordResetCore } = await import("../../src/lib/auth/password-reset");
const { requestPasswordReset } = await import("../../src/app/[locale]/forgot-password/actions");
const { signup } = await import("../../src/app/[locale]/o/[orgSlug]/signup/actions");
const { registerOrganization } = await import("../../src/app/[locale]/register-academy/actions");
const { approveOrganization, AmbiguousAccountError } = await import("../../src/lib/organizations/approve-organization");
const { acceptInvitation } = await import("../../src/app/[locale]/accept-invitation/actions");
const { describeInvitation } = await import("../../src/lib/staff/describe-invitation");
const { grantSuperAdmin } = await import("../../src/app/[locale]/platform/admins/actions");
const { createOrganizationManually } = await import("../../src/app/[locale]/platform/organizations/new/actions");
const { digestLookupSecret, hashSecret } = await import("../../src/lib/crypto");
const { requireEnv } = await import("../../src/lib/env");
const { adultRankId } = await import("../helpers/belt-ranks");

const prisma = getTestPrismaClient();
const s = `${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
const PASSWORD = "account-password-123";
let counter = 0;
let approverId: string;

function form(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [key, value] of Object.entries(fields)) fd.set(key, value);
  return fd;
}

async function account(email: string) {
  return prisma.user.create({ data: { email, passwordHash: await hashSecret(PASSWORD), role: "INSTRUCTOR" } });
}

async function pendingOrganization(contactEmail: string) {
  counter += 1;
  return prisma.organization.create({
    data: { slug: `f2-${s}-${counter}`, name: `F2 ${counter}`, status: "PENDING", city: "Heredia", contactEmail },
  });
}

async function invitationFor(organizationId: string, email: string) {
  counter += 1;
  const token = `f2-token-${s}-${counter}`;
  await prisma.invitation.create({
    data: {
      tokenHash: digestLookupSecret(token, requireEnv("CODE_PEPPER")),
      email,
      organizationId,
      role: "ADMIN",
      expiresAt: new Date(Date.now() + 86_400_000),
    },
  });
  return token;
}

async function accept(token: string, fields: Record<string, string> = {}) {
  return acceptInvitation("es", {}, form({ token, ...fields })).catch((error: { digest?: string }) => {
    if (!error.digest?.startsWith("NEXT_REDIRECT")) throw error;
    return { redirected: true } as const;
  });
}

const usersLike = (email: string) =>
  prisma.$queryRaw<{ id: string; email: string }[]>`SELECT id, email FROM "User" WHERE lower(email) = lower(${email}) ORDER BY email`;

function signupForm(email: string) {
  return form({
    firstName: "Case",
    lastName: "Test",
    phone: "88880000",
    email,
    homeAcademySlug: "escazu",
    currentBelt: "WHITE",
    currentStripes: "0",
    password: PASSWORD,
  });
}

describe("F2 email identity policy", () => {
  beforeAll(async () => {
    const approver = await prisma.user.create({
      data: { email: `f2-approver-${s}@example.com`, passwordHash: await hashSecret(PASSWORD), role: "ADMIN", isSuperAdmin: true },
    });
    approverId = approver.id;
  });

  beforeEach(() => {
    sendMock.mockClear();
    currentSession = null;
  });

  afterAll(async () => {
    const orgs = await prisma.organization.findMany({ where: { slug: { contains: s } }, select: { id: true } });
    const orgIds = orgs.map((o) => o.id);
    const users = await prisma.$queryRaw<{ id: string }[]>`SELECT id FROM "User" WHERE lower(email) LIKE ${`%${s}%`}`;
    const userIds = users.map((u) => u.id);
    const students = await prisma.student.findMany({ where: { email: { contains: s, mode: "insensitive" } }, select: { id: true } });
    const studentIds = students.map((st) => st.id);
    await prisma.auditLog.deleteMany({ where: { OR: [{ organizationId: { in: orgIds } }, { entityId: { in: studentIds } }, { actorId: { in: userIds } }] } });
    await prisma.studentStatusChange.deleteMany({ where: { studentId: { in: studentIds } } });
    await prisma.student.deleteMany({ where: { id: { in: studentIds } } });
    await prisma.passwordResetToken.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.invitation.deleteMany({ where: { organizationId: { in: orgIds } } });
    await prisma.paymentPlan.deleteMany({ where: { organizationId: { in: orgIds } } });
    await prisma.staffAssignment.deleteMany({ where: { organizationId: { in: orgIds } } });
    await prisma.organizationMembership.deleteMany({ where: { OR: [{ organizationId: { in: orgIds } }, { userId: { in: userIds } }] } });
    await prisma.user.updateMany({ where: { id: { in: userIds } }, data: { lastActiveOrganizationId: null } });
    await deletePlatformBillingForTest(prisma, orgIds);
    await prisma.academy.deleteMany({ where: { organizationId: { in: orgIds } } });
    await prisma.beltRank.deleteMany({ where: { organizationId: { in: orgIds } } });
    await prisma.promotionConfig.deleteMany({ where: { organizationId: { in: orgIds } } });
    await prisma.organizationBranding.deleteMany({ where: { organizationId: { in: orgIds } } });
    await prisma.organization.deleteMany({ where: { id: { in: orgIds } } });
    await prisma.registrationAttempt.deleteMany({ where: { email: { contains: s, mode: "insensitive" } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  describe("login", () => {
    it("finds a mixed-case account whatever case is typed, and ignores surrounding spaces", async () => {
      const user = await account(`Login.Mixed-${s}@Example.com`);
      expect((await verifyCredentials(`login.mixed-${s}@example.com`, PASSWORD))?.id).toBe(user.id);
      expect((await verifyCredentials(`  LOGIN.MIXED-${s}@EXAMPLE.COM `, PASSWORD))?.id).toBe(user.id);
    });

    it("case-only duplicates: no casing signs in to either, not even an exact address with its correct password", async () => {
      const lower = await account(`login-dup-${s}@example.com`);
      const upper = await account(`LOGIN-DUP-${s}@example.com`);
      for (const email of [lower.email, upper.email, `Login-Dup-${s}@example.com`]) {
        expect(await verifyCredentials(email, PASSWORD)).toBeNull();
      }
      // The uniform action and endpoint responses are pinned in login-throttle.test.ts (12b).
    });
  });

  describe("password reset", () => {
    const tokensOf = (userId: string) => prisma.passwordResetToken.count({ where: { userId } });

    it("a request in another case reaches the mixed-case account", async () => {
      const user = await account(`Reset.Mixed-${s}@Example.com`);
      await requestPasswordResetCore({ email: `reset.mixed-${s}@example.com`, locale: "en", ip: null });
      expect(await tokensOf(user.id)).toBe(1);
    });

    it("case-only duplicates: no casing issues a token or an email, and the answer is the one an unknown address gets", async () => {
      const lower = await account(`reset-dup-${s}@example.com`);
      const upper = await account(`RESET-DUP-${s}@example.com`);
      const unknownAnswer = await requestPasswordReset("en", {}, form({ email: `reset-nobody-${s}@example.com` }));
      expect(unknownAnswer).toEqual({ ok: true });
      for (const email of [lower.email, upper.email, `Reset-Dup-${s}@example.com`]) {
        expect(await requestPasswordReset("en", {}, form({ email }))).toEqual(unknownAnswer);
      }
      expect(await tokensOf(lower.id)).toBe(0);
      expect(await tokensOf(upper.id)).toBe(0);
      expect(sendMock).not.toHaveBeenCalled();
    });
  });

  describe("public signup", () => {
    it("refuses an address an account already holds in another case — no second account", async () => {
      await account(`Signup.Taken-${s}@Example.com`);
      const result = await signup("alliance-cr", {}, signupForm(`signup.taken-${s}@example.com`));
      expect(result).toMatchObject({ error: "emailTaken" });
      expect(await usersLike(`signup.taken-${s}@example.com`)).toHaveLength(1);
    });

    it("refuses an address a staff-created, unclaimed student holds in another case", async () => {
      const escazu = await prisma.academy.findUniqueOrThrow({ where: { slug: "escazu" } });
      await prisma.student.create({
        data: {
          homeAcademyId: escazu.id,
          organizationId: escazu.organizationId,
          firstName: "Staff",
          lastName: "Entered",
          phone: "88887777",
          email: `Signup.Student-${s}@Example.com`,
          currentRankId: adultRankId("WHITE"),
          currentStripes: 0,
          codeHash: digestLookupSecret(`f2-student-${s}`, requireEnv("CODE_PEPPER")),
          status: "ACTIVE",
        },
      });
      const result = await signup("alliance-cr", {}, signupForm(`signup.student-${s}@example.com`));
      expect(result).toMatchObject({ error: "emailLinkedToExistingStudent" });
      expect(await usersLike(`signup.student-${s}@example.com`)).toHaveLength(0);
    });

    it("stores a new address canonical: trimmed and lower-cased", async () => {
      await signup("alliance-cr", {}, signupForm(`  Signup.New-${s}@Example.COM `)).catch(() => undefined);
      expect((await usersLike(`signup.new-${s}@example.com`)).map((u) => u.email)).toEqual([`signup.new-${s}@example.com`]);
    });
  });

  describe("academy registration and approval", () => {
    function registrationForm(contactEmail: string) {
      counter += 1;
      return form({
        organizationName: `F2 Academy ${counter}`,
        desiredSlug: `f2-reg-${s}-${counter}`,
        country: "Costa Rica",
        city: "San José",
        contactName: "Test Director",
        contactEmail,
        contactPhone: "88880000",
        studentCountBand: "1-25",
        preferredLocale: "es",
        termsAccepted: "on",
      });
    }

    it("stores the contact address canonical and treats another case as already registered", async () => {
      expect(await registerOrganization({}, registrationForm(` Reg.Owner-${s}@Example.com `))).toMatchObject({ ok: true });
      const stored = await prisma.organization.findFirstOrThrow({ where: { slug: { startsWith: `f2-reg-${s}` } }, select: { contactEmail: true } });
      expect(stored.contactEmail).toBe(`reg.owner-${s}@example.com`);
      expect(await registerOrganization({}, registrationForm(`REG.OWNER-${s}@EXAMPLE.COM`))).toMatchObject({ error: "emailAlreadyRegistered" });
    });

    it("an existing account in another case becomes the Owner — no second account", async () => {
      const existing = await account(`Approve.Existing-${s}@Example.com`);
      const organization = await pendingOrganization(`approve.existing-${s}@example.com`);
      await approveOrganization(organization.slug, approverId);
      expect(await usersLike(existing.email)).toHaveLength(1);
      const membership = await prisma.organizationMembership.findUnique({
        where: { userId_organizationId: { userId: existing.id, organizationId: organization.id } },
      });
      expect(membership?.role).toBe("ADMIN");
    });

    it("case-only duplicate accounts: approval is refused before anything changes", async () => {
      await account(`approve-dup-${s}@example.com`);
      await account(`APPROVE-DUP-${s}@example.com`);
      const organization = await pendingOrganization(`Approve-Dup-${s}@example.com`);
      await expect(approveOrganization(organization.slug, approverId)).rejects.toBeInstanceOf(AmbiguousAccountError);
      expect((await prisma.organization.findUniqueOrThrow({ where: { id: organization.id } })).status).toBe("PENDING");
      expect(await prisma.invitation.count({ where: { organizationId: organization.id } })).toBe(0);
      expect(await prisma.academy.count({ where: { organizationId: organization.id } })).toBe(0);
      expect(await usersLike(`approve-dup-${s}@example.com`)).toHaveLength(2);
      expect(sendMock).not.toHaveBeenCalled();
    });

    it("manual creation stores the director address canonical and refuses a case-ambiguous one", async () => {
      currentSession = { user: { id: approverId } };
      const fields = (directorEmail: string, slug: string) =>
        form({
          organizationName: `F2 Manual ${slug}`,
          desiredSlug: slug,
          country: "Costa Rica",
          city: "San José",
          directorEmail,
          contactName: "Director",
          contactPhone: "88880000",
          studentCountBand: "1-25",
          preferredLocale: "es",
          promotionMode: "MANUAL",
        });
      expect(await createOrganizationManually({}, fields(` Manual.Dir-${s}@Example.com`, `f2-man-${s}-a`))).toMatchObject({ ok: true });
      const created = await prisma.organization.findUniqueOrThrow({ where: { slug: `f2-man-${s}-a` } });
      expect(created.contactEmail).toBe(`manual.dir-${s}@example.com`);

      await account(`manual-dup-${s}@example.com`);
      await account(`MANUAL-DUP-${s}@example.com`);
      expect(await createOrganizationManually({}, fields(`manual-dup-${s}@example.com`, `f2-man-${s}-b`))).toMatchObject({ error: "ambiguousAccount" });
      expect(await prisma.organization.findUnique({ where: { slug: `f2-man-${s}-b` } })).toBeNull();
    });
  });

  describe("invitation acceptance", () => {
    it("a uniquely matched mixed-case account joins: same account, password, address and existing memberships kept", async () => {
      const elsewhere = await pendingOrganization(`f2-accept-home-${s}@example.com`);
      const organization = await pendingOrganization(`f2-accept-org-${s}@example.com`);
      const existing = await account(`Accept.Existing-${s}@Example.com`);
      const prior = await prisma.organizationMembership.create({ data: { userId: existing.id, organizationId: elsewhere.id, role: "INSTRUCTOR" } });
      const token = await invitationFor(organization.id, `accept.existing-${s}@example.com`);
      expect(await describeInvitation(token)).toMatchObject({ valid: true, mode: "join" });
      // A password in the form is ignored for an existing account (no reset by invitation).
      // Joining an existing account signs nobody in: it answers ok and the person signs in with their own password.
      expect(await accept(token, { password: "a-different-password-456" })).toEqual({ ok: true });
      expect(await usersLike(existing.email)).toHaveLength(1);
      const after = await prisma.user.findUniqueOrThrow({ where: { id: existing.id } });
      expect(after).toMatchObject({ email: existing.email, passwordHash: existing.passwordHash, credentialsVersion: existing.credentialsVersion, active: existing.active });
      expect(await prisma.organizationMembership.findUniqueOrThrow({ where: { id: prior.id } })).toEqual(prior);
      expect(await prisma.organizationMembership.findMany({ where: { userId: existing.id }, select: { organizationId: true, role: true } })).toEqual(
        expect.arrayContaining([{ organizationId: elsewhere.id, role: "INSTRUCTOR" }, { organizationId: organization.id, role: "ADMIN" }]),
      );
      expect(await verifyCredentials(`accept.existing-${s}@example.com`, PASSWORD)).toMatchObject({ id: existing.id });
    });

    it("a new account from a mixed-case invitation is stored canonical", async () => {
      const organization = await pendingOrganization(`f2-accept-org2-${s}@example.com`);
      const token = await invitationFor(organization.id, `Accept.New-${s}@Example.com`);
      expect(await accept(token, { password: PASSWORD })).toEqual({ redirected: true });
      expect((await usersLike(`accept.new-${s}@example.com`)).map((u) => u.email)).toEqual([`accept.new-${s}@example.com`]);
    });

    it("case-only duplicate accounts: refused with or without a password; accounts, passwords, memberships and the invitation unchanged", async () => {
      const elsewhere = await pendingOrganization(`f2-accept-home3-${s}@example.com`);
      const organization = await pendingOrganization(`f2-accept-org3-${s}@example.com`);
      const lower = await account(`accept-dup-${s}@example.com`);
      const upper = await account(`ACCEPT-DUP-${s}@example.com`);
      await prisma.organizationMembership.create({ data: { userId: upper.id, organizationId: elsewhere.id, role: "INSTRUCTOR" } });
      const token = await invitationFor(organization.id, `accept-dup-${s}@example.com`);
      const ids = [lower.id, upper.id];
      const state = async () => ({
        users: await prisma.user.findMany({ where: { id: { in: ids } }, orderBy: { id: "asc" } }),
        memberships: await prisma.organizationMembership.findMany({ where: { OR: [{ userId: { in: ids } }, { organizationId: organization.id }] }, orderBy: { id: "asc" } }),
        invitations: await prisma.invitation.findMany({ where: { organizationId: organization.id } }),
        likeAddress: await usersLike(`accept-dup-${s}@example.com`),
      });
      const before = await state();
      expect(before.likeAddress).toHaveLength(2);
      // The page is told up front (it renders the refusal, no form); the server refusal below stands on its own.
      expect(await describeInvitation(token)).toMatchObject({ valid: true, mode: "ambiguous" });
      expect(await accept(token, { password: PASSWORD })).toMatchObject({ error: "ambiguousAccount" });
      expect(await accept(token)).toMatchObject({ error: "ambiguousAccount" });
      expect(await state()).toEqual(before);
      expect(sendMock).not.toHaveBeenCalled();
    });
  });

  describe("platform admin grant", () => {
    it("finds the account in another case; refuses a case-ambiguous address", async () => {
      currentSession = { user: { id: approverId } };
      const target = await account(`Grant.Mixed-${s}@Example.com`);
      expect(await grantSuperAdmin({}, form({ email: `grant.mixed-${s}@example.com` }))).toMatchObject({ ok: true });
      expect((await prisma.user.findUniqueOrThrow({ where: { id: target.id } })).isSuperAdmin).toBe(true);
      await prisma.user.update({ where: { id: target.id }, data: { isSuperAdmin: false } });

      const lower = await account(`grant-dup-${s}@example.com`);
      const upper = await account(`GRANT-DUP-${s}@example.com`);
      expect(await grantSuperAdmin({}, form({ email: lower.email }))).toMatchObject({ error: "ambiguousAccount" });
      const flags = await prisma.user.findMany({ where: { id: { in: [lower.id, upper.id] } }, select: { isSuperAdmin: true } });
      expect(flags.every((f) => !f.isSuperAdmin)).toBe(true);
    });
  });
});

"use server";

import { z } from "zod";
import { headers } from "next/headers";
import { prisma } from "@/lib/prisma";
import { formDataToObject } from "@/lib/form-data";
import { CURRENCIES } from "@/lib/payments/format-money";
import { seedOrganizationDefaults } from "@/lib/organizations/seed-defaults";
import { isCheckableSlug } from "@/lib/organizations/slug";
import { isSlugConflict } from "@/lib/organizations/slug-conflict";
import { sendTransactionalEmail } from "@/lib/email/send-transactional-email";
import type { ActionState } from "@/lib/action-state";

/**
 * No real terms-of-service document exists yet — see Organization.termsVersion's
 * own schema doc comment. This records acceptance of whatever this form
 * currently shows, not a real legal record. Bump this string (and the form
 * copy) the day a real document replaces it.
 */
const TERMS_VERSION = "2026-draft-no-real-document";

const REGISTRATION_WINDOW_MINUTES = 60;
const REGISTRATION_MAX_PER_IP = 5;
const REGISTRATION_MAX_PER_EMAIL = 3;

/**
 * `z.strictObject`, not `z.object` — the doc's own acceptance criterion
 * ("the public form accepts no file upload and no color input; a request
 * that posts one is rejected") was previously ticked on Zod's DEFAULT
 * behavior of silently stripping unrecognized keys, which is an accident of
 * the library's default, not an enforced guarantee — the same "looked
 * correct, checked nothing" shape this project has now found five times.
 * `z.strictObject` makes an unrecognized key (a crafted `logo` or
 * `primaryColor` field, for instance) an actual validation failure —
 * `error: "invalid"` — not a silently-ignored no-op. See the test asserting
 * this directly in tests/integration/organization-registration.test.ts.
 */
const registrationSchema = z.strictObject({
  organizationName: z.string().min(1).max(200),
  desiredSlug: z
    .string()
    .min(2)
    .max(60)
    .regex(/^[a-z0-9-]+$/, "slugFormat"),
  country: z.string().min(1).max(100),
  city: z.string().min(1).max(100),
  contactName: z.string().min(1).max(200),
  // Stored canonical (lib/auth/account-by-email.ts): it becomes the Owner's sign-in address at approval.
  contactEmail: z.string().trim().toLowerCase().email(),
  contactPhone: z.string().min(1).max(50),
  studentCountBand: z.string().min(1).max(50),
  referralSource: z.string().max(200).optional(),
  preferredLocale: z.enum(["es", "en"]),
  // What the academy prices in. Optional so an older client that never sends it
  // still registers; absent means colones, the only currency before revision 34.
  currency: z.enum(CURRENCIES).optional(),
  termsAccepted: z.literal("on", { message: "termsRequired" }),
  // Honeypot — real visitors never see or fill this field (hidden via CSS
  // in the form, never `type="hidden"`, which some bots skip). Checked
  // AFTER parsing, never as a zod failure: a filled honeypot gets the exact
  // same success response a real submission gets, silently discarding it —
  // never disclosing to whoever's probing that they were caught.
  website: z.string().optional(),
});

export type RegistrationState = ActionState & { slugTaken?: boolean };

const slugTakenResult = (): RegistrationState => ({ error: "slugTaken", slugTaken: true, fieldErrors: { desiredSlug: ["slugTaken"] } });

/**
 * `ip` is read from `x-forwarded-for` for rate-limiting purposes only —
 * same honest limitation the kiosk's own rate limiter documents for this
 * exact header (src/lib/kiosk/rate-limit.ts): it can be forged or rotated
 * per request by the caller, so this is a best-effort deterrent against
 * casual abuse, never a hard security boundary. The kiosk's own rate
 * limiter uses a cryptographically-verified token as its real key instead;
 * this form has no equivalent pre-submission secret, so IP+email (per the
 * doc's own "DB-backed counter is fine") is the best available signal.
 *
 * `headers()` throws ("called outside a request scope") when this function
 * runs anywhere other than a genuine Next.js request — found directly by
 * running registerOrganization() from a plain integration test, the same
 * class of Next-runtime-only-API limitation get-branding.ts's own
 * unstable_cache discovery already established for this codebase. Falling
 * back to a shared "unknown" bucket on that failure is consistent with,
 * not a weakening of, this signal's own already-documented best-effort
 * nature — it was never a hard security boundary either way.
 */
async function resolveClientIp(): Promise<string> {
  try {
    const headerList = await headers();
    const forwardedFor = headerList.get("x-forwarded-for");
    return forwardedFor?.split(",")[0]?.trim() || "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Deliberately its own table, not AuditLog — see RegistrationAttempt's own
 * schema doc comment for why (AuditLog.entityType/entityId are non-nullable
 * and must reference a real entity; a rate-limited attempt is the common
 * case that creates nothing at all, and a transient high-volume counter has
 * a different purpose and retention shape than a permanent action record).
 *
 * The email check ALWAYS runs. The IP check is skipped entirely when `ip`
 * is the "unknown" sentinel `resolveClientIp()` returns whenever it has no
 * real signal (a host that doesn't set `x-forwarded-for`, or `headers()`
 * throwing outside a real request). Every caller with no real IP shares
 * that one literal string — counting it as a real IP would mean three
 * requests from anyone on such a host locks out every OTHER legitimate
 * registration attempt on the entire platform, on the one form that brings
 * in customers. That is a worse failure than under-limiting a case this
 * signal was already too weak to police (documented above: forgeable,
 * rotatable, best-effort). Failing open on the IP axis specifically here —
 * relying on the still-enforced, per-email limit — is deliberate, not an
 * oversight.
 */
async function isRegistrationRateLimited(ip: string, email: string): Promise<boolean> {
  const windowStart = new Date(Date.now() - REGISTRATION_WINDOW_MINUTES * 60 * 1000);
  const byEmail = await prisma.registrationAttempt.count({ where: { email, createdAt: { gte: windowStart } } });
  if (byEmail >= REGISTRATION_MAX_PER_EMAIL) return true;

  if (ip === "unknown") return false;

  const byIp = await prisma.registrationAttempt.count({ where: { ip, createdAt: { gte: windowStart } } });
  return byIp >= REGISTRATION_MAX_PER_IP;
}

/**
 * The form's live availability check as the director types a slug — never
 * the final authority. The transaction below re-checks uniqueness itself
 * (the database's own @unique constraint is what actually prevents a race
 * between this check and a real submission), so a stale "available"
 * response here can never create a duplicate. `Organization` is not a
 * tenant-scoped model (it IS the tenant), so the plain guarded `prisma`
 * client needs no special handling here.
 */
export async function checkSlugAvailability(slug: string): Promise<{ available: boolean }> {
  if (!isCheckableSlug(slug)) return { available: false };
  const existing = await prisma.organization.findUnique({ where: { slug }, select: { id: true } });
  return { available: !existing };
}

export async function registerOrganization(_prevState: RegistrationState, formData: FormData): Promise<RegistrationState> {
  // Not a raw entries-to-object of the form data: a real browser submission
  // also carries the framework's own hidden `$ACTION_*` fields, which the
  // strict schema below would reject as unknown — see lib/form-data.ts.
  const raw = formDataToObject(formData);
  const parsed = registrationSchema.safeParse(raw);
  if (!parsed.success) {
    return { error: "invalid", fieldErrors: parsed.error.flatten().fieldErrors };
  }
  const data = parsed.data;

  // Honeypot — see the schema field's own comment. Silent success, nothing written.
  if (data.website) {
    return { ok: true };
  }

  const ip = await resolveClientIp();

  // The attempt is recorded regardless of outcome — including this one, if
  // it turns out to be the one that trips the limit below. A counter that
  // only counts successes could never actually cap a retry storm.
  await prisma.registrationAttempt.create({ data: { ip, email: data.contactEmail } });

  if (await isRegistrationRateLimited(ip, data.contactEmail)) {
    return { error: "rateLimited" };
  }

  const existingSlug = await prisma.organization.findUnique({
    where: { slug: data.desiredSlug },
    select: { id: true },
  });
  if (existingSlug) return slugTakenResult();

  // Case-insensitive and literal: organizations registered before canonical storage keep their casing.
  const existingContactEmail = await prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM "Organization"
    WHERE lower("contactEmail") = lower(${data.contactEmail}) AND status IN ('PENDING', 'ACTIVE')
    LIMIT 1`;
  if (existingContactEmail.length > 0) {
    // Handled gracefully — the doc's own acceptance criterion ("duplicate
    // contact emails... handled without a 500") — not a security-sensitive
    // disclosure: this is a public form telling the submitter their own
    // email is already registered, the same class of message /signup's
    // emailTaken shows.
    return { error: "emailAlreadyRegistered", fieldErrors: { contactEmail: ["emailAlreadyRegistered"] } };
  }

  const organizationId = await prisma.$transaction(async (tx) => {
    const organization = await tx.organization.create({
      data: {
        slug: data.desiredSlug,
        name: data.organizationName,
        status: "PENDING",
        defaultLocale: data.preferredLocale,
        currency: data.currency ?? "CRC",
        country: data.country,
        city: data.city,
        contactName: data.contactName,
        contactEmail: data.contactEmail,
        contactPhone: data.contactPhone,
        studentCountBand: data.studentCountBand,
        referralSource: data.referralSource || null,
        termsVersion: TERMS_VERSION,
        termsAcceptedAt: new Date(),
      },
    });

    // Branding defaults + both seeded rank catalogs — extracted into
    // seed-defaults.ts (see its own doc comment) once Phase 6's manual
    // organization creation needed the exact same seeding.
    await seedOrganizationDefaults(tx, organization.id);

    return organization.id;
  }).catch((error: unknown) => {
    // The check above and this create are not atomic: two submissions of the same slug can both pass the check, and the
    // database's unique index refuses the second. That is the ordinary "slug taken" outcome, not a crash. Anything else
    // (another constraint, a connection fault) is not a slug conflict and is rethrown unchanged.
    if (isSlugConflict(error)) return null;
    throw error;
  });
  if (organizationId === null) return slugTakenResult();

  // Sent AFTER the transaction commits, per the doc's own "email failure
  // does not roll back signup" — the organization/branding/ranks above are
  // already durably written regardless of whether this send succeeds.
  const emailResult = await sendTransactionalEmail(
    data.contactEmail,
    `${data.organizationName} — registration received`,
    [`Thanks for registering ${data.organizationName}.`, "Your request is under review. We'll email you again once it's approved."],
    { suppressProviderErrorLogging: true },
  );
  if (!emailResult.success) {
    // Outcome and fixed provider code only — the provider's free-text message can carry the recipient.
    console.error("[register-academy] confirmation email outcome", {
      organizationId,
      outcome: emailResult.outcome,
      providerCode: emailResult.providerCode,
    });
  }

  return { ok: true };
}

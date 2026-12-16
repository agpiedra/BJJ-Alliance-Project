-- Platform subscription billing M1a (docs/PLATFORM-SUBSCRIPTION-M1-PLAN.md rev 3, approved 2026-12-15).
-- Additive only: three enums, five tables, nullable columns on "OrganizationInvoice", one sequence, constraints and
-- triggers. WRITES NO ROW: no existing organization, academy or invoice is changed or backfilled. Never touches
-- "Academy"."active" or any student-dues table. One explicit transaction: `migrate deploy` does not wrap a file.
BEGIN;
-- CreateEnum
CREATE TYPE "SubscriptionStatus" AS ENUM ('TRIAL', 'ACTIVE', 'EXEMPT', 'ENDED');

-- CreateEnum
CREATE TYPE "LocationRateKind" AS ENUM ('FIRST_LOCATION', 'ADDITIONAL_LOCATION');

-- CreateEnum
CREATE TYPE "PlatformPaymentMethod" AS ENUM ('BANK_TRANSFER', 'CASH', 'OTHER');

-- AlterTable
ALTER TABLE "OrganizationInvoice" ADD COLUMN     "billableLocationCount" INTEGER,
ADD COLUMN     "currency" "Currency",
ADD COLUMN     "number" TEXT,
ADD COLUMN     "priceEffectiveFrom" DATE,
ADD COLUMN     "totalAmount" DECIMAL(10,2);

-- CreateTable
CREATE TABLE "OrganizationSubscription" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "status" "SubscriptionStatus" NOT NULL,
    "currency" "Currency" NOT NULL DEFAULT 'USD',
    "trialStartsOn" DATE,
    "trialEndsOn" DATE,
    "billingAnchorOn" DATE,
    "startedById" TEXT,
    "endedAt" TIMESTAMP(3),
    "endedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OrganizationSubscription_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrganizationSubscriptionPrice" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "effectiveFrom" DATE NOT NULL,
    "firstLocationPrice" DECIMAL(10,2) NOT NULL,
    "additionalLocationPrice" DECIMAL(10,2) NOT NULL,
    "currency" "Currency" NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrganizationSubscriptionPrice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AcademyBillingEligibility" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "academyId" TEXT NOT NULL,
    "eligibleFrom" DATE NOT NULL,
    "eligibleUntil" DATE,
    "startedById" TEXT,
    "endedById" TEXT,
    "endNote" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AcademyBillingEligibility_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrganizationInvoiceLine" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "academyId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "rateKind" "LocationRateKind" NOT NULL,
    "locationName" TEXT NOT NULL,
    "unitPrice" DECIMAL(10,2) NOT NULL,
    "amount" DECIMAL(10,2) NOT NULL,

    CONSTRAINT "OrganizationInvoiceLine_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrganizationInvoicePayment" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "amount" DECIMAL(10,2) NOT NULL,
    "currency" "Currency" NOT NULL,
    "method" "PlatformPaymentMethod" NOT NULL,
    "reference" TEXT,
    "referenceKey" TEXT,
    "receivedOn" DATE NOT NULL,
    "recordedById" TEXT NOT NULL,
    "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reversedAt" TIMESTAMP(3),
    "reversedById" TEXT,
    "reversalReason" TEXT,

    CONSTRAINT "OrganizationInvoicePayment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "OrganizationSubscription_organizationId_key" ON "OrganizationSubscription"("organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "OrganizationSubscriptionPrice_organizationId_effectiveFrom_key" ON "OrganizationSubscriptionPrice"("organizationId", "effectiveFrom");

-- CreateIndex
CREATE INDEX "AcademyBillingEligibility_organizationId_idx" ON "AcademyBillingEligibility"("organizationId");

-- CreateIndex
CREATE INDEX "AcademyBillingEligibility_academyId_idx" ON "AcademyBillingEligibility"("academyId");

-- CreateIndex
CREATE INDEX "OrganizationInvoiceLine_organizationId_idx" ON "OrganizationInvoiceLine"("organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "OrganizationInvoiceLine_invoiceId_position_key" ON "OrganizationInvoiceLine"("invoiceId", "position");

-- CreateIndex
CREATE UNIQUE INDEX "OrganizationInvoiceLine_invoiceId_academyId_key" ON "OrganizationInvoiceLine"("invoiceId", "academyId");

-- CreateIndex
CREATE INDEX "OrganizationInvoicePayment_organizationId_idx" ON "OrganizationInvoicePayment"("organizationId");

-- CreateIndex
CREATE INDEX "OrganizationInvoicePayment_invoiceId_idx" ON "OrganizationInvoicePayment"("invoiceId");

-- CreateIndex
CREATE UNIQUE INDEX "OrganizationInvoice_number_key" ON "OrganizationInvoice"("number");

-- CreateIndex
CREATE UNIQUE INDEX "OrganizationInvoice_organizationId_id_key" ON "OrganizationInvoice"("organizationId", "id");

-- AddForeignKey
ALTER TABLE "OrganizationSubscription" ADD CONSTRAINT "OrganizationSubscription_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationSubscriptionPrice" ADD CONSTRAINT "OrganizationSubscriptionPrice_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AcademyBillingEligibility" ADD CONSTRAINT "AcademyBillingEligibility_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AcademyBillingEligibility" ADD CONSTRAINT "AcademyBillingEligibility_organizationId_academyId_fkey" FOREIGN KEY ("organizationId", "academyId") REFERENCES "Academy"("organizationId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationInvoiceLine" ADD CONSTRAINT "OrganizationInvoiceLine_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationInvoiceLine" ADD CONSTRAINT "OrganizationInvoiceLine_organizationId_invoiceId_fkey" FOREIGN KEY ("organizationId", "invoiceId") REFERENCES "OrganizationInvoice"("organizationId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationInvoiceLine" ADD CONSTRAINT "OrganizationInvoiceLine_organizationId_academyId_fkey" FOREIGN KEY ("organizationId", "academyId") REFERENCES "Academy"("organizationId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationInvoicePayment" ADD CONSTRAINT "OrganizationInvoicePayment_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationInvoicePayment" ADD CONSTRAINT "OrganizationInvoicePayment_organizationId_invoiceId_fkey" FOREIGN KEY ("organizationId", "invoiceId") REFERENCES "OrganizationInvoice"("organizationId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ── Integrity constraints ────────────────────────────────────────────────────────────────────────────────────────────

-- A subscription that bills has an anchor; a trial has both dates, in order, ending the day before the anchor. Every
-- nullable column is tested with IS NOT NULL first: a CHECK whose result is NULL passes, so a comparison with a missing
-- value must never be what decides it.
ALTER TABLE "OrganizationSubscription" ADD CONSTRAINT "OrganizationSubscription_shape" CHECK (
  (("status" IN ('TRIAL', 'ACTIVE') AND "billingAnchorOn" IS NOT NULL) OR "status" IN ('EXEMPT', 'ENDED'))
  AND ("status" <> 'TRIAL' OR "trialStartsOn" IS NOT NULL)
  AND (("trialStartsOn" IS NULL AND "trialEndsOn" IS NULL)
       OR ("trialStartsOn" IS NOT NULL AND "trialEndsOn" IS NOT NULL AND "billingAnchorOn" IS NOT NULL
           AND "trialEndsOn" >= "trialStartsOn" AND "billingAnchorOn" = "trialEndsOn" + 1))
);
ALTER TABLE "OrganizationSubscriptionPrice" ADD CONSTRAINT "OrganizationSubscriptionPrice_amounts"
  CHECK ("firstLocationPrice" > 0 AND "additionalLocationPrice" >= 0); -- a priced invoice is never $0 (EXEMPT has no price row)
ALTER TABLE "AcademyBillingEligibility" ADD CONSTRAINT "AcademyBillingEligibility_range"
  CHECK ("eligibleUntil" IS NULL OR "eligibleUntil" > "eligibleFrom");
CREATE UNIQUE INDEX "AcademyBillingEligibility_one_open_per_academy_key" ON "AcademyBillingEligibility"("academyId") WHERE "eligibleUntil" IS NULL;

-- A numbered invoice carries its whole snapshot; a legacy invoice carries none of it.
ALTER TABLE "OrganizationInvoice" ADD CONSTRAINT "OrganizationInvoice_snapshot_shape" CHECK (
  ("number" IS NULL AND "currency" IS NULL AND "billableLocationCount" IS NULL AND "totalAmount" IS NULL AND "priceEffectiveFrom" IS NULL)
  OR ("number" IS NOT NULL AND "currency" IS NOT NULL AND "billableLocationCount" IS NOT NULL AND "totalAmount" IS NOT NULL
      AND "priceEffectiveFrom" IS NOT NULL AND "billableLocationCount" >= 1 AND "totalAmount" > 0)
);
-- One live numbered invoice per organization and period.
CREATE UNIQUE INDEX "OrganizationInvoice_one_live_numbered_per_period_key" ON "OrganizationInvoice"("organizationId", "periodStart")
  WHERE "number" IS NOT NULL AND "voidedAt" IS NULL;

ALTER TABLE "OrganizationInvoiceLine" ADD CONSTRAINT "OrganizationInvoiceLine_amounts"
  CHECK ("position" >= 1 AND "unitPrice" >= 0 AND "amount" = "unitPrice");
ALTER TABLE "OrganizationInvoiceLine" ADD CONSTRAINT "OrganizationInvoiceLine_first_is_position_one"
  CHECK (("rateKind" = 'FIRST_LOCATION') = ("position" = 1));

ALTER TABLE "OrganizationInvoicePayment" ADD CONSTRAINT "OrganizationInvoicePayment_shape" CHECK (
  "amount" > 0
  AND ("referenceKey" IS NULL) = ("reference" IS NULL)
  AND (("reversedAt" IS NULL AND "reversedById" IS NULL AND "reversalReason" IS NULL)
       OR ("reversedAt" IS NOT NULL AND "reversedById" IS NOT NULL AND "reversalReason" IS NOT NULL AND length(btrim("reversalReason")) > 0))
);
-- At most one non-reversed payment per invoice; a transfer reference is used by at most one non-reversed payment.
CREATE UNIQUE INDEX "OrganizationInvoicePayment_one_active_per_invoice_key" ON "OrganizationInvoicePayment"("invoiceId") WHERE "reversedAt" IS NULL;
CREATE UNIQUE INDEX "OrganizationInvoicePayment_active_reference_key" ON "OrganizationInvoicePayment"("referenceKey")
  WHERE "reversedAt" IS NULL AND "referenceKey" IS NOT NULL;

-- Invoice numbers (MTR-YYYY-NNNNNN). Gaps are allowed; a voided invoice keeps its number.
CREATE SEQUENCE "OrganizationInvoice_number_seq" AS BIGINT START 1;

-- ── Triggers ─────────────────────────────────────────────────────────────────────────────────────────────────────────

CREATE FUNCTION platform_billing_reject() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'platform_billing: % rows are never % (%)', TG_TABLE_NAME, lower(TG_OP), TG_ARGV[0] USING ERRCODE = '23514';
END $$;

-- Invoice lines: never changed or deleted.
CREATE TRIGGER "OrganizationInvoiceLine_immutable" BEFORE UPDATE OR DELETE ON "OrganizationInvoiceLine"
  FOR EACH ROW EXECUTE FUNCTION platform_billing_reject('issued lines are immutable');

-- Invoices: a legacy invoice never gains a snapshot; a numbered invoice's identity, period and amounts never change, it is
-- never deleted, and it is not voided while a payment on it is in force.
CREATE FUNCTION platform_invoice_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."number" IS NOT NULL THEN
      RAISE EXCEPTION 'platform_billing: a numbered invoice is never deleted' USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD."number" IS NULL AND NEW."number" IS NOT NULL THEN
    RAISE EXCEPTION 'platform_billing: a legacy invoice never gains a number' USING ERRCODE = '23514';
  END IF;
  IF OLD."number" IS NOT NULL AND (
       NEW."number" IS DISTINCT FROM OLD."number" OR NEW."currency" IS DISTINCT FROM OLD."currency"
    OR NEW."billableLocationCount" IS DISTINCT FROM OLD."billableLocationCount" OR NEW."totalAmount" IS DISTINCT FROM OLD."totalAmount"
    OR NEW."priceEffectiveFrom" IS DISTINCT FROM OLD."priceEffectiveFrom" OR NEW."organizationId" IS DISTINCT FROM OLD."organizationId"
    OR NEW."periodStart" IS DISTINCT FROM OLD."periodStart" OR NEW."periodEnd" IS DISTINCT FROM OLD."periodEnd"
    OR NEW."dueOn" IS DISTINCT FROM OLD."dueOn" OR NEW."graceDaysApplied" IS DISTINCT FROM OLD."graceDaysApplied"
    OR (OLD."voidedAt" IS NOT NULL AND NEW."voidedAt" IS DISTINCT FROM OLD."voidedAt")) THEN
    RAISE EXCEPTION 'platform_billing: an issued invoice''s number, period and amounts never change' USING ERRCODE = '23514';
  END IF;
  IF OLD."number" IS NOT NULL AND OLD."voidedAt" IS NULL AND NEW."voidedAt" IS NOT NULL AND EXISTS (
    SELECT 1 FROM "OrganizationInvoicePayment" WHERE "invoiceId" = NEW."id" AND "reversedAt" IS NULL
  ) THEN
    RAISE EXCEPTION 'platform_billing: reverse the payment before voiding the invoice' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "OrganizationInvoice_guard" BEFORE UPDATE OR DELETE ON "OrganizationInvoice"
  FOR EACH ROW EXECUTE FUNCTION platform_invoice_guard();

-- At COMMIT: a numbered invoice's lines are exactly 1..billableLocationCount, one FIRST_LOCATION line, summing to
-- totalAmount in the invoice's currency. Fires for the invoice and for any line inserted later, so a line cannot be
-- added to an issued invoice.
CREATE FUNCTION platform_invoice_lines_match() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  inv "OrganizationInvoice"%ROWTYPE;
  n integer; total numeric; maxpos integer;
BEGIN
  SELECT * INTO inv FROM "OrganizationInvoice" WHERE "id" = (CASE WHEN TG_TABLE_NAME = 'OrganizationInvoice' THEN to_jsonb(NEW)->>'id' ELSE to_jsonb(NEW)->>'invoiceId' END);
  IF NOT FOUND OR inv."number" IS NULL THEN
    IF TG_TABLE_NAME = 'OrganizationInvoiceLine' THEN
      RAISE EXCEPTION 'platform_billing: lines belong only to a numbered invoice' USING ERRCODE = '23514';
    END IF;
    RETURN NULL;
  END IF;
  SELECT count(*), coalesce(sum("amount"), 0), coalesce(max("position"), 0) INTO n, total, maxpos
    FROM "OrganizationInvoiceLine" WHERE "invoiceId" = inv."id";
  IF n <> inv."billableLocationCount" OR maxpos <> n OR total <> inv."totalAmount" THEN
    RAISE EXCEPTION 'platform_billing: an invoice''s lines must match its location count and total' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER "OrganizationInvoice_lines_match" AFTER INSERT ON "OrganizationInvoice"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION platform_invoice_lines_match();
CREATE CONSTRAINT TRIGGER "OrganizationInvoiceLine_lines_match" AFTER INSERT ON "OrganizationInvoiceLine"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION platform_invoice_lines_match();

-- Payments: recorded only against a live, unpaid numbered invoice, for its exact total and currency, and never inserted
-- already reversed; afterwards only the reversal fields may be set, once; never deleted.
CREATE FUNCTION platform_payment_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  inv "OrganizationInvoice"%ROWTYPE;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT * INTO inv FROM "OrganizationInvoice" WHERE "id" = NEW."invoiceId" AND "organizationId" = NEW."organizationId";
    IF NOT FOUND OR inv."number" IS NULL OR inv."voidedAt" IS NOT NULL OR inv."paidAt" IS NOT NULL OR NEW."reversedAt" IS NOT NULL
       OR NEW."amount" <> inv."totalAmount" OR NEW."currency" <> inv."currency" THEN
      RAISE EXCEPTION 'platform_billing: a payment is for a live numbered invoice''s exact total and currency' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD."reversedAt" IS NOT NULL
     OR (to_jsonb(NEW) - ARRAY['reversedAt', 'reversedById', 'reversalReason']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['reversedAt', 'reversedById', 'reversalReason']) THEN
    RAISE EXCEPTION 'platform_billing: a payment never changes, except being reversed once' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "OrganizationInvoicePayment_guard" BEFORE INSERT OR UPDATE ON "OrganizationInvoicePayment"
  FOR EACH ROW EXECUTE FUNCTION platform_payment_guard();
CREATE TRIGGER "OrganizationInvoicePayment_no_delete" BEFORE DELETE ON "OrganizationInvoicePayment"
  FOR EACH ROW EXECUTE FUNCTION platform_billing_reject('payment history is kept');

-- At COMMIT: a numbered invoice is marked paid exactly when it has a payment in force.
CREATE FUNCTION platform_invoice_paid_matches() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  inv_id text := CASE WHEN TG_TABLE_NAME = 'OrganizationInvoice' THEN to_jsonb(NEW)->>'id' ELSE to_jsonb(NEW)->>'invoiceId' END;
  inv "OrganizationInvoice"%ROWTYPE;
BEGIN
  SELECT * INTO inv FROM "OrganizationInvoice" WHERE "id" = inv_id;
  IF NOT FOUND OR inv."number" IS NULL THEN RETURN NULL; END IF;
  IF (inv."paidAt" IS NOT NULL) <> EXISTS (SELECT 1 FROM "OrganizationInvoicePayment" WHERE "invoiceId" = inv_id AND "reversedAt" IS NULL) THEN
    RAISE EXCEPTION 'platform_billing: a numbered invoice is paid exactly when a payment is in force' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER "OrganizationInvoice_paid_matches" AFTER INSERT OR UPDATE ON "OrganizationInvoice"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION platform_invoice_paid_matches();
CREATE CONSTRAINT TRIGGER "OrganizationInvoicePayment_paid_matches" AFTER INSERT OR UPDATE ON "OrganizationInvoicePayment"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION platform_invoice_paid_matches();

-- Price schedule: never updated; deleted only while in the future (organization's time zone) and unused by any invoice.
CREATE FUNCTION platform_price_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  tz text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'platform_billing: a price row never changes; schedule a new one' USING ERRCODE = '23514';
  END IF;
  SELECT "timezone" INTO tz FROM "Organization" WHERE "id" = OLD."organizationId";
  IF OLD."effectiveFrom" <= (now() AT TIME ZONE tz)::date OR EXISTS (
    SELECT 1 FROM "OrganizationInvoice" WHERE "organizationId" = OLD."organizationId" AND "priceEffectiveFrom" = OLD."effectiveFrom"
  ) THEN
    RAISE EXCEPTION 'platform_billing: a price row in effect or used by an invoice is never deleted' USING ERRCODE = '23514';
  END IF;
  RETURN OLD;
END $$;
CREATE TRIGGER "OrganizationSubscriptionPrice_guard" BEFORE UPDATE OR DELETE ON "OrganizationSubscriptionPrice"
  FOR EACH ROW EXECUTE FUNCTION platform_price_guard();

-- Eligibility: never deleted; an existing row may only be closed, once (eligibleUntil, endedById, endNote set together);
-- no two rows of one academy overlap. The per-academy transaction advisory lock serializes concurrent writers, and each
-- statement in a VOLATILE function sees rows committed before it, so the overlap check cannot be raced.
CREATE FUNCTION platform_eligibility_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (
       OLD."eligibleUntil" IS NOT NULL
    OR (to_jsonb(NEW) - ARRAY['eligibleUntil', 'endedById', 'endNote']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['eligibleUntil', 'endedById', 'endNote'])) THEN
    RAISE EXCEPTION 'platform_billing: an eligibility row only ever gains its end date, once' USING ERRCODE = '23514';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('platform-billing-eligibility:' || NEW."academyId"));
  IF EXISTS (
    SELECT 1 FROM "AcademyBillingEligibility"
    WHERE "academyId" = NEW."academyId" AND "id" <> NEW."id"
      AND daterange("eligibleFrom", "eligibleUntil", '[)') && daterange(NEW."eligibleFrom", NEW."eligibleUntil", '[)')
  ) THEN
    RAISE EXCEPTION 'platform_billing: billing eligibility of one location never overlaps' USING ERRCODE = '23P01';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "AcademyBillingEligibility_guard" BEFORE INSERT OR UPDATE ON "AcademyBillingEligibility"
  FOR EACH ROW EXECUTE FUNCTION platform_eligibility_guard();
CREATE TRIGGER "AcademyBillingEligibility_no_delete" BEFORE DELETE ON "AcademyBillingEligibility"
  FOR EACH ROW EXECUTE FUNCTION platform_billing_reject('eligibility history is kept');

COMMIT;

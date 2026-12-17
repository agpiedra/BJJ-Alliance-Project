import type { getTestPrismaClient } from "./test-db";

/**
 * TEST CLEANUP ONLY. Progress rows and activation records are never deleted by anything in the application: the database refuses
 * (`DuesGenerationProgress_no_delete`, `DuesActivation_no_delete`, stage 9). Tests that created such rows in the isolated test
 * database remove them here, with triggers disabled for this one transaction (`session_replication_role = replica`, which needs
 * the test database's superuser role). Never used outside tests/.
 */
export async function forceDeleteForTest(prisma: ReturnType<typeof getTestPrismaClient>, ...statements: { sql: string; params?: unknown[] }[]): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe("SET LOCAL session_replication_role = replica");
    for (const s of statements) await tx.$executeRawUnsafe(s.sql, ...(s.params ?? []));
  });
}

/**
 * TEST CLEANUP ONLY. Since platform subscription M1a, approving an organization or adding a location writes billing rows
 * (subscription, price, eligibility; issued invoices add lines and payments). The database refuses to delete eligibility
 * rows, lines, payments and numbered invoices, and their foreign keys RESTRICT organization and academy deletes. A test
 * that tears down its own organizations calls this first. Blank ids are dropped, so an empty list is a no-op.
 */
export async function deletePlatformBillingForTest(prisma: ReturnType<typeof getTestPrismaClient>, organizationIds: (string | undefined | null)[]): Promise<void> {
  const ids = organizationIds.filter((id): id is string => typeof id === "string" && id.length > 0);
  if (ids.length === 0) return;
  const where = `WHERE "organizationId" = ANY($1::text[])`;
  const tables = ["OrganizationInvoicePayment", "OrganizationInvoiceLine", "AcademyBillingEligibility", "OrganizationSubscriptionPrice", "OrganizationSubscription"];
  await forceDeleteForTest(
    prisma,
    ...tables.map((table) => ({ sql: `DELETE FROM "${table}" ${where}`, params: [ids] })),
    { sql: `DELETE FROM "OrganizationInvoice" ${where} AND "number" IS NOT NULL`, params: [ids] },
  );
}

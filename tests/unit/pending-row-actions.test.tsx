/** @vitest-environment jsdom */
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import enMessages from "../../messages/en.json";
import esMessages from "../../messages/es.json";

/**
 * F2: the pending-approvals row shows an approval refusal as a localized sentence, never the raw error code.
 */
const approveMock = vi.fn();
vi.mock("../../src/app/[locale]/platform/organizations/actions", () => ({
  approveOrganizationAction: (...args: unknown[]) => approveMock(...args),
  rejectOrganizationAction: vi.fn(),
}));

const { PendingRowActions } = await import("../../src/app/[locale]/platform/organizations/pending/pending-row-actions");

async function approveAndRead(locale: "en" | "es", error: string) {
  approveMock.mockResolvedValueOnce({ error });
  render(
    <NextIntlClientProvider locale={locale} messages={locale === "en" ? enMessages : esMessages}>
      <PendingRowActions organizationId="org-1" organizationName="Org" />
    </NextIntlClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: locale === "en" ? "Approve" : "Aprobar" }));
  return (await screen.findByRole("alert")).textContent;
}

describe("pending-approvals row: approval errors", () => {
  afterEach(cleanup);

  it.each(["en", "es"] as const)("%s: ambiguousAccount is the localized sentence, not the code", async (locale) => {
    const messages = locale === "en" ? enMessages : esMessages;
    const text = await approveAndRead(locale, "ambiguousAccount");
    expect(text).toBe(messages.platform.organizations.pending.rowActions.ambiguousAccount);
    expect(text).not.toContain("ambiguousAccount");
  });

  it("notApprovable is localized too; an unknown code falls back to the generic message", async () => {
    expect(await approveAndRead("en", "notApprovable")).toBe(enMessages.platform.organizations.pending.rowActions.notApprovable);
    cleanup();
    expect(await approveAndRead("en", "somethingNew")).toBe(enMessages.platform.organizations.pending.rowActions.unexpectedError);
  });
});

/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import enMessages from "../../messages/en.json";

/**
 * D-M9 start form: what the checkboxes show must be exactly what is submitted. A location that appears after the form's
 * state was created (the location list refreshed) is shown ticked, so it must be submitted as billable; a location the
 * admin unticked stays excluded.
 */
const startSubscriptionAction = vi.fn<(...args: unknown[]) => Promise<{ ok: true }>>(async () => ({ ok: true }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("../../src/app/[locale]/platform/organizations/subscription-actions", () => ({
  startSubscriptionAction: (...args: unknown[]) => startSubscriptionAction(...args),
  cancelScheduledPriceAction: vi.fn(),
  endSubscriptionAction: vi.fn(),
  issueInvoiceAction: vi.fn(),
  previewInvoiceAction: vi.fn(),
  resumeLocationBillingAction: vi.fn(),
  schedulePriceChangeAction: vi.fn(),
  stopLocationBillingAction: vi.fn(),
}));

const { SubscriptionSection } = await import("../../src/app/[locale]/platform/organizations/[id]/subscription-section");

const A = { id: "a1", name: "Heredia", active: true };
const B = { id: "a2", name: "Alajuela", active: true };
const TODAY = "2027-01-10";

const ui = (locations: (typeof A)[]) => (
  <NextIntlClientProvider locale="en" messages={enMessages}>
    <SubscriptionSection organizationId="org-1" view={null} today={TODAY} locations={locations} />
  </NextIntlClientProvider>
);

async function submit() {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Start subscription" }));
  });
  return startSubscriptionAction.mock.calls.at(-1)?.[3];
}

afterEach(() => {
  cleanup();
  startSubscriptionAction.mockClear();
});

describe("subscription start form: displayed selections are submitted selections", () => {
  it("a location added after the form state was created is shown ticked and submitted as billable", async () => {
    const { rerender } = render(ui([A]));
    rerender(ui([A, B]));
    expect((screen.getByRole("checkbox", { name: "Alajuela" }) as HTMLInputElement).checked).toBe(true);
    expect(await submit()).toEqual([
      { academyId: "a1", eligibleFrom: TODAY },
      { academyId: "a2", eligibleFrom: TODAY },
    ]);
  });

  it("an intentional exclusion stays excluded across a refresh, and every location is always sent", async () => {
    const { rerender } = render(ui([A]));
    fireEvent.click(screen.getByRole("checkbox", { name: "Heredia" }));
    rerender(ui([A, B]));
    expect((screen.getByRole("checkbox", { name: "Heredia" }) as HTMLInputElement).checked).toBe(false);
    expect(await submit()).toEqual([
      { academyId: "a1", eligibleFrom: null },
      { academyId: "a2", eligibleFrom: TODAY },
    ]);
  });
});

"use client";

import { useActionState } from "react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AuthCard } from "@/components/auth/auth-card";
import { acceptInvitation } from "./actions";
import { INITIAL_ACTION_STATE } from "@/lib/action-state";
import type { InvitationSummary } from "@/lib/staff/describe-invitation";

/**
 * The accept page's form. Which fields it shows is decided by the SERVER
 * (`describeInvitation`), never guessed here: someone who already has an account
 * is never asked for a password — and `acceptInvitation` ignores one anyway.
 */
export function AcceptInvitationForm({ locale, token, summary }: { locale: string; token: string; summary: InvitationSummary }) {
  const t = useTranslations("auth.acceptInvitation");
  const tRole = useTranslations("staffShell.userMenu.role");
  const [state, formAction, isPending] = useActionState(acceptInvitation.bind(null, locale), INITIAL_ACTION_STATE);

  if (!summary.valid) {
    return (
      <AuthCard>
        <p className="text-sm text-destructive">{t("invalidToken")}</p>
      </AuthCard>
    );
  }

  // F2: case-only duplicate accounts match this address. Acceptance refuses on the server whatever is posted; the page
  // says so up front instead of offering to join, and offers no form at all.
  if (summary.mode === "ambiguous") {
    return (
      <AuthCard>
        <p className="text-sm text-destructive" role="alert">{t("ambiguousAccount")}</p>
      </AuthCard>
    );
  }

  const params = { organization: summary.organizationName, role: tRole(summary.role as never) };

  // An existing account just joined. No session is minted from a link, so someone who is NOT signed
  // in as the invitee is sent to sign in. Someone who already is (a student promoted to instructor,
  // in the very session holding the link) is offered the app instead — telling them to sign in with
  // the password they already have is nonsense. Their next click refreshes their access from the
  // database (/api/access/refresh), so the old session needs nothing from them.
  if (state.ok) {
    return (
      <AuthCard title={t("joined", { organization: summary.organizationName })}>
        <p className="text-sm text-muted-foreground">
          {summary.alreadySignedIn ? t("joinedBodySignedIn") : t("joinedBody")}
        </p>
        <a href={summary.alreadySignedIn ? `/${locale}/dashboard` : `/${locale}/login`} className="text-sm underline">
          {summary.alreadySignedIn ? t("openApp") : t("signIn")}
        </a>
      </AuthCard>
    );
  }

  return (
    <AuthCard title={summary.mode === "join" ? t("headingJoin", params) : t("heading")}>
      <p className="text-sm text-muted-foreground">
        {summary.mode === "join" ? t("joinBody", params) : t("invitedAs", params)}
      </p>
      <form action={formAction} className="flex flex-col gap-3">
        <input type="hidden" name="token" value={token} />
        {summary.mode === "setPassword" && (
          <label className="flex flex-col gap-1">
            <span>{t("newPassword")}</span>
            <Input type="password" name="password" required minLength={8} />
          </label>
        )}
        {state.error && <p className="text-sm text-destructive">{t(state.error as never)}</p>}
        <Button type="submit" variant="primary" disabled={isPending}>
          {summary.mode === "join" ? t("joinSubmit") : t("submit")}
        </Button>
      </form>
    </AuthCard>
  );
}

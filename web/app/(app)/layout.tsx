"use client";

import { useEffect, useState } from "react";
import { signOut } from "firebase/auth";
import { firebaseAuth } from "@/lib/firebase/client";
import { usePathname, useRouter } from "next/navigation";
import { useAuth } from "@/components/auth/AuthProvider";
import { LoadingSpinner } from "@/components/ui/LoadingSpinner";
import { Suspense } from "react";
import { LiveDock } from "@/components/live/LiveDock";
import { withNext } from "@/lib/returnTo";
import { BattleInviteRing } from "@/components/live/BattleInviteRing";

// Open-browsing routes under (app) — viewable without an account. Everything
// else here (library, profile, publish, wallet, socials, analytics, checkout)
// is a personal/creator surface and stays behind the login wall. Purchase
// itself is gated separately, at the API layer (requireUser in /api/orders).
// /checkout/callback: a guest who checked out with a new email has no
// session until their payment lands — the page signs them in itself (see
// lib/useGuestCheckout.ts guestOrderToken), so it can't sit behind the wall.
const PUBLIC_EXACT = new Set(["/discover", "/search", "/checkout/callback", "/cart"]);
const PUBLIC_PREFIXES = ["/r/", "/b/", "/e/", "/m/"];

// Not "public" (a signed-out visitor still can't see the dashboard) — this
// is a route that owns its *own* auth gate instead of the consumer login/
// onboarding flow every other route here shares, so a moderator can go
// straight to /moderation and log in right there rather than bouncing
// through /login (a separate, explicit ask). ModerationPage itself decides
// what to render for every combination of signed-out/non-moderator/moderator.
const SELF_GATED = new Set(["/moderation"]);

function AccountLoadFailed({ onRetry }: { onRetry: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  return (
    <div className="flex min-h-[70vh] flex-col items-center justify-center gap-4 px-6 text-center">
      <p className="text-[16px] font-semibold">We couldn&apos;t load your account.</p>
      <p className="max-w-xs text-[14px] text-ink-3">Check your connection and try again.</p>
      <div className="flex gap-3">
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void onRetry().finally(() => setBusy(false));
          }}
          className="rounded-full bg-red px-5 py-3 text-sm font-bold text-white disabled:opacity-50"
        >
          {busy ? "Trying…" : "Try again"}
        </button>
        <button
          type="button"
          onClick={async () => {
            if (firebaseAuth) await signOut(firebaseAuth).catch(() => {});
            window.location.replace("/discover");
          }}
          className="rounded-full border border-line px-5 py-3 text-sm font-bold"
        >
          Log out
        </button>
      </div>
    </div>
  );
}

function isPublicPath(pathname: string) {
  return PUBLIC_EXACT.has(pathname) || PUBLIC_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

export default function AppShellLayout({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const { firebaseUser, appUser, loading, needsOnboarding, isNewVisitor, syncFailed, refreshAppUser } = useAuth();
  const isPublic = isPublicPath(pathname ?? "");
  const isSelfGated = SELF_GATED.has(pathname ?? "");

  useEffect(() => {
    if (loading || isPublic || isSelfGated) return;
    if (!firebaseUser) {
      // Explicit ask, "for now": a first-time (never signed in this tab)
      // visitor lands here from something other than a normal login
      // attempt — most plausibly a shared link to a gated page (a Fanbase
      // group invite, a collection) — so register them instead of showing
      // a login form with nothing to log into. A signed-out *returning*
      // visitor (isNewVisitor false — they've signed in this tab before,
      // or this isn't their tab's first pageview) still goes to /login,
      // unchanged.
      // Come back to this exact page afterwards (2026-11-13).
      const here = window.location.pathname + window.location.search;
      // A community link: its join page, where anyone can buy a membership
      // without an account first (2026-11-16), not the sign-up page.
      const community = window.location.pathname.match(/^\/groups\/([^/]+)\/?$/)?.[1];
      if (community && community !== "requests") return router.replace(`/join/${community}${window.location.search}`);
      router.replace(withNext(isNewVisitor ? "/signup" : "/login", here));
    } else if (needsOnboarding) {
      router.replace(withNext("/onboarding", window.location.pathname + window.location.search));
    }
  }, [loading, firebaseUser, needsOnboarding, router, isPublic, isSelfGated, isNewVisitor]);

  if (loading) {
    return <LoadingSpinner full size="lg" />;
  }
  if (!isPublic && !isSelfGated && (!firebaseUser || !appUser)) {
    // Signed in but the account wouldn't load: offer a way out instead of an endless logo.
    if (firebaseUser && syncFailed) return <AccountLoadFailed onRetry={refreshAppUser} />;
    return <LoadingSpinner full size="lg" />;
  }

  return (
    <>
      {children}
      {/* A Live the user stepped away from keeps playing here (lib/live/dock.ts). */}
      <LiveDock />
      {/* A battle invite ringing (lib/live/battle.ts invites). */}
      <Suspense fallback={null}>
        <BattleInviteRing />
      </Suspense>
    </>
  );
}

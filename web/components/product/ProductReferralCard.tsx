"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useAuth } from "@/components/auth/AuthProvider";
import { ReferralSheet } from "@/components/communities/ReferralSheet";
import { captureProductReferral } from "@/lib/productReferral";
import { withNext } from "@/lib/returnTo";

// "Refer & earn" on a music, beat or merch page (product referrals,
// 2026-12-02). Shown when the seller has referrals on for this product; the
// seller never sees it on their own. Also remembers a ?ref= link this page was
// opened with (lib/productReferral.ts) so the purchase is credited.
export function ProductReferralCard({
  productId,
  referral,
  isOwner,
}: {
  productId: string;
  referral: { enabled: boolean; percent: number } | null | undefined;
  isOwner: boolean;
}) {
  const { appUser } = useAuth();
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);

  useEffect(() => {
    captureProductReferral(productId);
  }, [productId]);

  if (!referral?.enabled || isOwner) return null;

  const body = (
    <>
      <svg viewBox="0 0 24 24" className="h-6 w-6 shrink-0 text-red-soft" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <path d="M10 14a4 4 0 005.7 0l3-3a4 4 0 00-5.7-5.7l-1 1" />
        <path d="M14 10a4 4 0 00-5.7 0l-3 3a4 4 0 005.7 5.7l1-1" />
      </svg>
      <span className="min-w-0 flex-1">
        <span className="block text-[15px] font-semibold">Refer &amp; earn {referral.percent}%</span>
        <span className="block text-[12.5px] text-ink-3">Share your link and earn on every sale it brings in.</span>
      </span>
      <svg viewBox="0 0 24 24" className="h-5 w-5 shrink-0 text-ink-2" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
        <path d="M9 6l6 6-6 6" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </>
  );
  const cls = "mt-3 flex w-full items-center gap-3 rounded-2xl border border-line bg-surface px-4 py-3 text-left";

  return appUser ? (
    <>
      <button type="button" onClick={() => setOpen(true)} className={cls}>
        {body}
      </button>
      <ReferralSheet open={open} onClose={close} productId={productId} />
    </>
  ) : (
    <Link href={withNext("/login", pathname)} className={cls}>
      {body}
    </Link>
  );
}

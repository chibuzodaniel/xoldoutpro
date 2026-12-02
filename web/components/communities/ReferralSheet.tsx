"use client";

import { useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";
import { BottomSheet } from "@/components/ui/BottomSheet";
import { useToast } from "@/components/ui/ToastProvider";

// "Refer & earn" (membership referrals, 2026-12-01): the signed-in user's
// unique link for one community, share buttons, and their referral
// dashboard. Loaded when opened, never polled (web/CLAUDE.md CPU budget).

type Mine = {
  // One of these, depending on what's being referred (community or product, 2026-12-02).
  community?: { id: string; name: string };
  product?: { id: string; title: string };
  enabled: boolean;
  percent: number;
  isOwner: boolean;
  link: string | null;
  clicks: number;
  peopleReferred: number;
  successfulPurchases: number;
  refundedPurchases: number;
  conversionPercent: number;
  completedKobo: number;
  pendingKobo: number;
  reversedKobo: number;
  history: { id: string; date: string; buyer: string; plan?: string; amountKobo?: number; commissionKobo: number; status: "pending" | "abandoned" | "credited" | "failed" | "reversed" }[];
};

const naira = (kobo: number) => `₦${(kobo / 100).toLocaleString("en-NG", { maximumFractionDigits: 2 })}`;
const STATUS: Record<Mine["history"][number]["status"], { label: string; cls: string }> = {
  pending: { label: "Awaiting payment", cls: "text-ink-2" },
  abandoned: { label: "Not completed", cls: "text-ink-3" },
  credited: { label: "Paid to wallet", cls: "text-green" },
  failed: { label: "Payment failed", cls: "text-ink-3" },
  reversed: { label: "Refunded · reversed", cls: "text-red-soft" },
};

// Also used for music, beats and merch (productId, 2026-12-02).
export function ReferralSheet({ open, onClose, communityId, productId }: { open: boolean; onClose: () => void; communityId?: string; productId?: string }) {
  const toast = useToast();
  const [data, setData] = useState<Mine | null>(null);
  const [failed, setFailed] = useState(false);
  const endpoint = productId ? `/api/products/${productId}/referrals/me` : `/api/communities/${communityId}/referrals/me`;

  useEffect(() => {
    if (!open) return;
    let off = false;
    apiFetch(endpoint)
      .then((r) => (r.ok ? r.json() : Promise.reject()))
      .then((d) => !off && setData(d))
      .catch(() => !off && setFailed(true));
    return () => {
      off = true;
    };
  }, [open, endpoint]);

  const name = data?.community?.name ?? data?.product?.title ?? "";
  const text = data ? (data.product ? `Check out ${name} on XOLDOUT` : `Join ${name} on XOLDOUT`) : "";
  async function copy() {
    if (!data?.link) return;
    try {
      await navigator.clipboard.writeText(data.link);
      toast.success("Link copied");
    } catch {
      toast.error("Couldn't copy. Press and hold the link to copy it.");
    }
  }
  async function nativeShare() {
    if (!data?.link) return;
    try {
      if (navigator.share) await navigator.share({ title: name, text, url: data.link });
      else await copy();
    } catch {
      // dismissed
    }
  }
  // Instagram has no web share link: copy it for a story or bio, or use the phone's share sheet.
  async function instagram() {
    if (!data?.link) return;
    if (typeof navigator.share === "function") return nativeShare();
    await copy();
    toast.success("Link copied. Paste it into your Instagram story or bio.");
  }

  const stat = (label: string, value: string | number) => (
    <div className="rounded-2xl border border-line bg-bg p-3">
      <p className="text-[11.5px] text-ink-3">{label}</p>
      <p className="mt-1 font-serif text-[22px] font-bold leading-none">{value}</p>
    </div>
  );
  const shareBtn = "flex-1 rounded-full border border-line px-3 py-2.5 text-center text-[13px] font-bold";

  return (
    <BottomSheet open={open} onClose={onClose} title="Refer & earn" height="half">
      <div className="flex flex-col gap-4 px-5 pb-2">
        {!data ? (
          <p className="py-8 text-center text-sm text-ink-3">{failed ? "Couldn't load your referrals. Try again." : "Loading…"}</p>
        ) : data.isOwner ? (
          <p className="py-6 text-center text-sm text-ink-3">
            {data.product
              ? "This is your product, so you can't earn referral commission on it. Track referrals from the product's edit page."
              : "This is your community, so you can't earn referral commission on it. Track referrals in the organizer dashboard."}
          </p>
        ) : !data.enabled && !data.history.length ? (
          <p className="py-6 text-center text-sm text-ink-3">{name} isn&apos;t running referrals right now.</p>
        ) : (
          <>
            {data.enabled && data.link ? (
              <>
                <p className="text-[14px] text-ink-2">
                  Share your link. When someone buys {data.product ? name : `any ${name} membership`} through it, you earn <b className="text-ink">{data.percent}%</b> of{" "}
                  {data.product ? "the price" : "what they pay"}, straight to your XOLDOUT wallet.
                </p>
                <div className="flex items-center gap-2 rounded-2xl border border-line bg-bg p-2 pl-4">
                  <span className="min-w-0 flex-1 truncate font-mono text-[13px]" title={data.link}>
                    {data.link}
                  </span>
                  <button type="button" onClick={copy} className="shrink-0 rounded-full bg-red px-4 py-2 text-[13px] font-bold text-white">
                    Copy
                  </button>
                </div>
                <div className="flex gap-2">
                  <a className={shareBtn} href={`https://wa.me/?text=${encodeURIComponent(`${text} ${data.link}`)}`} target="_blank" rel="noopener noreferrer">
                    WhatsApp
                  </a>
                  <a className={shareBtn} href={`https://twitter.com/intent/tweet?text=${encodeURIComponent(text)}&url=${encodeURIComponent(data.link)}`} target="_blank" rel="noopener noreferrer">
                    X
                  </a>
                  <button type="button" className={shareBtn} onClick={instagram}>
                    Instagram
                  </button>
                  <button type="button" className={shareBtn} onClick={nativeShare}>
                    More
                  </button>
                </div>
              </>
            ) : (
              <p className="rounded-2xl border border-line px-4 py-3 text-[13.5px] text-ink-3">Referrals are paused for {name}. Your history is below.</p>
            )}

            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
              {stat("Link visits", data.clicks)}
              {stat("People referred", data.peopleReferred)}
              {stat("Purchases", data.successfulPurchases)}
              {stat("Conversion", `${data.conversionPercent}%`)}
              {stat("Earned (completed)", naira(data.completedKobo))}
              {stat("Pending", naira(data.pendingKobo))}
            </div>
            {data.reversedKobo > 0 && <p className="text-[12px] text-ink-3">{naira(data.reversedKobo)} was reversed because a purchase was refunded.</p>}

            <div>
              <h3 className="mb-2 text-[12px] font-bold uppercase tracking-widest text-ink-3">History</h3>
              {data.history.length === 0 ? (
                <p className="text-sm text-ink-3">No one has used your link to check out yet.</p>
              ) : (
                <ul className="divide-y divide-line-soft rounded-2xl border border-line">
                  {data.history.map((h) => (
                    <li key={h.id} className="flex items-center justify-between gap-3 px-4 py-3 text-sm">
                      <span className="min-w-0">
                        <span className="block truncate font-semibold">
                          {h.buyer}
                          {h.plan ? ` · ${h.plan}` : ""}
                        </span>
                        <span className="block text-[12px] text-ink-3">
                          {new Date(h.date).toLocaleDateString("en-NG", { day: "numeric", month: "short", year: "numeric" })}
                          {h.amountKobo != null ? ` · ${naira(h.amountKobo)}` : ""}
                        </span>
                      </span>
                      <span className="shrink-0 text-right">
                        <span className="block font-bold">{h.status === "failed" || h.status === "abandoned" ? "—" : naira(h.commissionKobo)}</span>
                        <span className={`block text-[11.5px] ${STATUS[h.status].cls}`}>{STATUS[h.status].label}</span>
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </>
        )}
      </div>
    </BottomSheet>
  );
}

"use client";

import { useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";
import { useToast } from "@/components/ui/ToastProvider";

// The seller's referral switch and % for one music/beat/merch product, with
// how its referrers are doing (product referrals, 2026-12-02). On the
// product's edit page; saves on its own, separate from the listing's edit
// window. Loaded once when the page opens.

type Report = {
  settings: { enabled: boolean; percent: number };
  limits: { min: number; max: number };
  totals: { linkClicks: number; referrers: number; peopleReferred: number; successfulPurchases: number; completedKobo: number; pendingKobo: number; reversedKobo: number };
  topReferrers: { user: { displayName: string; handle: string }; clicks: number; successfulPurchases: number; completedKobo: number }[];
};

const naira = (kobo: number) => `₦${(kobo / 100).toLocaleString("en-NG", { maximumFractionDigits: 2 })}`;

export function ProductReferralSettings({ productId, priceKobo }: { productId: string; priceKobo: number }) {
  const toast = useToast();
  const [data, setData] = useState<Report | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [percent, setPercent] = useState("10");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let off = false;
    apiFetch(`/api/products/${productId}/referrals`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d: Report | null) => {
        if (off || !d) return;
        setData(d);
        setEnabled(d.settings.enabled);
        setPercent(String(d.settings.percent));
      })
      .catch(() => {});
    return () => {
      off = true;
    };
  }, [productId]);

  if (!data) return null;
  const pct = parseInt(percent, 10);
  const example = Number.isFinite(pct) && priceKobo > 0 ? Math.round((priceKobo * pct) / 100) : null;

  async function save() {
    if (!data) return;
    if (!Number.isFinite(pct) || pct < data.limits.min || pct > data.limits.max) return toast.error(`Set a commission between ${data.limits.min}% and ${data.limits.max}%.`);
    setSaving(true);
    try {
      const res = await apiFetch(`/api/products/${productId}/referrals`, { method: "PATCH", body: JSON.stringify({ enabled, percent: pct }) });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(typeof d.error === "string" ? d.error : "Couldn't save");
      toast.success(d.enabled ? `Referrals on · ${d.percent}% commission` : "Referrals turned off");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't save");
    } finally {
      setSaving(false);
    }
  }

  const t = data.totals;
  return (
    <section className="flex flex-col gap-3 rounded-2xl border border-line p-4">
      <div className="flex items-start justify-between gap-3">
        <span>
          <span className="block text-[15px] font-bold">Referrals</span>
          <span className="block text-xs text-ink-3">
            Let anyone on XOLDOUT share a link to this and earn a % of each sale it brings in. It comes out of your share, never the buyer&apos;s price.
          </span>
        </span>
        <input type="checkbox" aria-label="Referrals on" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} className="mt-1 h-5 w-5 shrink-0 accent-red" />
      </div>
      <label className="flex items-center gap-3 text-sm">
        Commission
        <span className="flex items-center rounded-xl border border-line bg-bg px-3">
          <input
            inputMode="numeric"
            aria-label="Referral commission percent"
            value={percent}
            onChange={(e) => setPercent(e.target.value.replace(/\D/g, "").slice(0, 2))}
            className="w-10 bg-transparent py-2 text-sm outline-none"
          />
          <span className="text-ink-3">%</span>
        </span>
        <span className="text-xs text-ink-3">
          {data.limits.min}–{data.limits.max}%{example != null ? ` · ${naira(example)} per sale at today's price` : ""}
        </span>
      </label>
      <button type="button" onClick={save} disabled={saving} className="self-start rounded-full border border-line px-4 py-2.5 text-sm font-bold disabled:opacity-50">
        {saving ? "Saving…" : "Save referral settings"}
      </button>

      {(t.linkClicks > 0 || t.peopleReferred > 0) && (
        <div className="mt-1 flex flex-col gap-2">
          <p className="text-xs text-ink-3">
            {t.referrers} sharing · {t.linkClicks} link visits · {t.successfulPurchases} sales · {naira(t.completedKobo)} paid to referrers
            {t.pendingKobo ? ` · ${naira(t.pendingKobo)} pending` : ""}
            {t.reversedKobo ? ` · ${naira(t.reversedKobo)} reversed` : ""}
          </p>
          {data.topReferrers.length > 0 && (
            <ul className="divide-y divide-line-soft rounded-xl border border-line">
              {data.topReferrers.slice(0, 10).map((r) => (
                <li key={r.user.handle} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
                  <span className="min-w-0 truncate">
                    {r.user.displayName} <span className="text-ink-3">@{r.user.handle}</span>
                  </span>
                  <span className="shrink-0 text-right text-xs text-ink-3">
                    {r.clicks} visits · {r.successfulPurchases} sales · {naira(r.completedKobo)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

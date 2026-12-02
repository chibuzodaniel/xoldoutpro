"use client";

import { useCallback, useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";
import { useToast } from "@/components/ui/ToastProvider";

// Organiser dashboard → Sales & referrals (2026-12-01): referral settings and
// the revenue split, every membership sale (who referred whom), sales by
// tier, commissions, top referrers, refunds and CSV exports. Loaded when the
// tab opens and after each action — never polled.

type Sale = {
  paymentId: string;
  date: string;
  buyer: { id: string; displayName: string; handle: string | null; email: string } | null;
  plan: string;
  amountKobo: number;
  kind: "purchase" | "renewal";
  status: "paid" | "refunded";
  referrer: { displayName: string; handle: string } | null;
  commissionKobo: number;
  referralStatus: string | null;
};
type Report = {
  isOwner: boolean;
  platformPercent: number;
  serviceFeePercent?: number | null;
  limits: { min: number; max: number };
  settings: { enabled: boolean; percent: number };
  totals: { sales: number; grossKobo: number; refunded: number; referredSales: number; linkClicks: number; referrers: number };
  commissions: { generatedKobo: number; completedKobo: number; pendingKobo: number; reversedKobo: number };
  byTier: { planId: string; name: string; priceKobo: number; archived: boolean; sales: number; grossKobo: number; referredSales: number; refunded: number }[];
  sales: Sale[];
  topReferrers: { user: { displayName: string; handle: string }; clicks: number; peopleReferred: number; successfulPurchases: number; conversionPercent: number; completedKobo: number; pendingKobo: number }[];
  plans: { id: string; name: string; priceKobo: number }[];
};

const naira = (kobo: number) => `₦${(kobo / 100).toLocaleString("en-NG", { maximumFractionDigits: 2 })}`;
const day = (iso: string) => new Date(iso).toLocaleDateString("en-NG", { day: "numeric", month: "short", year: "numeric" });

export function SalesReferrals({ communityId }: { communityId: string }) {
  const toast = useToast();
  const [data, setData] = useState<Report | null>(null);
  const [failed, setFailed] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [percent, setPercent] = useState("10");
  const [busy, setBusy] = useState<string | null>(null);
  const [filter, setFilter] = useState<"all" | "referred">("all");

  const load = useCallback(async () => {
    const res = await apiFetch(`/api/communities/${communityId}/sales`).catch(() => null);
    if (!res?.ok) return setFailed(true);
    const d: Report = await res.json();
    setData(d);
    setEnabled(d.settings.enabled);
    setPercent(String(d.settings.percent));
  }, [communityId]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one-time load
    load();
  }, [load]);

  async function saveSettings() {
    if (!data) return;
    const pct = parseInt(percent, 10);
    if (!Number.isFinite(pct) || pct < data.limits.min || pct > data.limits.max) return toast.error(`Set a commission between ${data.limits.min}% and ${data.limits.max}%.`);
    setBusy("settings");
    try {
      const res = await apiFetch(`/api/communities/${communityId}/referrals`, { method: "PATCH", body: JSON.stringify({ enabled, percent: pct }) });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(typeof d.error === "string" ? d.error : "Couldn't save");
      toast.success(d.enabled ? `Referrals on · ${d.percent}% commission` : "Referrals turned off");
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't save");
    } finally {
      setBusy(null);
    }
  }

  async function refund(s: Sale) {
    const who = s.buyer?.displayName ?? "this buyer";
    const msg = `Refund ${naira(s.amountKobo)} to ${who}?\n\nIt comes out of your wallet, ${s.referrer ? `${s.referrer.displayName}'s referral commission is taken back, ` : ""}and their ${s.plan} membership ends now. This can't be undone.`;
    if (!(await toast.confirm(msg, { confirmLabel: "Refund", destructive: true }))) return;
    setBusy(s.paymentId);
    try {
      const res = await apiFetch(`/api/communities/${communityId}/sales/${s.paymentId}/refund`, { method: "POST" });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(typeof d.error === "string" ? d.error : "Couldn't refund");
      toast.success(d.toWallet ? "Refunded to the buyer's XOLDOUT wallet" : "Refund sent to the buyer's payment method");
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't refund");
    } finally {
      setBusy(null);
    }
  }

  async function exportCsv(type: "sales" | "referrals") {
    setBusy(`export-${type}`);
    try {
      const res = await apiFetch(`/api/communities/${communityId}/sales/export?type=${type}`);
      if (!res.ok) throw new Error();
      const blob = await res.blob();
      const name = /filename="([^"]+)"/.exec(res.headers.get("Content-Disposition") ?? "")?.[1] ?? `${type}.csv`;
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      toast.error("Couldn't export. Try again.");
    } finally {
      setBusy(null);
    }
  }

  if (!data) return <p className="py-10 text-center text-sm text-ink-3">{failed ? "Couldn't load sales." : "Loading…"}</p>;

  const pctNum = Math.max(0, Math.min(data.limits.max, parseInt(percent, 10) || 0));
  const stat = (label: string, value: string | number, hint?: string) => (
    <div className="rounded-2xl border border-line bg-surface p-4">
      <p className="text-[12px] text-ink-3">{label}</p>
      <p className="mt-1 font-serif text-[24px] font-bold leading-none">{value}</p>
      {hint && <p className="mt-1 text-[11px] text-ink-3">{hint}</p>}
    </div>
  );
  const h3 = "mb-2 text-[12px] font-bold uppercase tracking-widest text-ink-3";
  const btn = "rounded-full border border-line px-3 py-1.5 text-[12px] font-bold disabled:opacity-40";
  const sales = filter === "referred" ? data.sales.filter((s) => s.referrer) : data.sales;

  return (
    <div className="flex flex-col gap-6">
      {/* Settings + revenue split */}
      <section className="flex flex-col gap-3 rounded-2xl border border-line p-4">
        <div className="flex items-start justify-between gap-3">
          <span>
            <span className="block font-semibold">Membership referrals</span>
            <span className="block text-xs text-ink-3">Any XOLDOUT user can share a link to your join page. When someone buys any membership through it, they earn your chosen % of what was paid, out of your share. Every tier is included.</span>
          </span>
          <input
            type="checkbox"
            aria-label="Referrals on"
            className="mt-1 h-5 w-5 shrink-0 accent-red"
            checked={enabled}
            disabled={!data.isOwner}
            onChange={(e) => setEnabled(e.target.checked)}
          />
        </div>
        <label className="flex items-center gap-3">
          <span className="text-sm">Referral commission</span>
          <span className="flex items-center rounded-xl border border-line bg-bg px-3">
            <input
              inputMode="numeric"
              aria-label="Referral commission percent"
              value={percent}
              disabled={!data.isOwner}
              onChange={(e) => setPercent(e.target.value.replace(/\D/g, "").slice(0, 2))}
              className="w-12 bg-transparent py-2 text-sm outline-none"
            />
            <span className="text-sm text-ink-3">%</span>
          </span>
          <span className="text-xs text-ink-3">
            {data.limits.min}–{data.limits.max}%
          </span>
        </label>

        {data.plans.length > 0 && (
          <div>
            <p className={h3}>Revenue split per membership</p>
            <div className="overflow-x-auto rounded-xl border border-line">
              <table className="w-full min-w-[440px] text-left text-[13px]">
                <thead className="text-ink-3">
                  <tr>
                    <th className="px-3 py-2 font-semibold">Tier</th>
                    <th className="px-3 py-2 font-semibold">Buyer pays</th>
                    <th className="px-3 py-2 font-semibold">XOLDOUT {data.serviceFeePercent ?? data.platformPercent}%</th>
                    <th className="px-3 py-2 font-semibold">Referrer {pctNum}%</th>
                    <th className="px-3 py-2 font-semibold">You (referred)</th>
                    <th className="px-3 py-2 font-semibold">You (direct)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line-soft">
                  {data.plans.map((p) => {
                    // Buyer Pays Fee: the member pays the fee on top and you keep the full price.
                    const bpf = data.serviceFeePercent != null;
                    const platform = Math.round((p.priceKobo * (data.serviceFeePercent ?? data.platformPercent)) / 100);
                    const buyerPays = bpf ? p.priceKobo + platform : p.priceKobo;
                    const yourShare = bpf ? p.priceKobo : p.priceKobo - platform;
                    const ref = Math.min(yourShare, Math.round((p.priceKobo * pctNum) / 100));
                    return (
                      <tr key={p.id}>
                        <td className="px-3 py-2 font-semibold">{p.name}</td>
                        <td className="px-3 py-2">{naira(buyerPays)}</td>
                        <td className="px-3 py-2">{naira(platform)}</td>
                        <td className="px-3 py-2">{enabled ? naira(ref) : "—"}</td>
                        <td className="px-3 py-2">{enabled ? naira(yourShare - ref) : "—"}</td>
                        <td className="px-3 py-2">{naira(yourShare)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <p className="mt-1.5 text-[11.5px] text-ink-3">
              {data.serviceFeePercent != null
                ? `You're on Buyer Pays Fee: members pay a ${data.serviceFeePercent}% service charge on top at checkout, and you keep 100% of the price (less any referral commission). `
                : ""}
              A change applies to checkouts started after you save. Renewals charged automatically don&apos;t pay referral commission.
            </p>
          </div>
        )}
        {data.isOwner ? (
          <button type="button" onClick={saveSettings} disabled={busy === "settings"} className="self-start rounded-full bg-red px-5 py-3 text-sm font-bold text-white disabled:opacity-50">
            {busy === "settings" ? "Saving…" : "Save referral settings"}
          </button>
        ) : (
          <p className="text-xs text-ink-3">Only the community&apos;s owner can change these.</p>
        )}
      </section>

      {/* Totals */}
      <div>
        <h3 className={h3}>Membership sales</h3>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          {stat("Sales", data.totals.sales, data.totals.refunded ? `${data.totals.refunded} refunded` : undefined)}
          {stat("Gross", naira(data.totals.grossKobo))}
          {stat("Referred sales", data.totals.referredSales, data.totals.sales ? `${Math.round((data.totals.referredSales / data.totals.sales) * 100)}% of sales` : undefined)}
          {stat("Link visits", data.totals.linkClicks, `${data.totals.referrers} people sharing`)}
        </div>
      </div>
      <div>
        <h3 className={h3}>Referral commissions</h3>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          {stat("Generated", naira(data.commissions.generatedKobo))}
          {stat("Paid to referrers", naira(data.commissions.completedKobo), "Credited to their wallets")}
          {stat("Pending", naira(data.commissions.pendingKobo), "Checkouts awaiting payment")}
          {stat("Reversed", naira(data.commissions.reversedKobo), "From refunds")}
        </div>
      </div>

      {/* By tier */}
      {data.byTier.length > 0 && (
        <div>
          <h3 className={h3}>Sales by tier</h3>
          <ul className="divide-y divide-line-soft rounded-2xl border border-line">
            {data.byTier.map((t) => (
              <li key={t.planId} className="flex items-center justify-between gap-3 px-4 py-3 text-sm">
                <span className="min-w-0">
                  <span className="block truncate font-semibold">
                    {t.name}
                    {t.archived ? <span className="font-normal text-ink-3"> · removed</span> : null}
                  </span>
                  <span className="block text-[12px] text-ink-3">
                    {t.referredSales} referred{t.refunded ? ` · ${t.refunded} refunded` : ""}
                  </span>
                </span>
                <span className="shrink-0 text-right">
                  <span className="block font-bold">{t.sales} sold</span>
                  <span className="block text-[12px] text-ink-3">{naira(t.grossKobo)}</span>
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Top referrers */}
      {data.topReferrers.length > 0 && (
        <div>
          <h3 className={h3}>Top referrers</h3>
          <ul className="divide-y divide-line-soft rounded-2xl border border-line">
            {data.topReferrers.map((r) => (
              <li key={r.user.handle} className="flex items-center justify-between gap-3 px-4 py-3 text-sm">
                <span className="min-w-0">
                  <span className="block truncate font-semibold">{r.user.displayName}</span>
                  <span className="block text-[12px] text-ink-3">
                    @{r.user.handle} · {r.clicks} visits · {r.peopleReferred} referred · {r.conversionPercent}% converted
                  </span>
                </span>
                <span className="shrink-0 text-right">
                  <span className="block font-bold">{r.successfulPurchases} sales</span>
                  <span className="block text-[12px] text-ink-3">
                    {naira(r.completedKobo)} earned{r.pendingKobo ? ` · ${naira(r.pendingKobo)} pending` : ""}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Sales list */}
      <div>
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-[12px] font-bold uppercase tracking-widest text-ink-3">All sales</h3>
          <span className="flex flex-wrap gap-1.5">
            <button type="button" className={`${btn} ${filter === "all" ? "border-red" : ""}`} onClick={() => setFilter("all")}>
              All
            </button>
            <button type="button" className={`${btn} ${filter === "referred" ? "border-red" : ""}`} onClick={() => setFilter("referred")}>
              Referred
            </button>
            <button type="button" className={btn} disabled={busy !== null} onClick={() => exportCsv("sales")}>
              {busy === "export-sales" ? "Exporting…" : "Export sales CSV"}
            </button>
            <button type="button" className={btn} disabled={busy !== null} onClick={() => exportCsv("referrals")}>
              {busy === "export-referrals" ? "Exporting…" : "Export referrals CSV"}
            </button>
          </span>
        </div>
        {sales.length === 0 ? (
          <p className="py-6 text-center text-sm text-ink-3">No membership sales yet.</p>
        ) : (
          <ul className="divide-y divide-line-soft rounded-2xl border border-line">
            {sales.map((s) => (
              <li key={s.paymentId} className="flex flex-wrap items-center gap-3 px-4 py-3 text-sm">
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-semibold">
                    {s.buyer?.displayName ?? "Unknown buyer"} · {s.plan}
                    {s.kind === "renewal" && <span className="font-normal text-ink-3"> · renewal</span>}
                  </span>
                  <span className="block truncate text-[12px] text-ink-3">
                    {day(s.date)}
                    {s.referrer ? ` · referred by ${s.referrer.displayName} (@${s.referrer.handle})${s.commissionKobo ? `, ${naira(s.commissionKobo)}` : ""}` : ""}
                  </span>
                </span>
                <span className="shrink-0 text-right">
                  <span className={`block font-bold ${s.status === "refunded" ? "text-ink-3 line-through" : ""}`}>{naira(s.amountKobo)}</span>
                  <span className={`block text-[11.5px] ${s.status === "refunded" ? "text-red-soft" : "text-ink-3"}`}>{s.status === "refunded" ? "Refunded" : "Paid"}</span>
                </span>
                {data.isOwner && s.status === "paid" && (
                  <button type="button" disabled={busy !== null} onClick={() => refund(s)} className={`${btn} text-red-soft`}>
                    {busy === s.paymentId ? "Refunding…" : "Refund"}
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

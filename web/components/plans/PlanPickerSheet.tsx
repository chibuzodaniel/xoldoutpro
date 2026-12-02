"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { apiFetch } from "@/lib/api";
import { useAuth } from "@/components/auth/AuthProvider";
import { useToast } from "@/components/ui/ToastProvider";

type Plan = "UNLIMITED" | "BUYER_PAYS_FEE" | "LIMITED";

type Props = {
  open: boolean;
  onClose: () => void;
  // Called once the switch actually lands (wallet-paid LIMITED or an
  // instant UNLIMITED/BUYER_PAYS_FEE switch) — not called for the Bachs
  // redirect case, since the plan hasn't changed yet when that happens.
  onChanged?: (plan: Plan) => void;
};

type Settings = {
  buyerPaysFeePercent: number;
  buyerPaysFeeUploadCap: number;
  limitedPlanFeeKobo: number;
  limitedPlanUploadCap: number;
  unlimitedCommissionPercent?: number;
};

// Shown until GET /api/me/plan answers (the same defaults the server falls back to).
const DEFAULTS: Settings = { buyerPaysFeePercent: 12, buyerPaysFeeUploadCap: 50, limitedPlanFeeKobo: 400_000, limitedPlanUploadCap: 100, unlimitedCommissionPercent: 12 };

const naira = (kobo: number) => `₦${(kobo / 100).toLocaleString("en-NG")}`;

// The three plans as the "Plan Details" design shows them (2026-12-02).
// "Buy Space" is the LIMITED plan: a flat fee buys upload space and the
// creator keeps 100%. Figures are the live, moderator-editable ones.
function plans(s: Settings) {
  const unlimited = s.unlimitedCommissionPercent ?? 12;
  return [
    {
      value: "BUYER_PAYS_FEE" as const,
      title: "Buyer Pays Fee",
      description: `Buyers will pay a ${s.buyerPaysFeePercent}% fee on all transactions, while you keep 100% of your sales.`,
      chips: [`${s.buyerPaysFeePercent}% fee on buyers`, "100% to you"],
      popular: true,
    },
    {
      value: "UNLIMITED" as const,
      title: "Unlimited",
      description: `Enjoy a flat ${unlimited}% platform fee on each transaction, with no limits.`,
      // "Unlimited transactions" wrapped onto a second line on phones (2026-12-02 screenshot).
      chips: [`${unlimited}% platform fee`, "Unlimited sales"],
      popular: false,
    },
    {
      value: "LIMITED" as const,
      title: "Buy Space",
      description: `Pay ${naira(s.limitedPlanFeeKobo)} for ${s.limitedPlanUploadCap} uploads of space and keep 100% of your earnings.`,
      chips: ["Buy space", "Keep 100%"],
      popular: false,
    },
  ];
}

const Check = () => (
  <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 shrink-0" aria-hidden>
    <circle cx="8" cy="8" r="8" fill="var(--red)" />
    <path d="M4.6 8.2l2.2 2.2 4.6-4.7" fill="none" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

// Red card with a crown: the "Plan Details" header mark.
const HeaderMark = () => (
  <svg viewBox="0 0 64 56" className="h-12 w-14 shrink-0" aria-hidden>
    <defs>
      <linearGradient id="pp-card" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stopColor="#ff3b30" />
        <stop offset="1" stopColor="#8c0604" />
      </linearGradient>
      <linearGradient id="pp-crown" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stopColor="#ffb26b" />
        <stop offset="1" stopColor="#e5560d" />
      </linearGradient>
    </defs>
    <rect x="4" y="16" width="44" height="30" rx="6" fill="#5a0402" transform="rotate(-10 26 31)" />
    <rect x="10" y="18" width="46" height="32" rx="6" fill="url(#pp-card)" stroke="#ff6b64" strokeWidth="1.2" transform="rotate(-8 33 34)" />
    <rect x="14" y="30" width="22" height="4" rx="2" fill="#fff" opacity=".85" transform="rotate(-8 33 34)" />
    <rect x="14" y="38" width="12" height="3" rx="1.5" fill="#fff" opacity=".55" transform="rotate(-8 33 34)" />
    <path d="M40 14l3-9 5 6 5-6 3 9z" fill="url(#pp-crown)" />
  </svg>
);

// Controlled sheet, same shape as GatewayPickerSheet — parent owns `open`,
// this only reports selections back. Reused from the publish-flow gate
// (forced first choice, or "Plan: X · Switch" even when already set) and
// from the profile "Creator plan" row. Redesigned 2026-12-02 ("Plan Details"):
// tap a plan to select it, then Choose Plan. Loads the live fees once when
// opened, never polled.
export function PlanPickerSheet({ open, onClose, onChanged }: Props) {
  const { appUser, refreshAppUser } = useAuth();
  const toast = useToast();
  const router = useRouter();
  const current = (appUser?.creatorPlan ?? null) as Plan | null;
  const [settings, setSettings] = useState<Settings>(DEFAULTS);
  const [selected, setSelected] = useState<Plan>(current ?? "BUYER_PAYS_FEE");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- start each opening on the creator's current plan
    setSelected(current ?? "BUYER_PAYS_FEE");
    let off = false;
    apiFetch("/api/me/plan")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => !off && d?.settings && setSettings({ ...DEFAULTS, ...d.settings }))
      .catch(() => {});
    return () => {
      off = true;
    };
  }, [open, current]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !busy && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, busy, onClose]);

  const options = plans(settings);
  const keeping = selected === current && selected !== "LIMITED";

  async function choose() {
    if (keeping) return onClose();
    setBusy(true);
    try {
      const res = await apiFetch("/api/me/plan", { method: "POST", body: JSON.stringify({ plan: selected }) });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(typeof data.error === "string" ? data.error : "Could not update your plan");
      }
      const data: { mode: "instant" | "wallet" | "bachs"; checkoutUrl?: string } = await res.json();
      if (data.mode === "bachs" && data.checkoutUrl) {
        router.push(data.checkoutUrl);
        return;
      }
      await refreshAppUser();
      toast.success(selected === "LIMITED" ? "Buy Space activated." : `Switched to ${options.find((o) => o.value === selected)?.title}.`);
      onChanged?.(selected);
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Something went wrong");
    } finally {
      setBusy(false);
    }
  }

  const cta = busy
    ? "Please wait…"
    : keeping
      ? "Keep this plan"
      : selected === "LIMITED"
        ? `Choose Plan · ${naira(settings.limitedPlanFeeKobo)}`
        : "Choose Plan";

  return (
    <div
      className={`fixed inset-0 z-50 flex items-end justify-center transition-colors duration-300 ${open ? "bg-black/70" : "pointer-events-none bg-black/0"}`}
      onClick={() => !busy && onClose()}
      aria-hidden={!open}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="plan-details-title"
        className={`relative mx-2.5 mb-[calc(env(safe-area-inset-bottom)+10px)] flex max-h-[88dvh] w-full max-w-md flex-col overflow-y-auto rounded-[26px] border border-line bg-gradient-to-b from-[#161616] to-[#0a0a0a] px-3.5 pt-3 pb-3.5 shadow-[0_30px_80px_rgba(0,0,0,.7)] transition-transform duration-300 ease-out ${
          open ? "translate-y-0" : "translate-y-[110%]"
        }`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mx-auto h-1 w-10 shrink-0 rounded-full bg-line-strong" aria-hidden />
        <button
          type="button"
          onClick={onClose}
          disabled={busy}
          aria-label="Close"
          className="absolute right-3.5 top-3.5 flex h-9 w-9 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/15"
        >
          <svg viewBox="0 0 24 24" className="h-4.5 w-4.5" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden>
            <path d="M6 6l12 12M18 6L6 18" strokeLinecap="round" />
          </svg>
        </button>

        <div className="mt-2 flex items-center gap-2.5 pr-11">
          <HeaderMark />
          <div className="min-w-0">
            <h2 id="plan-details-title" className="text-[22px] font-extrabold leading-tight tracking-tight">
              Plan Details
            </h2>
            <p className="mt-0.5 text-[12.5px] leading-snug text-ink-2">Choose a plan that fits your business goals on XOLDOUT.</p>
          </div>
        </div>

        <div role="radiogroup" aria-label="Creator plans" className="mt-4 flex flex-col gap-2.5">
          {options.map((opt, i) => {
            const on = selected === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={on}
                disabled={busy}
                onClick={() => setSelected(opt.value)}
                className={`relative flex items-start gap-2.5 rounded-2xl border px-3 py-3 text-left transition-all duration-150 disabled:opacity-60 ${
                  on
                    ? "border-red bg-gradient-to-r from-red/25 via-red/10 to-transparent shadow-[0_0_0_1px_rgba(229,20,13,.35),0_8px_30px_rgba(229,20,13,.18)]"
                    : "border-line bg-white/[0.02] hover:border-line-strong"
                }`}
              >
                {opt.popular && (
                  <span className="absolute -top-2.5 right-3 rounded-full bg-red px-2.5 py-0.5 text-[10.5px] font-bold text-white shadow-[0_4px_14px_rgba(229,20,13,.45)]">
                    Most Popular
                  </span>
                )}
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-[#ff3b30] to-[#a80a06] text-[16px] font-extrabold text-white">
                  {i + 1}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5">
                    <span className="text-[16px] font-bold leading-tight">{opt.title}</span>
                    {current === opt.value && <span className="rounded-full border border-line px-1.5 py-px text-[9px] font-bold tracking-wide text-ink-2">CURRENT</span>}
                  </span>
                  <span className="mt-0.5 block text-[12px] leading-[1.35] text-ink-2">{opt.description}</span>
                  {/* The two points sit on one line, split by a thin bar, as in the design. */}
                  <span className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-ink-2">
                    {opt.chips.map((c, ci) => (
                      <span key={c} className="flex items-center gap-2 whitespace-nowrap">
                        {ci > 0 && <span className="h-3 w-px bg-line-strong" aria-hidden />}
                        <span className="flex items-center gap-1">
                          <Check />
                          {c}
                        </span>
                      </span>
                    ))}
                  </span>
                </span>
                <span
                  className={`mt-2 h-5 w-5 shrink-0 rounded-full border-2 ${on ? "border-red bg-red shadow-[inset_0_0_0_3px_#160a0a]" : "border-ink-3"}`}
                  aria-hidden
                />
              </button>
            );
          })}
        </div>

        <button
          type="button"
          onClick={choose}
          disabled={busy}
          className="mt-3.5 w-full shrink-0 rounded-full bg-gradient-to-b from-[#ff2a1f] to-[#d40f08] px-5 py-3.5 text-[16px] font-bold text-white shadow-[0_10px_30px_rgba(229,20,13,.3)] disabled:opacity-60"
        >
          {cta}
        </button>
        <p className="mt-1.5 text-center text-[11px] text-ink-3">You can switch plans any time.</p>
      </div>
    </div>
  );
}

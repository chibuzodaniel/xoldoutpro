"use client";

import { useEffect } from "react";
import { ToastContainer, Zoom, toast, type ToastOptions } from "react-toastify";
import "react-toastify/dist/ReactToastify.css";

// react-toastify replaces the hand-rolled toast stack this file used to
// implement directly (stacking, auto-dismiss, click-to-dismiss, slide
// animation all come from the library now); app/globals.css's
// `.Toastify__toast` overrides restyle its default look to this app's dark
// surface + red/green accents. Same icons and 4s duration as before, for
// visual parity with the toasts this replaced.
const ICONS = {
  success: (
    <svg viewBox="0 0 24 24" className="h-4 w-4 shrink-0" fill="none" stroke="currentColor" strokeWidth="2">
      <circle cx="12" cy="12" r="9" />
      <path d="M9 12l2 2 4-4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  error: (
    <svg viewBox="0 0 24 24" className="h-4 w-4 shrink-0" fill="none" stroke="currentColor" strokeWidth="2">
      <circle cx="12" cy="12" r="9" />
      <path d="M12 8v5M12 16h.01" strokeLinecap="round" />
    </svg>
  ),
};

// A countdown bar shows when it will go (explicit ask, 2026-11-13), so nobody
// feels they need to tap it; touching or hovering pauses it.
const BASE_OPTIONS: ToastOptions = {
  autoClose: 4000,
  hideProgressBar: false,
  pauseOnHover: true,
  closeButton: false,
};

// Kept as a hook — rather than every call site importing `toast` from
// react-toastify directly — purely so the nine existing `useToast()` call
// sites needed zero changes when this swapped from a hand-rolled
// context-based implementation to react-toastify underneath.
export type LiveSummaryToast = {
  peakViewers: number;
  giftsXg: number;
  giftsCount: number;
  paidAccessXg: number;
  paidRequestsXg: number;
};

function LiveSummaryContent({ summary }: { summary: LiveSummaryToast }) {
  const rows: [string, string][] = [
    ["Peak viewers", summary.peakViewers.toLocaleString("en-NG")],
    ["Gifts", `${summary.giftsXg.toLocaleString("en-NG")} XG (${summary.giftsCount})`],
    ["Paid access", `${summary.paidAccessXg.toLocaleString("en-NG")} XG`],
    ["Paid requests", `${summary.paidRequestsXg.toLocaleString("en-NG")} XG`],
  ];
  return (
    <div className="w-full">
      <p className="mb-1.5 text-[14px] font-semibold">Live ended</p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-0.5 text-[12px]">
        {rows.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-ink-3">{label}</dt>
            <dd className="text-right font-semibold tabular-nums text-ink">{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

export type ConfirmOptions = {
  confirmLabel?: string;
  cancelLabel?: string;
  // Red confirm button — for deletes and anything else that cannot be undone.
  destructive?: boolean;
};

function ConfirmContent({
  message,
  options,
  onAnswer,
}: {
  message: string;
  options: ConfirmOptions;
  onAnswer: (ok: boolean) => void;
}) {
  return (
    <div className="w-full">
      <p className="mb-3 whitespace-pre-line text-[14px] leading-snug text-white">{message}</p>
      <div className="flex justify-end gap-2">
        <button
          type="button"
          onClick={() => onAnswer(false)}
          className="rounded-full border border-line px-3.5 py-1.5 text-[13px] font-semibold text-ink"
        >
          {options.cancelLabel ?? "Cancel"}
        </button>
        <button
          type="button"
          autoFocus
          onClick={() => onAnswer(true)}
          className={`rounded-full px-3.5 py-1.5 text-[13px] font-semibold text-white ${options.destructive ? "bg-red" : "bg-green"}`}
        >
          {options.confirmLabel ?? "Confirm"}
        </button>
      </div>
    </div>
  );
}

// "You're leaving XOLDOUT" toast (explicit ask, 2026-11-12): logo, where
// they're going, Continue / Stay. Closes itself after a few seconds (= Stay).
function LeaveContent({ site, onAnswer }: { site: string; onAnswer: (ok: boolean) => void }) {
  return (
    <div className="flex w-full items-start gap-3">
      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-black ring-1 ring-red">
        {/* eslint-disable-next-line @next/next/no-img-element -- static logo */}
        <img src="/xoldout-icon-transparent.png" alt="" className="h-6 w-6" />
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-[15px] font-bold text-ink">Leaving XOLDOUT</p>
        <p className="mt-0.5 break-words text-[13px] leading-snug text-ink-2">
          You&apos;re going to <b className="text-ink">{site}</b>. XOLDOUT isn&apos;t responsible for other sites.
        </p>
        <div className="mt-2.5 flex gap-2">
          <button type="button" autoFocus onClick={() => onAnswer(true)} className="rounded-full bg-red px-4 py-1.5 text-[13px] font-bold text-white">
            Continue
          </button>
          <button type="button" onClick={() => onAnswer(false)} className="rounded-full border border-line px-4 py-1.5 text-[13px] font-semibold text-ink">
            Stay
          </button>
        </div>
      </div>
    </div>
  );
}

export function useToast() {
  return {
    error: (message: string) => toast.error(message, { ...BASE_OPTIONS, icon: ICONS.error }),
    success: (message: string) => toast.success(message, { ...BASE_OPTIONS, icon: ICONS.success }),
    // End-of-Live stats (app/(app)/live/[id]/broadcast/page.tsx) — longer
    // than the 4s default and dismissable, since there's more to read. The
    // container lives in the root layout, so it survives the redirect away
    // from the broadcast page.
    // Explicit ask, 2026-10-04: "whenever the website is trying to
    // communicate to a user it should use the react toast" — this replaces
    // every native window.confirm(). Resolves true only on the confirm
    // button; Cancel, or the toast being dismissed any other way, is false.
    // No auto-close; a tap outside it closes it as Cancel (ToastProvider).
    confirm: (message: string, options: ConfirmOptions = {}) =>
      new Promise<boolean>((resolve) => {
        let settled = false;
        const answer = (ok: boolean) => {
          if (settled) return;
          settled = true;
          resolve(ok);
          toast.dismiss(id);
        };
        const id = toast(<ConfirmContent message={message} options={options} onAnswer={answer} />, {
          className: "xo-blocking-toast",
          autoClose: false,
          closeOnClick: false,
          draggable: false,
          closeButton: false,
          hideProgressBar: true,
          icon: false,
          onClose: () => answer(false),
        });
      }),
    // Resolves true on Continue; Stay, closing or the timer running out is false.
    leaving: (site: string) =>
      new Promise<boolean>((resolve) => {
        let settled = false;
        const answer = (ok: boolean) => {
          if (settled) return;
          settled = true;
          resolve(ok);
          toast.dismiss(id);
        };
        toast.dismiss("leaving-xoldout");
        const id = toast(<LeaveContent site={site} onAnswer={answer} />, {
          toastId: "leaving-xoldout",
          className: "xo-blocking-toast",
          autoClose: 8000,
          closeOnClick: false,
          draggable: true,
          closeButton: true,
          hideProgressBar: false,
          pauseOnHover: true,
          icon: false,
          onClose: () => answer(false),
        });
      }),
    liveSummary: (summary: LiveSummaryToast) =>
      toast.success(<LiveSummaryContent summary={summary} />, { ...BASE_OPTIONS, icon: ICONS.success, autoClose: 9000, closeButton: true }),
  };
}

export function ToastProvider({ children }: { children: React.ReactNode }) {
  // Tapping anywhere outside a toast closes it (explicit ask, 2026-12-01) so
  // nobody has to wait out the timer to carry on. For confirm / "Leaving
  // XOLDOUT" that counts as Cancel / Stay (their onClose answers false).
  // Plain toasts let the tap through to the page; blocking ones absorb it.
  useEffect(() => {
    function onPointerDown(e: PointerEvent) {
      if (!document.querySelector(".Toastify__toast")) return;
      if (e.target instanceof Element && e.target.closest(".Toastify__toast-container")) return;
      toast.dismiss();
    }
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, []);

  return (
    <>
      {children}
      {/* Every toast centred over a dimmed page (globals.css, 2026-11-12). */}
      <ToastContainer position="top-center" transition={Zoom} />
    </>
  );
}

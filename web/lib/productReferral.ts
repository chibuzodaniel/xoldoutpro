"use client";

// Product referral links in the browser (2026-12-02, music/beats/merch —
// lib/commerce/productReferrals.ts on the server). A ?ref=<code> link is
// remembered on this device for 30 days per product, so it still counts if the
// buyer signs in, or adds the item to the cart and checks out later. The
// server decides whether it's eligible; this only carries it.

const TTL_MS = 30 * 24 * 60 * 60 * 1000;
const key = (productId: string) => `xo:pref:${productId}`;

/** Reads ?ref= for this product page, remembers it, and counts the visit once per browser session. */
export function captureProductReferral(productId: string) {
  if (typeof window === "undefined") return;
  const code = new URLSearchParams(window.location.search).get("ref")?.trim();
  if (!code) return;
  try {
    localStorage.setItem(key(productId), JSON.stringify({ code, at: Date.now() }));
  } catch {
    // storage blocked: the code is still in the address for this visit
  }
  let count = true;
  try {
    const seen = `xo:prefseen:${code}`;
    count = !sessionStorage.getItem(seen);
    sessionStorage.setItem(seen, "1");
  } catch {
    // ignore
  }
  if (!count) return;
  void fetch(`/api/products/${productId}/referrals/click`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, count: true }),
  })
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => {
      // Not a live link for this product: forget it.
      if (d && !d.referrer) forgetProductReferral(productId);
    })
    .catch(() => {});
}

/** The referral code to send with a purchase of this product, if any. */
export function productReferralCode(productId: string): string | undefined {
  if (typeof window === "undefined") return undefined;
  const fromUrl = new URLSearchParams(window.location.search).get("ref")?.trim();
  if (fromUrl && window.location.pathname.endsWith(`/${productId}`)) return fromUrl;
  try {
    const saved = JSON.parse(localStorage.getItem(key(productId)) ?? "null") as { code?: string; at?: number } | null;
    if (saved?.code && saved.at && Date.now() - saved.at < TTL_MS) return saved.code;
  } catch {
    // ignore
  }
  return undefined;
}

export function forgetProductReferral(productId: string) {
  try {
    localStorage.removeItem(key(productId));
  } catch {
    // ignore
  }
}

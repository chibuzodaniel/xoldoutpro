import { db } from "@/lib/db";

// Product referrals (explicit ask, 2026-12-02): "every product uploader can
// enable referrals or affiliate marketing for their products". Music, beats
// and merch, switched on per product by the seller (Product.referralsEnabled
// + referralPercent). Event tickets use the existing EventPromoter programme
// (with Event.promoterAutoApprove for open links); memberships have their own
// (lib/communities/referrals.ts).
//
// Not a separate engine: a referred order carries productReferrerId and its
// commission in Order.promoterCommissionKobo, and lib/commerce/confirmPayment.ts
// passes it to recordSale's existing promoter split — PROMOTER_FEE from the
// seller's net, PROMOTER_CREDIT to the referrer, reversed by recordRefund.
// One referrer per order; never the buyer or the seller; nothing on free or
// failed orders (only a confirmed payment runs recordSale).

export const REFERRAL_PRODUCT_TYPES = new Set(["RELEASE", "BEAT", "MERCH"]);
export const MIN_PRODUCT_REFERRAL_PERCENT = 1;
export const MAX_PRODUCT_REFERRAL_PERCENT = 50;

/** The referrer behind a code if it may earn on this buyer's purchase of this product. */
export async function resolveProductReferrer(args: { productId: string; code: string | null | undefined; buyerId: string }) {
  if (!args.code) return null;
  const referrer = await db.productReferrer.findUnique({
    where: { code: args.code },
    select: { id: true, userId: true, productId: true, product: { select: { creatorId: true, referralsEnabled: true, referralPercent: true, type: true, status: true } } },
  });
  if (!referrer || referrer.productId !== args.productId) return null;
  const p = referrer.product;
  if (!p.referralsEnabled || p.status !== "PUBLISHED" || !REFERRAL_PRODUCT_TYPES.has(p.type)) return null;
  if (referrer.userId === args.buyerId || referrer.userId === p.creatorId) return null;
  return { id: referrer.id, userId: referrer.userId, percent: p.referralPercent };
}

/**
 * The referrer's commission on one order line: the % of the item price
 * actually paid (unit price × quantity) — never on shipping, a Buyer Pays
 * Fee service charge or a tip. recordSale also caps it at the seller's net.
 */
export function productReferralCommission(itemSubtotalKobo: number, percent: number) {
  return Math.max(0, Math.round((itemSubtotalKobo * percent) / 100));
}

/** The signed-in user's link for a product, made the first time they ask. */
export async function ensureProductReferrer(productId: string, userId: string) {
  return db.productReferrer.upsert({
    where: { productId_userId: { productId, userId } },
    create: { productId, userId },
    update: {},
    select: { id: true, code: true, clickCount: true },
  });
}

type RefOrder = { id: string; status: string; buyerId: string; createdAt: Date; promoterCommissionKobo: number | null; productReferrerId: string | null };

/**
 * Earnings for a set of referral orders, from the ledger itself: each
 * order's PROMOTER_CREDIT to that referrer plus any refund clawback written
 * against the same (order, user) — exact, not recomputed.
 */
async function earningsByOrder(orders: RefOrder[], referrerUserIds: Map<string, string>) {
  const ids = orders.map((o) => o.id);
  if (!ids.length) return new Map<string, { creditKobo: number; reversedKobo: number }>();
  const rows = await db.walletLedgerEntry.findMany({
    where: { orderId: { in: ids }, kind: { in: ["PROMOTER_CREDIT", "REFUND_DEBIT"] } },
    select: { orderId: true, userId: true, kind: true, amountKobo: true },
  });
  const out = new Map<string, { creditKobo: number; reversedKobo: number }>();
  for (const o of orders) {
    const who = o.productReferrerId ? referrerUserIds.get(o.productReferrerId) : undefined;
    const mine = rows.filter((r) => r.orderId === o.id && r.userId === who);
    out.set(o.id, {
      creditKobo: mine.filter((r) => r.kind === "PROMOTER_CREDIT").reduce((s, r) => s + r.amountKobo, 0),
      reversedKobo: -mine.filter((r) => r.kind === "REFUND_DEBIT").reduce((s, r) => s + r.amountKobo, 0),
    });
  }
  return out;
}

function summarize(orders: RefOrder[], earnings: Map<string, { creditKobo: number; reversedKobo: number }>) {
  const paid = orders.filter((o) => o.status === "PAID" || o.status === "REFUNDED");
  const pendingWindow = Date.now() - 2 * 60 * 60 * 1000;
  const pending = orders.filter((o) => o.status === "PENDING" && o.createdAt.getTime() > pendingWindow);
  const people = new Set(orders.map((o) => o.buyerId)).size;
  const buyers = new Set(paid.map((o) => o.buyerId)).size;
  let earned = 0;
  let reversed = 0;
  for (const o of paid) {
    const e = earnings.get(o.id);
    earned += e?.creditKobo ?? 0;
    reversed += e?.reversedKobo ?? 0;
  }
  return {
    peopleReferred: people,
    successfulPurchases: paid.length,
    conversionPercent: people ? Math.round((buyers / people) * 100) : 0,
    completedKobo: earned - reversed,
    reversedKobo: reversed,
    pendingKobo: pending.reduce((s, o) => s + (o.promoterCommissionKobo ?? 0), 0),
  };
}

/** One user's referral dashboard for one product. */
export async function getMyProductReferrals(productId: string, userId: string) {
  const referrer = await db.productReferrer.findUnique({ where: { productId_userId: { productId, userId } }, select: { id: true, code: true, clickCount: true } });
  if (!referrer) return { code: null, clicks: 0, ...summarize([], new Map()), history: [] };
  const orders = await db.order.findMany({
    where: { productReferrerId: referrer.id },
    orderBy: { createdAt: "desc" },
    take: 200,
    select: { id: true, status: true, buyerId: true, createdAt: true, promoterCommissionKobo: true, productReferrerId: true, buyer: { select: { displayName: true } } },
  });
  const earnings = await earningsByOrder(orders, new Map([[referrer.id, userId]]));
  return {
    code: referrer.code,
    clicks: referrer.clickCount,
    ...summarize(orders, earnings),
    history: orders.map((o) => {
      const e = earnings.get(o.id);
      const status = o.status === "PAID" ? (e && e.reversedKobo > 0 ? "reversed" : "credited") : o.status === "REFUNDED" ? "reversed" : o.status === "FAILED" ? "failed" : o.createdAt.getTime() > Date.now() - 2 * 60 * 60 * 1000 ? "pending" : "abandoned";
      return {
        id: o.id,
        date: o.createdAt.toISOString(),
        buyer: o.buyer.displayName.split(" ")[0],
        commissionKobo: status === "credited" || status === "reversed" ? (e?.creditKobo ?? 0) : (o.promoterCommissionKobo ?? 0),
        status,
      };
    }),
  };
}

/** The seller's view: settings, totals and who is selling for them. */
export async function getProductReferralReport(productId: string) {
  const [product, referrers] = await Promise.all([
    db.product.findUnique({ where: { id: productId }, select: { referralsEnabled: true, referralPercent: true } }),
    db.productReferrer.findMany({ where: { productId }, select: { id: true, userId: true, clickCount: true, user: { select: { displayName: true, handle: true } } } }),
  ]);
  if (!product) return null;
  const orders = referrers.length
    ? await db.order.findMany({
        where: { productReferrerId: { in: referrers.map((r) => r.id) } },
        select: { id: true, status: true, buyerId: true, createdAt: true, promoterCommissionKobo: true, productReferrerId: true },
      })
    : [];
  const earnings = await earningsByOrder(orders, new Map(referrers.map((r) => [r.id, r.userId])));
  const top = referrers
    .map((r) => ({ user: r.user, clicks: r.clickCount, ...summarize(orders.filter((o) => o.productReferrerId === r.id), earnings) }))
    .filter((r) => r.clicks > 0 || r.peopleReferred > 0)
    .sort((a, b) => b.successfulPurchases - a.successfulPurchases || b.completedKobo - a.completedKobo || b.clicks - a.clicks)
    .slice(0, 50);
  return {
    settings: { enabled: product.referralsEnabled, percent: product.referralPercent },
    totals: { linkClicks: referrers.reduce((s, r) => s + r.clickCount, 0), referrers: referrers.length, ...summarize(orders, earnings) },
    topReferrers: top,
  };
}

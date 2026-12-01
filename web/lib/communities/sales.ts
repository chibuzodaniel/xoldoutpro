import { db } from "@/lib/db";
import { referralStatusLabel, summarizeReferrals, type ReferralStatusLabel } from "@/lib/communities/referrals";

// Membership sales + referral reporting for a community's organiser
// dashboard and its CSV exports (2026-12-01). A fixed handful of queries per
// load (no per-row lookups), loaded only when the Sales tab is opened.

const MAX_ROWS = 2000;

export type SaleRow = {
  paymentId: string;
  date: string;
  buyer: { id: string; displayName: string; handle: string | null; email: string } | null;
  planId: string | null;
  plan: string;
  amountKobo: number;
  kind: "purchase" | "renewal";
  status: "paid" | "refunded";
  refundedAt: string | null;
  reference: string | null;
  referrer: { id: string; displayName: string; handle: string } | null;
  commissionKobo: number;
  referralStatus: ReferralStatusLabel | null;
};

export async function getCommunitySales(groupId: string) {
  const [group, payments, plans, referrals, referrers] = await Promise.all([
    db.fanbaseGroup.findUnique({ where: { id: groupId }, select: { name: true, referralsEnabled: true, referralPercent: true, creatorId: true } }),
    db.payment.findMany({
      where: { membershipGroupId: groupId, status: "SUCCESSFUL" },
      orderBy: { createdAt: "desc" },
      take: MAX_ROWS,
      select: { id: true, amountKobo: true, createdAt: true, webhookReceivedAt: true, refundedAt: true, membershipUserId: true, membershipPlanId: true, providerTransactionId: true, rawPayload: true },
    }),
    db.membershipPlan.findMany({ where: { groupId }, select: { id: true, name: true, priceKobo: true, cycle: true, archivedAt: true, order: true }, orderBy: [{ order: "asc" }, { createdAt: "asc" }] }),
    db.membershipReferral.findMany({
      where: { groupId },
      orderBy: { createdAt: "desc" },
      take: MAX_ROWS * 2,
      select: { id: true, paymentId: true, referrerUserId: true, buyerId: true, planName: true, amountKobo: true, sharePercent: true, commissionKobo: true, status: true, createdAt: true, creditedAt: true, reversedAt: true },
    }),
    db.communityReferrer.findMany({ where: { groupId }, select: { userId: true, clickCount: true, user: { select: { id: true, displayName: true, handle: true } } } }),
  ]);
  if (!group) return null;

  const userIds = [...new Set([...payments.map((p) => p.membershipUserId), ...referrals.map((r) => r.buyerId)].filter((x): x is string => Boolean(x)))];
  const users = userIds.length
    ? await db.user.findMany({ where: { id: { in: userIds } }, select: { id: true, displayName: true, handle: true, email: true, pendingGuestAt: true } })
    : [];
  const userById = new Map(users.map((u) => [u.id, u]));
  const planById = new Map(plans.map((p) => [p.id, p]));
  const referralByPayment = new Map(referrals.map((r) => [r.paymentId, r]));
  const referrerByUser = new Map(referrers.map((r) => [r.userId, r]));
  const now = Date.now();

  const sales: SaleRow[] = payments.map((p) => {
    const u = p.membershipUserId ? userById.get(p.membershipUserId) : null;
    const ref = referralByPayment.get(p.id);
    const refUser = ref ? referrerByUser.get(ref.referrerUserId)?.user : null;
    const automatic = Boolean(p.rawPayload && typeof p.rawPayload === "object" && "automaticRenewal" in (p.rawPayload as object));
    return {
      paymentId: p.id,
      date: (p.webhookReceivedAt ?? p.createdAt).toISOString(),
      buyer: u ? { id: u.id, displayName: u.displayName, handle: u.pendingGuestAt ? null : u.handle, email: u.email } : null,
      planId: p.membershipPlanId,
      plan: (p.membershipPlanId && planById.get(p.membershipPlanId)?.name) || ref?.planName || "Membership",
      amountKobo: p.amountKobo,
      kind: automatic ? "renewal" : "purchase",
      status: p.refundedAt ? "refunded" : "paid",
      refundedAt: p.refundedAt?.toISOString() ?? null,
      reference: p.providerTransactionId,
      referrer: refUser ? { id: refUser.id, displayName: refUser.displayName, handle: refUser.handle } : null,
      commissionKobo: ref && (ref.status === "CREDITED" || ref.status === "REVERSED") ? ref.commissionKobo : 0,
      referralStatus: ref ? referralStatusLabel(ref, now) : null,
    };
  });

  const paid = sales.filter((s) => s.status === "paid");
  const byTier = plans.map((pl) => {
    const rows = sales.filter((s) => s.planId === pl.id);
    const live = rows.filter((s) => s.status === "paid");
    return {
      planId: pl.id,
      name: pl.name,
      priceKobo: pl.priceKobo,
      archived: Boolean(pl.archivedAt),
      sales: live.length,
      grossKobo: live.reduce((s, r) => s + r.amountKobo, 0),
      referredSales: live.filter((r) => r.referrer).length,
      refunded: rows.length - live.length,
    };
  });

  const referralTotals = summarizeReferrals(referrals, now);
  const byReferrer = new Map<string, typeof referrals>();
  for (const r of referrals) byReferrer.set(r.referrerUserId, [...(byReferrer.get(r.referrerUserId) ?? []), r]);
  const topReferrers = referrers
    .map((rf) => {
      const s = summarizeReferrals(byReferrer.get(rf.userId) ?? [], now);
      return { user: rf.user, clicks: rf.clickCount, ...s };
    })
    .filter((r) => r.clicks > 0 || r.checkoutsStarted > 0)
    .sort((a, b) => b.successfulPurchases - a.successfulPurchases || b.completedKobo - a.completedKobo || b.clicks - a.clicks)
    .slice(0, 50);

  const referralHistory = referrals.slice(0, 300).map((r) => {
    const buyer = userById.get(r.buyerId);
    const referrer = referrerByUser.get(r.referrerUserId)?.user;
    return {
      id: r.id,
      date: r.createdAt.toISOString(),
      referrer: referrer ? { displayName: referrer.displayName, handle: referrer.handle } : null,
      buyer: buyer ? { displayName: buyer.displayName, email: buyer.email } : null,
      plan: r.planName,
      amountKobo: r.amountKobo,
      sharePercent: r.sharePercent,
      commissionKobo: r.commissionKobo,
      status: referralStatusLabel(r, now),
    };
  });

  return {
    community: { name: group.name, ownerId: group.creatorId },
    settings: { enabled: group.referralsEnabled, percent: group.referralPercent },
    totals: {
      sales: paid.length,
      grossKobo: paid.reduce((s, r) => s + r.amountKobo, 0),
      refunded: sales.length - paid.length,
      referredSales: paid.filter((s) => s.referrer).length,
      linkClicks: referrers.reduce((s, r) => s + r.clickCount, 0),
      referrers: referrers.length,
    },
    commissions: {
      generatedKobo: referralTotals.completedKobo + referralTotals.reversedKobo,
      completedKobo: referralTotals.completedKobo,
      pendingKobo: referralTotals.pendingKobo,
      reversedKobo: referralTotals.reversedKobo,
    },
    byTier,
    sales,
    topReferrers,
    referralHistory,
    plans: plans.filter((p) => !p.archivedAt && p.priceKobo > 0).map((p) => ({ id: p.id, name: p.name, priceKobo: p.priceKobo })),
  };
}

/** One signed-in user's own referral dashboard for a community. */
export async function getMyReferrals(groupId: string, userId: string) {
  const [referrer, rows] = await Promise.all([
    db.communityReferrer.findUnique({ where: { groupId_userId: { groupId, userId } }, select: { code: true, clickCount: true } }),
    db.membershipReferral.findMany({
      where: { groupId, referrerUserId: userId },
      orderBy: { createdAt: "desc" },
      take: 200,
      select: { id: true, buyerId: true, planName: true, amountKobo: true, sharePercent: true, commissionKobo: true, status: true, createdAt: true },
    }),
  ]);
  const buyers = rows.length
    ? await db.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.buyerId))] } }, select: { id: true, displayName: true } })
    : [];
  const nameById = new Map(buyers.map((b) => [b.id, b.displayName]));
  const now = Date.now();
  return {
    code: referrer?.code ?? null,
    clicks: referrer?.clickCount ?? 0,
    ...summarizeReferrals(rows, now),
    history: rows.map((r) => ({
      id: r.id,
      date: r.createdAt.toISOString(),
      // First name only: the referrer sees who joined, not their full details.
      buyer: (nameById.get(r.buyerId) ?? "Someone").split(" ")[0],
      plan: r.planName,
      amountKobo: r.amountKobo,
      commissionKobo: r.status === "PENDING" ? Math.round((r.amountKobo * r.sharePercent) / 100) : r.commissionKobo,
      status: referralStatusLabel(r, now),
    })),
  };
}

function csvCell(v: unknown) {
  const s = v == null ? "" : String(v);
  // Neutralise spreadsheet formulas and quote everything.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function toCsv(header: string[], rows: unknown[][]) {
  return [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

export const naira = (kobo: number) => (kobo / 100).toFixed(2);

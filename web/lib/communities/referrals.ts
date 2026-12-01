import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";

// Community membership referrals (explicit ask, 2026-12-01). The membership
// counterpart of the event-ticket promoter split (EventPromoter +
// lib/commerce/ledger.ts's PROMOTER_FEE/PROMOTER_CREDIT), on the same wallet
// ledger and the same membership Payment/webhook pipeline
// (lib/communities/payments.ts) — not a separate engine. Differences asked
// for: any signed-in user can refer (no application), and the commission is
// the organiser's percentage of the amount actually paid.
//
// Flow: the buyer arrives on /join/<community>?ref=<code> → checkout records
// a PENDING MembershipReferral for that Payment (unique: one per purchase) →
// the verified payment webhook credits it inside the same transaction that
// creates the membership (CREDITED) or marks it FAILED → an owner refund
// reverses it (REVERSED). Self-referrals and the owner's own link never
// attribute; renewals charged automatically carry no referral.

export const MAX_REFERRAL_PERCENT = 50;
export const MIN_REFERRAL_PERCENT = 1;
/** A checkout still unpaid after this long is shown as abandoned rather than pending. */
export const PENDING_WINDOW_MS = 2 * 60 * 60 * 1000;

type Client = Prisma.TransactionClient | typeof db;

/** The referrer behind a code, if it may earn on this buyer's purchase in this community. */
export async function resolveReferrer(groupId: string, code: string | null | undefined, buyerId: string) {
  if (!code) return null;
  const referrer = await db.communityReferrer.findUnique({
    where: { code },
    select: { id: true, userId: true, groupId: true, group: { select: { creatorId: true, referralsEnabled: true, referralPercent: true } } },
  });
  if (!referrer || referrer.groupId !== groupId || !referrer.group.referralsEnabled) return null;
  // No self-referrals, and the owner can't take a cut of their own sale.
  if (referrer.userId === buyerId || referrer.userId === referrer.group.creatorId) return null;
  return { id: referrer.id, userId: referrer.userId, percent: referrer.group.referralPercent };
}

/** Records the attribution for a membership checkout that was just started. */
export async function recordPendingReferral(args: {
  code: string | null | undefined;
  groupId: string;
  plan: { id: string; name: string };
  buyerId: string;
  paymentId: string;
  amountKobo: number;
}) {
  const referrer = await resolveReferrer(args.groupId, args.code, args.buyerId);
  if (!referrer) return null;
  return db.membershipReferral.create({
    data: {
      referrerId: referrer.id,
      referrerUserId: referrer.userId,
      groupId: args.groupId,
      planId: args.plan.id,
      planName: args.plan.name,
      buyerId: args.buyerId,
      paymentId: args.paymentId,
      amountKobo: args.amountKobo,
      sharePercent: referrer.percent,
    },
    select: { id: true, referrerUserId: true },
  });
}

/**
 * Pays the referral on a verified membership payment. Runs inside
 * finalizeMembershipPayment's transaction, after the owner's credit and
 * commission rows. The guarded status update is what makes it exactly once:
 * a duplicate webhook finds the row already CREDITED and does nothing.
 * The commission is never more than the owner nets on this payment.
 */
export async function creditReferralInTx(
  tx: Prisma.TransactionClient,
  args: { paymentId: string; paidKobo: number; ownerId: string; groupId: string; ownerNetKobo: number },
) {
  const referral = await tx.membershipReferral.findUnique({ where: { paymentId: args.paymentId } });
  if (!referral || (referral.status !== "PENDING" && referral.status !== "FAILED")) return null;
  // Re-checked here as well as at checkout, in case ownership changed in between.
  if (referral.referrerUserId === referral.buyerId || referral.referrerUserId === args.ownerId) {
    await tx.membershipReferral.update({ where: { id: referral.id }, data: { status: "FAILED" } });
    return null;
  }
  const commissionKobo = Math.max(0, Math.min(args.ownerNetKobo, Math.round((args.paidKobo * referral.sharePercent) / 100)));
  const claimed = await tx.membershipReferral.updateMany({
    where: { id: referral.id, status: { in: ["PENDING", "FAILED"] } },
    data: { status: "CREDITED", commissionKobo, amountKobo: args.paidKobo, creditedAt: new Date() },
  });
  if (claimed.count === 0) return null;
  if (commissionKobo > 0) {
    const base = { membershipGroupId: args.groupId, paymentId: args.paymentId, status: "AVAILABLE" as const, availableAt: null };
    await tx.walletLedgerEntry.createMany({
      data: [
        { ...base, userId: args.ownerId, amountKobo: -commissionKobo, kind: "MEMBERSHIP_REFERRAL_FEE" },
        { ...base, userId: referral.referrerUserId, amountKobo: commissionKobo, kind: "MEMBERSHIP_REFERRAL_CREDIT" },
      ],
    });
  }
  return { referrerUserId: referral.referrerUserId, commissionKobo };
}

/** A failed/declined payment: its referral earns nothing (a later verified success can still credit it). */
export async function markReferralFailed(client: Client, paymentId: string) {
  await client.membershipReferral.updateMany({ where: { paymentId, status: "PENDING" }, data: { status: "FAILED" } });
}

/** The signed-in user's link for a community, made the first time they ask for it. */
export async function ensureReferrer(groupId: string, userId: string) {
  return db.communityReferrer.upsert({
    where: { groupId_userId: { groupId, userId } },
    create: { groupId, userId },
    update: {},
    select: { id: true, code: true, clickCount: true },
  });
}

export type ReferralStatusLabel = "pending" | "abandoned" | "credited" | "failed" | "reversed";

export function referralStatusLabel(r: { status: string; createdAt: Date }, now = Date.now()): ReferralStatusLabel {
  if (r.status === "CREDITED") return "credited";
  if (r.status === "REVERSED") return "reversed";
  if (r.status === "FAILED") return "failed";
  return now - r.createdAt.getTime() < PENDING_WINDOW_MS ? "pending" : "abandoned";
}

/**
 * Totals for a set of referrals. "Pending" is a checkout started through the
 * link and not yet paid (estimated at the share fixed at checkout);
 * "completed" is commission credited to the referrer's wallet and not reversed.
 */
export function summarizeReferrals(rows: { status: string; createdAt: Date; buyerId: string; amountKobo: number; sharePercent: number; commissionKobo: number }[], now = Date.now()) {
  const labels = rows.map((r) => referralStatusLabel(r, now));
  const credited = rows.filter((_, i) => labels[i] === "credited");
  const pending = rows.filter((_, i) => labels[i] === "pending");
  const reversed = rows.filter((_, i) => labels[i] === "reversed");
  const peopleReferred = new Set(rows.map((r) => r.buyerId)).size;
  const successfulPurchases = credited.length + reversed.length;
  return {
    peopleReferred,
    checkoutsStarted: rows.length,
    successfulPurchases,
    activePurchases: credited.length,
    refundedPurchases: reversed.length,
    conversionPercent: peopleReferred ? Math.round((new Set([...credited, ...reversed].map((r) => r.buyerId)).size / peopleReferred) * 100) : 0,
    completedKobo: credited.reduce((s, r) => s + r.commissionKobo, 0),
    pendingKobo: pending.reduce((s, r) => s + Math.round((r.amountKobo * r.sharePercent) / 100), 0),
    reversedKobo: reversed.reduce((s, r) => s + r.commissionKobo, 0),
    salesKobo: credited.reduce((s, r) => s + r.amountKobo, 0),
  };
}

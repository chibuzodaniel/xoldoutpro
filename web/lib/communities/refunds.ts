import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { refundCharge, isRefundUnsupported } from "@/lib/commerce/claimPayment";
import { notifyUsers } from "@/lib/notifications/create";

// Membership refunds (2026-12-01, with membership referrals). Started by the
// community's owner from the organiser dashboard: the money comes back out
// of their wallet, like a seller-side REFUND_DEBIT on an order
// (lib/commerce/ledger.ts's recordRefund) — the platform keeps its
// commission, the referrer's commission is taken back, and the membership
// the payment bought ends now.
//
// Exactly once: Payment.refundedAt is set by a guarded update before any
// money moves, so a double click or a retry can't refund twice. If the
// processor refuses outright the guard is released so it can be tried again;
// if it says refunds aren't supported for that charge, the buyer is paid back
// into their xoldOut wallet instead (REFUND_CREDIT), same as orders.

export class MembershipRefundError extends Error {
  constructor(
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}

const OWNER_KINDS = ["MEMBERSHIP_CREDIT", "MEMBERSHIP_COMMISSION_FEE", "MEMBERSHIP_REFERRAL_FEE"] as const;

/**
 * What the owner actually netted on this payment. Rows written from
 * 2026-12-01 carry paymentId. Older rows don't: they're found as the owner's
 * MEMBERSHIP_CREDIT for this amount written when the payment was confirmed,
 * plus the commission row from the same insert (same createdAt).
 */
async function ownerNetKobo(tx: Prisma.TransactionClient, p: { id: string; amountKobo: number; groupId: string; ownerId: string; confirmedAt: Date | null }) {
  const rows = await tx.walletLedgerEntry.findMany({
    where: { paymentId: p.id, userId: p.ownerId, kind: { in: [...OWNER_KINDS] } },
    select: { amountKobo: true },
  });
  if (rows.length) return rows.reduce((s, r) => s + r.amountKobo, 0);
  if (!p.confirmedAt) return null;
  const near = { gte: new Date(p.confirmedAt.getTime() - 120_000), lte: new Date(p.confirmedAt.getTime() + 120_000) };
  const credit = await tx.walletLedgerEntry.findFirst({
    where: { userId: p.ownerId, membershipGroupId: p.groupId, paymentId: null, kind: "MEMBERSHIP_CREDIT", amountKobo: p.amountKobo, createdAt: near },
    orderBy: { createdAt: "asc" },
  });
  if (!credit) return null;
  const fee = await tx.walletLedgerEntry.findFirst({
    where: { userId: p.ownerId, membershipGroupId: p.groupId, paymentId: null, kind: "MEMBERSHIP_COMMISSION_FEE", createdAt: credit.createdAt },
  });
  return credit.amountKobo + (fee?.amountKobo ?? 0);
}

export async function refundMembershipPayment(args: { groupId: string; paymentId: string; actorId: string }) {
  const payment = await db.payment.findUnique({
    where: { id: args.paymentId },
    select: {
      id: true,
      status: true,
      refundedAt: true,
      processor: true,
      providerTransactionId: true,
      amountKobo: true,
      webhookReceivedAt: true,
      membershipUserId: true,
      membershipGroupId: true,
      membershipPlanId: true,
    },
  });
  if (!payment || payment.membershipGroupId !== args.groupId || !payment.membershipUserId) throw new MembershipRefundError("Payment not found", 404);
  const group = await db.fanbaseGroup.findUnique({ where: { id: args.groupId }, select: { creatorId: true, name: true } });
  if (!group) throw new MembershipRefundError("Community not found", 404);
  if (group.creatorId !== args.actorId) throw new MembershipRefundError("Only the community's owner can refund memberships", 403);
  if (payment.status !== "SUCCESSFUL") throw new MembershipRefundError("Only a completed payment can be refunded", 409);
  if (payment.refundedAt) throw new MembershipRefundError("This payment has already been refunded", 409);
  if (!payment.providerTransactionId) throw new MembershipRefundError("This payment has no processor reference to refund", 409);
  const buyerId = payment.membershipUserId;

  const claimed = await db.payment.updateMany({ where: { id: payment.id, status: "SUCCESSFUL", refundedAt: null }, data: { refundedAt: new Date() } });
  if (claimed.count === 0) throw new MembershipRefundError("This payment has already been refunded", 409);

  let toWallet = false;
  try {
    await refundCharge(payment.processor, payment.providerTransactionId, payment.amountKobo);
  } catch (err) {
    if (!isRefundUnsupported(err)) {
      await db.payment.update({ where: { id: payment.id }, data: { refundedAt: null } });
      console.error(`Membership refund failed at the processor for payment ${payment.id}`, err);
      throw new MembershipRefundError("The payment processor couldn't refund this right now. Try again later.", 502);
    }
    toWallet = true;
  }

  const result = await db.$transaction(async (tx) => {
    const net = await ownerNetKobo(tx, {
      id: payment.id,
      amountKobo: payment.amountKobo,
      groupId: args.groupId,
      ownerId: group.creatorId,
      confirmedAt: payment.webhookReceivedAt,
    });
    const base = { membershipGroupId: args.groupId, paymentId: payment.id, status: "AVAILABLE" as const, availableAt: null };
    const entries: Prisma.WalletLedgerEntryCreateManyInput[] = [];
    if (net == null) {
      console.error(`Membership refund ${payment.id}: couldn't find the owner's ledger rows — owner not debited, reconcile manually.`);
    } else if (net > 0) {
      entries.push({ ...base, userId: group.creatorId, amountKobo: -net, kind: "REFUND_DEBIT" });
    }
    const referralCredits = await tx.walletLedgerEntry.findMany({ where: { paymentId: payment.id, kind: "MEMBERSHIP_REFERRAL_CREDIT" } });
    for (const c of referralCredits) entries.push({ ...base, userId: c.userId, amountKobo: -c.amountKobo, kind: "REFUND_DEBIT" });
    if (toWallet) entries.push({ ...base, userId: buyerId, amountKobo: payment.amountKobo, kind: "REFUND_CREDIT" });
    if (entries.length) await tx.walletLedgerEntry.createMany({ data: entries });

    const referral = await tx.membershipReferral.findUnique({ where: { paymentId: payment.id }, select: { referrerUserId: true, commissionKobo: true, status: true } });
    if (referral) await tx.membershipReferral.updateMany({ where: { paymentId: payment.id }, data: { status: "REVERSED", reversedAt: new Date() } });

    // The membership this payment bought ends now (only while it's still on that plan).
    const membership = await tx.membership.findUnique({ where: { groupId_userId: { groupId: args.groupId, userId: buyerId } }, select: { planId: true } });
    if (membership && membership.planId === payment.membershipPlanId) {
      await tx.membership.update({
        where: { groupId_userId: { groupId: args.groupId, userId: buyerId } },
        data: { expiresAt: new Date(), autoRenew: false },
      });
    }
    return { referral: referral?.status === "CREDITED" ? referral : null };
  });

  const amount = `₦${(payment.amountKobo / 100).toLocaleString("en-NG")}`;
  await Promise.all([
    notifyUsers([buyerId], {
      kind: "REFUND",
      title: "Membership refunded",
      body: `Your ${group.name} membership payment of ${amount} was refunded to your ${toWallet ? "xoldOut wallet" : "original payment method"}. The membership has ended.`,
      url: toWallet ? "/wallet" : `/groups/${args.groupId}`,
    }),
    result.referral && result.referral.commissionKobo > 0
      ? notifyUsers([result.referral.referrerUserId], {
          kind: "REFUND",
          title: "Referral commission reversed",
          body: `A ${group.name} membership you referred was refunded, so its ₦${(result.referral.commissionKobo / 100).toLocaleString("en-NG")} commission was taken back.`,
          url: "/wallet",
        })
      : null,
  ]).catch((err) => console.error("membership refund notifications failed", err));

  return { toWallet };
}

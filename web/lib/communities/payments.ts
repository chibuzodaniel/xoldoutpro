import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { startProcessorCheckout, type Gateway } from "@/lib/commerce/processorCheckout";
import { COMMISSION_RATE } from "@/lib/commerce/constants";
import { getCreatorPlanSettings } from "@/lib/commerce/creatorPlans";
import { notifyUsers } from "@/lib/notifications/create";
import { cycleDays, DAY_MS, isMembershipActive } from "@/lib/communities/constants";
import { creditReferralInTx, markReferralFailed, recordPendingReferral } from "@/lib/communities/referrals";
import { sendMembershipConfirmationEmail } from "@/lib/email";

// Paid community memberships (v2, design/v2-prototype, 2026-11-09). Same
// Payment/webhook pipeline as catalog subscriptions: a Payment with no Order,
// finalized idempotently by the processor's webhook.

export class MembershipUnavailableError extends Error {}

export async function getMembershipCommissionRate(client: Prisma.TransactionClient | typeof db = db): Promise<number> {
  const row = await client.platformSettings.findUnique({ where: { id: "singleton" }, select: { commissionMembershipPercent: true } });
  return (row?.commissionMembershipPercent ?? Math.round(COMMISSION_RATE * 100)) / 100;
}

/**
 * What a member is charged for a plan (2026-12-02: "the community card under
 * the Buyer Pays Fee plan"). Memberships follow the community owner's creator
 * plan, the same rule as product sales (lib/commerce/creatorPlans.ts's
 * computeCreatorPlanCheckout): an owner on BUYER_PAYS_FEE has the service
 * charge (PlatformSettings.buyerPaysFeePercent) added on top at checkout and
 * nets 100% of the price; any other plan charges the price and takes the
 * commission out of the owner's share, as before.
 */
export async function membershipCharge(ownerId: string, priceKobo: number): Promise<{ amountKobo: number; feeKobo: number | null; feePercent: number | null }> {
  const owner = await db.user.findUnique({ where: { id: ownerId }, select: { creatorPlan: true } });
  if (owner?.creatorPlan !== "BUYER_PAYS_FEE" || priceKobo <= 0) return { amountKobo: priceKobo, feeKobo: null, feePercent: null };
  const { buyerPaysFeePercent } = await getCreatorPlanSettings();
  const feeKobo = Math.round((priceKobo * buyerPaysFeePercent) / 100);
  return { amountKobo: priceKobo + feeKobo, feeKobo, feePercent: buyerPaysFeePercent };
}

/** The service-charge % a community's members pay on top, or null if its owner isn't on Buyer Pays Fee. */
export async function membershipFeePercent(ownerId: string): Promise<number | null> {
  return (await membershipCharge(ownerId, 100)).feePercent;
}

/** Members currently on this plan (active ones only) — for capacity checks. */
export async function planMemberCount(planId: string) {
  return db.membership.count({ where: { planId, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] } });
}

/** The plan if it's live in this community, with room for one more member (unless they're already on it). */
export async function getJoinablePlan(groupId: string, planId: string, userId: string) {
  const plan = await db.membershipPlan.findFirst({
    where: { id: planId, groupId, archivedAt: null },
    include: { group: { select: { id: true, name: true, creatorId: true, suspendedAt: true } } },
  });
  if (!plan || plan.group.suspendedAt) return null;
  if (plan.capacity != null) {
    const existing = await db.membership.findUnique({ where: { groupId_userId: { groupId, userId } }, select: { planId: true, expiresAt: true } });
    const alreadyOnIt = existing?.planId === plan.id && isMembershipActive(existing);
    if (!alreadyOnIt && (await planMemberCount(plan.id)) >= plan.capacity) throw new MembershipUnavailableError("This plan is full.");
  }
  return plan;
}

export async function startMembershipCheckout(args: {
  member: { id: string; email: string; displayName: string };
  groupId: string;
  planId: string;
  autoRenew: boolean;
  gateway: Gateway;
  origin: string;
  /** Code from a referral link (/join/<community>?ref=…); ignored if not eligible. */
  referralCode?: string | null;
}): Promise<{ checkoutUrl: string; paymentRef: string }> {
  const plan = await getJoinablePlan(args.groupId, args.planId, args.member.id);
  if (!plan || plan.priceKobo <= 0) throw new MembershipUnavailableError("This plan isn't available any more");

  const processorRef = `mem-${args.member.id}-${plan.id}-${Date.now()}`;
  const charge = await membershipCharge(plan.group.creatorId, plan.priceKobo);
  const payment = await db.payment.create({
    data: {
      membershipUserId: args.member.id,
      membershipGroupId: args.groupId,
      membershipPlanId: plan.id,
      membershipAutoRenew: plan.cycle === "ONE_TIME" ? false : args.autoRenew,
      processor: args.gateway,
      processorRef,
      amountKobo: charge.amountKobo,
      membershipFeeKobo: charge.feeKobo,
      status: "INITIATED",
    },
    select: { id: true },
  });
  await recordPendingReferral({
    code: args.referralCode,
    groupId: args.groupId,
    plan,
    buyerId: args.member.id,
    paymentId: payment.id,
    amountKobo: plan.priceKobo,
  });
  const checkoutUrl = await startProcessorCheckout({
    gateway: args.gateway,
    txRef: processorRef,
    amountKobo: charge.amountKobo,
    customerEmail: args.member.email,
    customerName: args.member.displayName,
    redirectUrl: `${args.origin}/communities/callback`,
    title: `XOLDOUT — ${plan.group.name} · ${plan.name}`,
  });
  return { checkoutUrl, paymentRef: processorRef };
}

type PaymentForMembership = {
  id: string;
  processor: string;
  amountKobo: number;
  membershipUserId: string | null;
  membershipGroupId: string | null;
  membershipPlanId: string | null;
  membershipAutoRenew: boolean | null;
  /** Buyer Pays Fee service charge included in amountKobo (null on the old model). */
  membershipFeeKobo?: number | null;
};
type VerifiedResult = {
  id: number | string;
  status: "successful" | "failed" | string;
  amountKobo: number;
  cardToken?: string | null;
  customerEmail?: string | null;
};

/**
 * Webhook side of a membership payment: claim the Payment, then on a
 * verified full-amount success create or extend the membership on that plan
 * (a renewal before the end extends from the old end date) and pay the
 * community's owner.
 */
export async function finalizeMembershipPayment(
  payment: PaymentForMembership,
  verified: VerifiedResult,
  rawPayload: unknown,
): Promise<{ alreadyProcessed: boolean; activated: boolean }> {
  const data = {
    status: verified.status === "successful" ? ("SUCCESSFUL" as const) : ("FAILED" as const),
    webhookReceivedAt: new Date(),
    rawPayload: rawPayload as never,
    providerTransactionId: String(verified.id),
  };
  const claim = await db.payment.updateMany({ where: { id: payment.id, status: "INITIATED" }, data });
  if (claim.count === 0) {
    // A verified success after this payment was marked FAILED (Bachs sends
    // collection.failed for a declined card attempt, then collection.succeeded
    // on the same charge when the retry goes through — the same case as
    // lib/commerce/claimPayment.ts, fixed 2026-12-01). Every other repeat
    // delivery, and anything already refunded, is a no-op.
    if (verified.status !== "successful") return { alreadyProcessed: true, activated: false };
    const late = await db.payment.updateMany({ where: { id: payment.id, status: "FAILED", refundedAt: null }, data });
    if (late.count === 0) return { alreadyProcessed: true, activated: false };
    console.error(`Late membership payment success on payment ${payment.id} (charge ${verified.id}) — recovering.`);
  }

  const userId = payment.membershipUserId;
  const groupId = payment.membershipGroupId;
  const planId = payment.membershipPlanId;
  if (!userId || !groupId || !planId || verified.status !== "successful" || verified.amountKobo !== payment.amountKobo) {
    // Failed, or a wrong amount: no membership and no referral commission.
    await markReferralFailed(db, payment.id);
    if (verified.status === "successful") {
      console.error(`Membership payment ${payment.id} paid ${verified.amountKobo} kobo against ${payment.amountKobo} expected — reconcile manually.`);
    }
    return { alreadyProcessed: false, activated: false };
  }

  const result = await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`mem:${userId}:${groupId}`}))`;
    // The plan as it was paid for — even if it was edited or archived since.
    const plan = await tx.membershipPlan.findUnique({ where: { id: planId }, select: { cycle: true, name: true } });
    const group = await tx.fanbaseGroup.findUnique({ where: { id: groupId }, select: { creatorId: true, name: true } });
    if (!plan || !group) return null;
    const existing = await tx.membership.findUnique({ where: { groupId_userId: { groupId, userId } } });
    const now = Date.now();
    const days = cycleDays(plan.cycle);
    // Same plan, still running: extend from its end. Otherwise start now.
    const extendFrom =
      existing && existing.planId === planId && existing.expiresAt && existing.expiresAt.getTime() > now ? existing.expiresAt.getTime() : now;
    const expiresAt = days ? new Date(extendFrom + days * DAY_MS) : null;
    const autoRenew = days ? (payment.membershipAutoRenew ?? existing?.autoRenew ?? true) : false;
    const card = verified.cardToken
      ? { cardToken: verified.cardToken, cardProcessor: payment.processor, cardEmail: verified.customerEmail ?? existing?.cardEmail ?? null }
      : {};

    await tx.membership.upsert({
      where: { groupId_userId: { groupId, userId } },
      create: { groupId, userId, role: "MEMBER", planId, expiresAt, autoRenew, ...card },
      update: { planId, expiresAt, autoRenew, renewalNotifiedAt: null, ...card },
    });
    // An approved application is used up once paid for.
    await tx.joinRequest.deleteMany({ where: { groupId, userId, status: "APPROVED" } });

    // Buyer Pays Fee (payment.membershipFeeKobo, fixed at checkout): the
    // service charge the member paid on top is XOLDOUT's cut, so the owner
    // nets exactly the plan price — recorded like a product sale on that plan
    // (gross credit incl. the charge, the charge as the commission row).
    // Otherwise the commission comes out of the owner's share, as before.
    const feeKobo = payment.membershipFeeKobo ?? null;
    let commissionKobo: number;
    if (feeKobo != null) {
      commissionKobo = feeKobo;
    } else {
      const owner = await tx.user.findUnique({ where: { id: group.creatorId }, select: { creatorPlan: true } });
      const rate = owner?.creatorPlan === "LIMITED" ? 0 : await getMembershipCommissionRate(tx);
      commissionKobo = Math.round(payment.amountKobo * rate);
    }
    const base = { userId: group.creatorId, membershipGroupId: groupId, paymentId: payment.id, status: "AVAILABLE" as const, availableAt: null };
    await tx.walletLedgerEntry.createMany({
      data: [
        { ...base, amountKobo: payment.amountKobo, kind: "MEMBERSHIP_CREDIT" },
        ...(commissionKobo > 0 ? [{ ...base, amountKobo: -commissionKobo, kind: "MEMBERSHIP_COMMISSION_FEE" as const }] : []),
      ],
    });
    // Referral split, out of the owner's net (lib/communities/referrals.ts),
    // worked out on the plan price — never on the service charge.
    const referral = await creditReferralInTx(tx, {
      paymentId: payment.id,
      paidKobo: payment.amountKobo - (feeKobo ?? 0),
      ownerId: group.creatorId,
      groupId,
      ownerNetKobo: payment.amountKobo - commissionKobo,
    });
    return { ownerId: group.creatorId, groupName: group.name, planName: plan.name, renewed: Boolean(existing && existing.planId === planId), expiresAt, referral };
  });
  if (!result) return { alreadyProcessed: false, activated: false };

  // A guest checkout (lib/communities/guestJoin.ts): make the card and email the claim link.
  const paid = await db.payment.findUnique({ where: { id: payment.id }, select: { processorRef: true } });
  const isGuest = Boolean(paid?.processorRef.startsWith("gmem-"));
  if (isGuest && paid) {
    const { afterGuestMembershipPaid } = await import("@/lib/communities/guestJoin");
    await afterGuestMembershipPaid(paid.processorRef).catch((err) => console.error("guest membership follow-up failed", err));
  }

  const member = await db.user.findUnique({ where: { id: userId }, select: { displayName: true, avatarUrl: true, email: true } });
  // Signed-in buyers get an emailed receipt too (guests already got theirs
  // above, with the claim link). Not for automatic renewals, which have their own reminders.
  const automatic = Boolean(rawPayload && typeof rawPayload === "object" && "automaticRenewal" in rawPayload);
  if (!isGuest && !automatic && member?.email) {
    void sendMembershipConfirmationEmail({
      to: member.email,
      buyerName: member.displayName,
      communityName: result.groupName,
      planName: result.planName,
      amountKobo: payment.amountKobo,
      expiresAt: result.expiresAt,
      reference: String(verified.id),
      communityUrl: `https://www.xoldout.app/groups/${groupId}`,
    }).catch((err) => console.error("membership confirmation email failed", err));
  }
  if (result.referral && result.referral.commissionKobo > 0) {
    await notifyUsers([result.referral.referrerUserId], {
      kind: "SALE",
      title: "You earned a referral commission",
      body: `${member?.displayName ?? "Someone"} joined ${result.groupName} (${result.planName}) through your link · ₦${(result.referral.commissionKobo / 100).toLocaleString("en-NG")} added to your wallet.`,
      url: "/wallet",
      tag: `memref-${payment.id}`,
    }).catch((err) => console.error("referral notification failed", err));
  }
  await Promise.all([
    notifyUsers([result.ownerId], {
      kind: "SALE",
      title: result.renewed ? "Membership renewed" : "New paid member",
      body: `${member?.displayName ?? "A fan"} ${result.renewed ? "renewed" : "joined"} ${result.groupName} (${result.planName}).`,
      url: `/groups/${groupId}`,
      icon: member?.avatarUrl ?? undefined,
      tag: `mem-${groupId}-${userId}`,
    }),
    notifyUsers([userId], {
      kind: "ORDER_PAID",
      title: result.renewed ? "Membership renewed" : `Welcome to ${result.groupName}`,
      body: result.expiresAt
        ? `Your ${result.planName} membership runs until ${result.expiresAt.toLocaleDateString("en-NG", { day: "numeric", month: "short", year: "numeric" })}.`
        : `You're a ${result.planName} member.`,
      url: `/groups/${groupId}`,
      tag: `mem-${groupId}-${userId}`,
    }),
  ]).catch((err) => console.error("membership notifications failed", err));

  return { alreadyProcessed: false, activated: true };
}

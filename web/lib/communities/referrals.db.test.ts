import { randomUUID } from "crypto";
import { describe, it, expect, afterEach, vi, beforeEach } from "vitest";

// Integration test against the real local Postgres (`npx prisma dev`), same
// convention as lib/live/xgEarnings.db.test.ts. Only the outside world is
// stubbed: the processor (checkout + refunds), emails and push.
const refundCharge = vi.fn();
vi.mock("@/lib/commerce/processorCheckout", () => ({ startProcessorCheckout: vi.fn(async () => "https://checkout.test/x") }));
vi.mock("@/lib/commerce/claimPayment", async (orig) => ({ ...(await orig<typeof import("@/lib/commerce/claimPayment")>()), refundCharge: (...a: unknown[]) => refundCharge(...a) }));
vi.mock("@/lib/email", () => ({ sendMembershipConfirmationEmail: vi.fn(async () => true), sendGuestMembershipEmail: vi.fn(async () => true) }));
vi.mock("@/lib/notifications/create", () => ({ notifyUsers: vi.fn(async () => {}), notifyUsersAfterResponse: vi.fn(), createNotification: vi.fn(async () => {}) }));

const { db } = await import("@/lib/db");
const { startMembershipCheckout, finalizeMembershipPayment, getMembershipCommissionRate } = await import("@/lib/communities/payments");
const { ensureReferrer } = await import("@/lib/communities/referrals");
const { refundMembershipPayment, MembershipRefundError } = await import("@/lib/communities/refunds");
const { getCommunitySales, getMyReferrals } = await import("@/lib/communities/sales");

const userIds: string[] = [];
const groupIds: string[] = [];
const PRICE = 500_000; // ₦5,000 (Early Bird)

async function makeUser(name: string) {
  const u = await db.user.create({ data: { firebaseUid: randomUUID(), email: `${randomUUID()}@test.local`, handle: randomUUID().slice(0, 12), displayName: name } });
  userIds.push(u.id);
  return u;
}

async function setup(opts: { enabled?: boolean; percent?: number } = {}) {
  const owner = await makeUser("Owner");
  const buyer = await makeUser("Buyer Person");
  const referrer = await makeUser("Referrer");
  const group = await db.fanbaseGroup.create({
    data: { creatorId: owner.id, name: "RedHouse Test", referralsEnabled: opts.enabled ?? true, referralPercent: opts.percent ?? 10 },
  });
  groupIds.push(group.id);
  await db.membership.create({ data: { groupId: group.id, userId: owner.id, role: "ADMIN" } });
  const plan = await db.membershipPlan.create({ data: { groupId: group.id, name: "Early Bird", priceKobo: PRICE, cycle: "YEARLY" } });
  const link = await ensureReferrer(group.id, referrer.id);
  return { owner, buyer, referrer, group, plan, code: link.code };
}

async function checkout(s: Awaited<ReturnType<typeof setup>>, buyer = s.buyer, code: string | null = s.code) {
  const { paymentRef } = await startMembershipCheckout({
    member: { id: buyer.id, email: buyer.email, displayName: buyer.displayName },
    groupId: s.group.id,
    planId: s.plan.id,
    autoRenew: false,
    gateway: "bachs",
    origin: "http://localhost",
    referralCode: code,
  });
  return db.payment.findUniqueOrThrow({ where: { processorRef: paymentRef } });
}

const ok = (amountKobo = PRICE) => ({ id: `ch_${randomUUID()}`, status: "successful", amountKobo });
const ledgerSum = async (userId: string, groupId: string) =>
  (await db.walletLedgerEntry.aggregate({ where: { userId, membershipGroupId: groupId }, _sum: { amountKobo: true } }))._sum.amountKobo ?? 0;

beforeEach(() => {
  refundCharge.mockReset();
  refundCharge.mockResolvedValue({});
});

afterEach(async () => {
  await db.walletLedgerEntry.deleteMany({ where: { userId: { in: userIds } } });
  await db.membershipReferral.deleteMany({ where: { groupId: { in: groupIds } } });
  await db.communityReferrer.deleteMany({ where: { groupId: { in: groupIds } } });
  await db.payment.deleteMany({ where: { membershipGroupId: { in: groupIds } } });
  await db.membership.deleteMany({ where: { groupId: { in: groupIds } } });
  await db.membershipPlan.deleteMany({ where: { groupId: { in: groupIds } } });
  await db.fanbaseGroup.deleteMany({ where: { id: { in: groupIds } } });
  await db.user.deleteMany({ where: { id: { in: userIds } } });
  userIds.length = 0;
  groupIds.length = 0;
});

describe("membership referrals", () => {
  it("credits the referrer once on a verified payment and activates the membership", async () => {
    const s = await setup();
    const payment = await checkout(s);
    const pending = await db.membershipReferral.findUniqueOrThrow({ where: { paymentId: payment.id } });
    expect(pending).toMatchObject({ status: "PENDING", referrerUserId: s.referrer.id, sharePercent: 10, amountKobo: PRICE });

    const v = ok();
    expect(await finalizeMembershipPayment(payment, v, {})).toEqual({ alreadyProcessed: false, activated: true });
    // A duplicate webhook does nothing.
    expect(await finalizeMembershipPayment(payment, v, {})).toEqual({ alreadyProcessed: true, activated: false });

    const rate = await getMembershipCommissionRate();
    const platform = Math.round(PRICE * rate);
    const commission = Math.round(PRICE * 0.1);
    expect(await ledgerSum(s.referrer.id, s.group.id)).toBe(commission);
    expect(await ledgerSum(s.owner.id, s.group.id)).toBe(PRICE - platform - commission);
    expect(await db.walletLedgerEntry.count({ where: { paymentId: payment.id, kind: "MEMBERSHIP_REFERRAL_CREDIT" } })).toBe(1);
    expect(await db.membershipReferral.findUniqueOrThrow({ where: { paymentId: payment.id } })).toMatchObject({ status: "CREDITED", commissionKobo: commission });

    const m = await db.membership.findUniqueOrThrow({ where: { groupId_userId: { groupId: s.group.id, userId: s.buyer.id } } });
    expect(m.planId).toBe(s.plan.id);
    expect(m.expiresAt!.getTime()).toBeGreaterThan(Date.now());

    const mine = await getMyReferrals(s.group.id, s.referrer.id);
    expect(mine).toMatchObject({ peopleReferred: 1, successfulPurchases: 1, completedKobo: commission, conversionPercent: 100 });
    const report = await getCommunitySales(s.group.id);
    expect(report!.sales[0]).toMatchObject({ status: "paid", commissionKobo: commission, referrer: { id: s.referrer.id } });
    expect(report!.byTier[0]).toMatchObject({ sales: 1, referredSales: 1, grossKobo: PRICE });
  });

  it("pays nothing on a failed payment, then credits once if the same charge later succeeds", async () => {
    const s = await setup();
    const payment = await checkout(s);
    await finalizeMembershipPayment(payment, { id: "ch_1", status: "failed", amountKobo: PRICE }, {});
    expect(await db.membershipReferral.findUniqueOrThrow({ where: { paymentId: payment.id } })).toMatchObject({ status: "FAILED" });
    expect(await ledgerSum(s.referrer.id, s.group.id)).toBe(0);
    expect(await db.membership.findUnique({ where: { groupId_userId: { groupId: s.group.id, userId: s.buyer.id } } })).toBeNull();

    // Declined card attempt, then the retry on the same charge goes through.
    expect((await finalizeMembershipPayment(payment, ok(), {})).activated).toBe(true);
    expect((await finalizeMembershipPayment(payment, ok(), {})).alreadyProcessed).toBe(true);
    expect(await ledgerSum(s.referrer.id, s.group.id)).toBe(Math.round(PRICE * 0.1));
    expect(await db.walletLedgerEntry.count({ where: { paymentId: payment.id, kind: "MEMBERSHIP_CREDIT" } })).toBe(1);
  });

  it("pays nothing when the amount paid is wrong", async () => {
    const s = await setup();
    const payment = await checkout(s);
    expect((await finalizeMembershipPayment(payment, ok(PRICE - 100), {})).activated).toBe(false);
    expect(await db.membershipReferral.findUniqueOrThrow({ where: { paymentId: payment.id } })).toMatchObject({ status: "FAILED" });
    expect(await ledgerSum(s.referrer.id, s.group.id)).toBe(0);
  });

  it("ignores self-referrals, the owner's link and disabled referrals", async () => {
    const s = await setup();
    // Buyer uses their own link.
    const own = await ensureReferrer(s.group.id, s.buyer.id);
    const p1 = await checkout(s, s.buyer, own.code);
    expect(await db.membershipReferral.findUnique({ where: { paymentId: p1.id } })).toBeNull();
    // The owner's link.
    const ownerLink = await ensureReferrer(s.group.id, s.owner.id);
    const p2 = await checkout(s, s.buyer, ownerLink.code);
    expect(await db.membershipReferral.findUnique({ where: { paymentId: p2.id } })).toBeNull();
    // A code from another community.
    const other = await setup();
    const p3 = await checkout(s, s.buyer, other.code);
    expect(await db.membershipReferral.findUnique({ where: { paymentId: p3.id } })).toBeNull();
    // Referrals turned off.
    await db.fanbaseGroup.update({ where: { id: s.group.id }, data: { referralsEnabled: false } });
    const p4 = await checkout(s);
    expect(await db.membershipReferral.findUnique({ where: { paymentId: p4.id } })).toBeNull();
  });

  it("keeps the % a checkout started with if the organiser changes it before payment", async () => {
    const s = await setup({ percent: 10 });
    const payment = await checkout(s);
    await db.fanbaseGroup.update({ where: { id: s.group.id }, data: { referralPercent: 30 } });
    await finalizeMembershipPayment(payment, ok(), {});
    expect(await ledgerSum(s.referrer.id, s.group.id)).toBe(Math.round(PRICE * 0.1));
  });
});

describe("membership Buyer Pays Fee", () => {
  it("charges the price plus the service charge, nets the owner the full price, and pays the referral on the price", async () => {
    const s = await setup({ percent: 10 });
    await db.user.update({ where: { id: s.owner.id }, data: { creatorPlan: "BUYER_PAYS_FEE" } });
    const { getCreatorPlanSettings } = await import("@/lib/commerce/creatorPlans");
    const fee = Math.round((PRICE * (await getCreatorPlanSettings()).buyerPaysFeePercent) / 100);

    const payment = await checkout(s);
    expect(payment).toMatchObject({ amountKobo: PRICE + fee, membershipFeeKobo: fee });
    expect((await finalizeMembershipPayment(payment, ok(PRICE + fee), {})).activated).toBe(true);

    const referral = Math.round(PRICE * 0.1);
    expect(await ledgerSum(s.referrer.id, s.group.id)).toBe(referral);
    // 100% of the price for the community, less the referral it chose to pay.
    expect(await ledgerSum(s.owner.id, s.group.id)).toBe(PRICE - referral);
    const commission = await db.walletLedgerEntry.findFirstOrThrow({ where: { paymentId: payment.id, kind: "MEMBERSHIP_COMMISSION_FEE" } });
    expect(commission.amountKobo).toBe(-fee);

    // A refund gives the member back everything they paid.
    expect(await refundMembershipPayment({ groupId: s.group.id, paymentId: payment.id, actorId: s.owner.id })).toEqual({ toWallet: false });
    expect(refundCharge).toHaveBeenCalledWith("bachs", expect.any(String), PRICE + fee);
    expect(await ledgerSum(s.owner.id, s.group.id)).toBe(0);
    expect(await ledgerSum(s.referrer.id, s.group.id)).toBe(0);
  });

  it("leaves other owners' members paying just the price", async () => {
    const s = await setup();
    await db.user.update({ where: { id: s.owner.id }, data: { creatorPlan: "UNLIMITED" } });
    const payment = await checkout(s);
    expect(payment).toMatchObject({ amountKobo: PRICE, membershipFeeKobo: null });
  });
});

describe("membership refunds", () => {
  it("refunds through the processor, reverses the referral, ends the membership, exactly once", async () => {
    const s = await setup();
    const payment = await checkout(s);
    await finalizeMembershipPayment(payment, ok(), {});

    expect(await refundMembershipPayment({ groupId: s.group.id, paymentId: payment.id, actorId: s.owner.id })).toEqual({ toWallet: false });
    expect(refundCharge).toHaveBeenCalledTimes(1);
    expect(await ledgerSum(s.owner.id, s.group.id)).toBe(0);
    expect(await ledgerSum(s.referrer.id, s.group.id)).toBe(0);
    expect(await db.membershipReferral.findUniqueOrThrow({ where: { paymentId: payment.id } })).toMatchObject({ status: "REVERSED" });
    const m = await db.membership.findUniqueOrThrow({ where: { groupId_userId: { groupId: s.group.id, userId: s.buyer.id } } });
    expect(m.expiresAt!.getTime()).toBeLessThanOrEqual(Date.now());

    await expect(refundMembershipPayment({ groupId: s.group.id, paymentId: payment.id, actorId: s.owner.id })).rejects.toBeInstanceOf(MembershipRefundError);
    expect(refundCharge).toHaveBeenCalledTimes(1);
    // A webhook arriving after the refund changes nothing.
    expect((await finalizeMembershipPayment(payment, ok(), {})).alreadyProcessed).toBe(true);
    expect(await ledgerSum(s.referrer.id, s.group.id)).toBe(0);

    const mine = await getMyReferrals(s.group.id, s.referrer.id);
    expect(mine).toMatchObject({ completedKobo: 0, reversedKobo: Math.round(PRICE * 0.1), refundedPurchases: 1 });
  });

  it("pays the buyer back into their wallet when the processor won't refund the charge", async () => {
    const s = await setup();
    const payment = await checkout(s);
    await finalizeMembershipPayment(payment, ok(), {});
    refundCharge.mockRejectedValueOnce(new Error("Bachs error (/v1/refunds): Refunds are not supported for this charge"));
    expect(await refundMembershipPayment({ groupId: s.group.id, paymentId: payment.id, actorId: s.owner.id })).toEqual({ toWallet: true });
    expect(await ledgerSum(s.buyer.id, s.group.id)).toBe(PRICE);
    expect(await ledgerSum(s.owner.id, s.group.id)).toBe(0);
  });

  it("lets the refund be retried when the processor fails, and only the owner can refund", async () => {
    const s = await setup();
    const payment = await checkout(s);
    await finalizeMembershipPayment(payment, ok(), {});
    await expect(refundMembershipPayment({ groupId: s.group.id, paymentId: payment.id, actorId: s.referrer.id })).rejects.toMatchObject({ status: 403 });
    refundCharge.mockRejectedValueOnce(new Error("Bachs error: timeout"));
    await expect(refundMembershipPayment({ groupId: s.group.id, paymentId: payment.id, actorId: s.owner.id })).rejects.toMatchObject({ status: 502 });
    expect((await db.payment.findUniqueOrThrow({ where: { id: payment.id } })).refundedAt).toBeNull();
    expect(await ledgerSum(s.referrer.id, s.group.id)).toBe(Math.round(PRICE * 0.1));
    expect(await refundMembershipPayment({ groupId: s.group.id, paymentId: payment.id, actorId: s.owner.id })).toEqual({ toWallet: false });
  });
});

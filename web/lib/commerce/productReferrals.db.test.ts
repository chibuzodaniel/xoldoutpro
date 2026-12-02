import { randomUUID } from "crypto";
import { describe, it, expect, afterEach, vi } from "vitest";

// Integration test against the real local Postgres (`npx prisma dev`), same
// convention as lib/communities/referrals.db.test.ts. Emails and push are stubbed.
vi.mock("@/lib/email", async (orig) => ({
  ...(await orig<typeof import("@/lib/email")>()),
  sendOrderConfirmationEmail: vi.fn(async () => true),
  sendPaymentFailedEmail: vi.fn(async () => true),
  sendSaleNotificationEmail: vi.fn(async () => true),
}));
vi.mock("@/lib/notifications/create", () => ({ notifyUsers: vi.fn(async () => {}), notifyUsersAfterResponse: vi.fn(), createNotification: vi.fn(async () => {}) }));

const { db } = await import("@/lib/db");
const { resolveProductReferrer, ensureProductReferrer, productReferralCommission, getMyProductReferrals, getProductReferralReport } = await import("@/lib/commerce/productReferrals");
const { finalizePayment } = await import("@/lib/commerce/confirmPayment");
const { recordRefund, getCommissionRates } = await import("@/lib/commerce/ledger");

const userIds: string[] = [];
const productIds: string[] = [];
const PRICE = 100_000; // ₦1,000

async function makeUser(name: string) {
  const u = await db.user.create({ data: { firebaseUid: randomUUID(), email: `${randomUUID()}@test.local`, handle: randomUUID().slice(0, 12), displayName: name, creatorPlan: "UNLIMITED" } });
  userIds.push(u.id);
  return u;
}

async function setup(opts: { enabled?: boolean; percent?: number } = {}) {
  const seller = await makeUser("Seller");
  const buyer = await makeUser("Buyer Person");
  const referrer = await makeUser("Referrer");
  const product = await db.product.create({
    data: {
      creatorId: seller.id,
      type: "RELEASE",
      title: "Referral Test Release",
      description: "",
      priceKobo: PRICE,
      status: "PUBLISHED",
      referralsEnabled: opts.enabled ?? true,
      referralPercent: opts.percent ?? 20,
      stockPolicy: { create: { cap: null } },
    },
  });
  productIds.push(product.id);
  const link = await ensureProductReferrer(product.id, referrer.id);
  return { seller, buyer, referrer, product, link };
}

async function referredOrder(s: Awaited<ReturnType<typeof setup>>) {
  const ref = await resolveProductReferrer({ productId: s.product.id, code: s.link.code, buyerId: s.buyer.id });
  const order = await db.order.create({
    data: {
      buyerId: s.buyer.id,
      status: "PENDING",
      productReferrerId: ref?.id ?? null,
      promoterCommissionKobo: ref ? productReferralCommission(PRICE, ref.percent) : null,
      items: { create: { productId: s.product.id, priceKobo: PRICE, quantity: 1 } },
    },
  });
  await db.payment.create({ data: { orderId: order.id, processor: "bachs", processorRef: order.id, amountKobo: PRICE, status: "INITIATED" } });
  const p = await db.payment.findUniqueOrThrow({
    where: { orderId: order.id },
    include: { order: { include: { items: true, buyer: { select: { referredByAmbassadorId: true } } } } },
  });
  // Narrowed the same way the webhook route does.
  return { ...p, orderId: order.id, order: p.order! };
}

const sum = async (userId: string) => (await db.walletLedgerEntry.aggregate({ where: { userId }, _sum: { amountKobo: true } }))._sum.amountKobo ?? 0;

afterEach(async () => {
  const orders = await db.order.findMany({ where: { items: { some: { productId: { in: productIds } } } }, select: { id: true } });
  const orderIds = orders.map((o) => o.id);
  await db.walletLedgerEntry.deleteMany({ where: { userId: { in: userIds } } });
  await db.entitlement.deleteMany({ where: { productId: { in: productIds } } });
  await db.payment.deleteMany({ where: { orderId: { in: orderIds } } });
  await db.orderItem.deleteMany({ where: { orderId: { in: orderIds } } });
  await db.order.deleteMany({ where: { id: { in: orderIds } } });
  await db.productReferrer.deleteMany({ where: { productId: { in: productIds } } });
  await db.stockPolicy.deleteMany({ where: { productId: { in: productIds } } });
  await db.product.deleteMany({ where: { id: { in: productIds } } });
  await db.notification.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
  await db.user.deleteMany({ where: { id: { in: userIds } } });
  userIds.length = 0;
  productIds.length = 0;
});

describe("product referrals", () => {
  it("only lets an eligible referrer earn", async () => {
    const s = await setup();
    expect(await resolveProductReferrer({ productId: s.product.id, code: s.link.code, buyerId: s.buyer.id })).toMatchObject({ userId: s.referrer.id, percent: 20 });
    // Their own purchase.
    expect(await resolveProductReferrer({ productId: s.product.id, code: s.link.code, buyerId: s.referrer.id })).toBeNull();
    // The seller's own link.
    const sellerLink = await ensureProductReferrer(s.product.id, s.seller.id);
    expect(await resolveProductReferrer({ productId: s.product.id, code: sellerLink.code, buyerId: s.buyer.id })).toBeNull();
    // A link for another product.
    const other = await setup();
    expect(await resolveProductReferrer({ productId: s.product.id, code: other.link.code, buyerId: s.buyer.id })).toBeNull();
    // Referrals switched off.
    await db.product.update({ where: { id: s.product.id }, data: { referralsEnabled: false } });
    expect(await resolveProductReferrer({ productId: s.product.id, code: s.link.code, buyerId: s.buyer.id })).toBeNull();
  });

  it("pays the referrer once from the seller's share, and a refund takes it back", async () => {
    const s = await setup({ percent: 20 });
    const payment = await referredOrder(s);
    const verified = { id: `ch_${randomUUID()}`, status: "successful", amountKobo: PRICE };

    expect((await finalizePayment(payment, verified, {})).alreadyProcessed).toBe(false);
    expect((await finalizePayment(payment, verified, {})).alreadyProcessed).toBe(true);

    const commission = Math.round(PRICE * (await getCommissionRates()).RELEASE);
    const referral = productReferralCommission(PRICE, 20);
    expect(await sum(s.referrer.id)).toBe(referral);
    expect(await sum(s.seller.id)).toBe(PRICE - commission - referral);
    expect(await db.walletLedgerEntry.count({ where: { orderId: payment.orderId!, kind: "PROMOTER_CREDIT" } })).toBe(1);

    const mine = await getMyProductReferrals(s.product.id, s.referrer.id);
    expect(mine).toMatchObject({ successfulPurchases: 1, completedKobo: referral, peopleReferred: 1 });
    expect((await getProductReferralReport(s.product.id))?.totals).toMatchObject({ successfulPurchases: 1, completedKobo: referral });

    await db.$transaction((tx) => recordRefund(tx, { sellerId: s.seller.id, orderId: payment.orderId!, grossKobo: PRICE }));
    expect(await sum(s.referrer.id)).toBe(0);
    expect((await getMyProductReferrals(s.product.id, s.referrer.id)).completedKobo).toBe(0);
  });

  it("pays nothing when the payment fails", async () => {
    const s = await setup();
    const payment = await referredOrder(s);
    await finalizePayment(payment, { id: "ch_fail", status: "failed", amountKobo: PRICE }, {});
    expect(await sum(s.referrer.id)).toBe(0);
    expect((await db.order.findUniqueOrThrow({ where: { id: payment.orderId! } })).status).toBe("FAILED");
  });
});

import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { getTotalXgEarnedKobo } from "@/lib/live/xgEarnings";
// Imported from the client-safe constants file (single source of truth —
// see that file's own comment), not defined here, so the wallet page can
// quote the same number in its own copy without duplicating it. Re-exported
// too, so every existing `from "@/lib/commerce/ledger"` import of
// COMMISSION_RATE elsewhere in the app keeps working unchanged.
import {
  COMMISSION_RATE,
  EVENT_COMMISSION_RATE,
  commissionRateFor,
  ambassadorTierFor,
  DEFAULT_AMBASSADOR_TIER_RATES,
  type AmbassadorTier,
  type AmbassadorTierRateValue,
} from "@/lib/commerce/constants";
export { COMMISSION_RATE, commissionRateFor };

type CommissionRates = { RELEASE: number; BEAT: number; EVENT: number; MERCH: number };

// commissionRateFor() above is the *default* rate (COMMISSION_RATE/
// EVENT_COMMISSION_RATE from lib/commerce/constants.ts) — this is the live,
// moderator-editable one (PlatformSettings, SiteControlsPanel), which is
// what recordSale below actually charges. Takes the same transaction
// recordSale runs in when called from there, so the rate read and the
// ledger entries it produces are consistent within one atomic write; a
// plain db read (no tx) is fine for anything read-only, like display copy.
export async function getCommissionRates(client: Prisma.TransactionClient | typeof db = db): Promise<CommissionRates> {
  const row = await client.platformSettings.findUnique({ where: { id: "singleton" } });
  return {
    RELEASE: (row?.commissionReleasePercent ?? Math.round(COMMISSION_RATE * 100)) / 100,
    BEAT: (row?.commissionBeatPercent ?? Math.round(COMMISSION_RATE * 100)) / 100,
    MERCH: (row?.commissionMerchPercent ?? Math.round(COMMISSION_RATE * 100)) / 100,
    EVENT: (row?.commissionEventPercent ?? Math.round(EVENT_COMMISSION_RATE * 100)) / 100,
  };
}

// 7-day pending->available window, tied to the same-length refund window
// (DECISIONS.md). Only recordSale reads commissionRateFor()/COMMISSION_RATE —
// recordRefund below reverses whatever was actually charged on a given order,
// not today's rate, so past sales made under an old rate (or type) stay correct.
//
// Explicit ask, 2026-08-31, "for now": the hold itself is deactivated —
// recordSale below no longer sets a future availableAt, so a sale is
// withdrawable the moment it lands (still subject to the ₦1,000 minimum
// in lib/commerce/constants.ts). This constant, and the date-math that used
// it, are left in place rather than deleted so re-enabling the hold later
// is the one-line revert noted at that call site, not a rebuild. The
// takedown/gift-expiry reversal path (recordRefund, below) is unrelated to
// this and unchanged — that's a moderation safety mechanism, not the
// withdrawal-timing policy this toggles.
export const SETTLEMENT_WINDOW_DAYS = 7;

/**
 * Records a sale as immutable ledger entries (money is a ledger, never
 * a balance column — PRD §15): the gross credit to the seller, and the
 * platform's commission as a separate debit — plus, when applicable, a
 * ticket-promoter split (carved out of the seller's own net) and/or an
 * ambassador commission (carved out of the platform's own commission,
 * never the seller's). All settle together on the same schedule. Call
 * inside the same transaction that confirms stock and creates the
 * Entitlement, so a payment can never produce one without the others.
 */
export async function recordSale(
  tx: Prisma.TransactionClient,
  args: {
    sellerId: string;
    buyerId: string;
    orderId: string;
    grossKobo: number;
    productType: "RELEASE" | "BEAT" | "EVENT" | "MERCH";
    // Ticket promoter split (EVENT only, per-event — see EventPromoter):
    // carved out of the SELLER's own net proceeds.
    // `commissionKobo` (2026-11-11): fixed at checkout from the price paid
    // after discounts — % of price or flat per ticket, host's choice. Absent on
    // older orders, which keep the original % of the seller's net.
    promoter?: { userId: string; sharePercent: number; commissionKobo?: number | null };
    // Ambassador program (platform-wide — see AmbassadorApplication):
    // carved out of the PLATFORM's own commission share, never the
    // seller's. An ambassador earns on EITHER side of a sale they
    // referred a party to — the buyer's own referredByAmbassadorId and/or
    // the seller's — since "invite someone who buys" and "invite someone
    // who becomes a creator and sells" both count (explicit ask). Both can
    // be set on the same order (crediting the same or different
    // ambassadors); each is evaluated independently against that specific
    // referred person's own first-transaction status.
    buyerReferredByAmbassadorId?: string | null;
    sellerReferredByAmbassadorId?: string | null;
    // Creator plans (DECISIONS.md): when set, used instead of the live
    // per-type rate below — snapshotted at checkout time onto
    // Order.commissionOverrideKobo (app/api/orders/route.ts) from the
    // seller's CreatorPlan at that moment, so the amount actually charged to
    // the buyer and the amount actually deducted here always agree even if
    // the seller's plan changes in between. 0 for LIMITED (seller keeps
    // 100%); the buyer's added service charge for BUYER_PAYS_FEE (seller
    // still nets exactly their listed price, since grossKobo here already
    // includes that same service charge). Absent/undefined for UNLIMITED —
    // today's live-rate behavior, unchanged.
    commissionOverrideKobo?: number | null;
    // Featured-artist royalty splits (RELEASE only — ReleaseCollaborator,
    // ACCEPTED ROYALTY_SPLIT tags): each gets sharePercent of the seller's
    // net after commission, carved out of the SELLER's proceeds like a
    // promoter split, never the platform's.
    royaltySplits?: { artistId: string; sharePercent: number }[];
  },
) {
  // Settlement hold deactivated for launch (see SETTLEMENT_WINDOW_DAYS's own
  // comment) — revert to
  // `new Date(Date.now() + SETTLEMENT_WINDOW_DAYS * 24 * 60 * 60 * 1000)`
  // to bring the 7-day hold back.
  const availableAt: Date | null = null;
  const status = availableAt ? "PENDING" : "AVAILABLE";
  const rates = await getCommissionRates(tx);
  const commissionKobo =
    args.commissionOverrideKobo != null ? args.commissionOverrideKobo : Math.round(args.grossKobo * rates[args.productType]);
  // Never more than the seller actually nets on this sale.
  const promoterKobo = args.promoter
    ? Math.max(
        0,
        Math.min(
          args.grossKobo - commissionKobo,
          args.promoter.commissionKobo != null
            ? args.promoter.commissionKobo
            : Math.round((args.grossKobo - commissionKobo) * (args.promoter.sharePercent / 100)),
        ),
      )
    : 0;

  const entries: Prisma.WalletLedgerEntryCreateManyInput[] = [
    { userId: args.sellerId, orderId: args.orderId, amountKobo: args.grossKobo, kind: "SALE_CREDIT", status, availableAt },
    { userId: args.sellerId, orderId: args.orderId, amountKobo: -commissionKobo, kind: "COMMISSION_FEE", status, availableAt },
  ];
  if (args.promoter && promoterKobo > 0) {
    entries.push(
      { userId: args.sellerId, orderId: args.orderId, amountKobo: -promoterKobo, kind: "PROMOTER_FEE", status, availableAt },
      { userId: args.promoter.userId, orderId: args.orderId, amountKobo: promoterKobo, kind: "PROMOTER_CREDIT", status, availableAt },
    );
  }
  const netAfterCommissionKobo = args.grossKobo - commissionKobo;
  for (const split of args.royaltySplits ?? []) {
    const shareKobo = Math.round(netAfterCommissionKobo * (split.sharePercent / 100));
    if (shareKobo <= 0 || split.artistId === args.sellerId) continue;
    entries.push(
      { userId: args.sellerId, orderId: args.orderId, amountKobo: -shareKobo, kind: "ROYALTY_SPLIT_FEE", status, availableAt },
      { userId: split.artistId, orderId: args.orderId, amountKobo: shareKobo, kind: "ROYALTY_SPLIT_CREDIT", status, availableAt },
    );
  }
  await tx.walletLedgerEntry.createMany({ data: entries });

  if (args.buyerReferredByAmbassadorId) {
    await recordAmbassadorCommission(tx, {
      ambassadorId: args.buyerReferredByAmbassadorId,
      referredUserId: args.buyerId,
      orderId: args.orderId,
      grossKobo: args.grossKobo,
      commissionKobo,
    });
  }
  if (args.sellerReferredByAmbassadorId) {
    await recordAmbassadorCommission(tx, {
      ambassadorId: args.sellerReferredByAmbassadorId,
      referredUserId: args.sellerId,
      orderId: args.orderId,
      grossKobo: args.grossKobo,
      commissionKobo,
    });
  }
}

/**
 * Tips are never refunded, for any reason (explicit ask, 2026-11-07: "a tip
 * is a gift given and cannot be returned"). Every refund path — takedowns,
 * late sold-out payments, expired gifts — refunds only this much of a
 * payment, and passes the same figure to recordRefund, so the tip's
 * TIP_CREDIT/TIP_COMMISSION_FEE rows are never reversed. A tip-only order
 * (Order.isTipOnly) has nothing refundable at all.
 */
export function refundableKobo(paymentAmountKobo: number, tipKobo: number): number {
  return Math.max(paymentAmountKobo - tipKobo, 0);
}

/** Live, moderator-editable platform cut of a fan tip (SiteControlsPanel). */
export async function getTipCommissionRate(client: Prisma.TransactionClient | typeof db = db): Promise<number> {
  const row = await client.platformSettings.findUnique({ where: { id: "singleton" }, select: { commissionTipPercent: true } });
  return (row?.commissionTipPercent ?? Math.round(COMMISSION_RATE * 100)) / 100;
}

/**
 * Records a fan tip (explicit ask, 2026-11-06) — TIP_CREDIT to the artist and
 * the platform's cut as TIP_COMMISSION_FEE, never SALE_CREDIT/COMMISSION_FEE,
 * so tips stay out of every sales count and the ambassador/promoter splits.
 * A LIMITED-plan seller keeps 100% (their plan has no commission on sales
 * either); everyone else pays commissionTipPercent. Same settlement as a sale.
 */
export async function recordTip(
  tx: Prisma.TransactionClient,
  args: { sellerId: string; orderId: string; tipKobo: number; sellerPlan: string | null },
) {
  if (args.tipKobo <= 0) return;
  const rate = args.sellerPlan === "LIMITED" ? 0 : await getTipCommissionRate(tx);
  const commissionKobo = Math.round(args.tipKobo * rate);
  const base = { userId: args.sellerId, orderId: args.orderId, status: "AVAILABLE" as const, availableAt: null };
  await tx.walletLedgerEntry.createMany({
    data: [
      { ...base, amountKobo: args.tipKobo, kind: "TIP_CREDIT" },
      { ...base, amountKobo: -commissionKobo, kind: "TIP_COMMISSION_FEE" },
    ],
  });
}

/**
 * Sums every COMMISSION_FEE the platform has ever taken on an order where
 * either the buyer or the seller was one of this ambassador's referred
 * users — i.e. how much platform revenue this ambassador has generated,
 * from either side of a sale. Purely informational (shown on the
 * ambassador's own dashboard and the moderator panel) — tier is driven by
 * getAmbassadorActiveInviteCount below, not this figure.
 */
export async function getAmbassadorRevenueGeneratedKobo(
  client: Prisma.TransactionClient | typeof db,
  ambassadorId: string,
): Promise<number> {
  const result = await client.walletLedgerEntry.aggregate({
    where: {
      kind: "COMMISSION_FEE",
      order: {
        OR: [
          { buyer: { referredByAmbassadorId: ambassadorId } },
          { items: { some: { product: { creator: { referredByAmbassadorId: ambassadorId } } } } },
        ],
      },
    },
    _sum: { amountKobo: true },
  });
  return -(result._sum.amountKobo ?? 0);
}

/**
 * How many people this ambassador referred are "active" — have completed
 * at least one PAID order, either as the buyer or as the seller (i.e. they
 * published something and it sold). A raw signup with no transaction never
 * counts. Drives ambassadorTierFor() — see that function's own comment for
 * why this replaced a revenue-based threshold.
 */
export async function getAmbassadorActiveInviteCount(
  client: Prisma.TransactionClient | typeof db,
  ambassadorId: string,
): Promise<number> {
  return client.user.count({
    where: {
      referredByAmbassadorId: ambassadorId,
      OR: [
        { orders: { some: { status: "PAID" } } },
        { products: { some: { orderItems: { some: { order: { status: "PAID" } } } } } },
      ],
    },
  });
}

/**
 * Moderator-configurable, lazily-defaulted first-purchase/continuous rates
 * for a given tier — each a whole percent OF GROSS (see
 * recordAmbassadorCommission's own comment for why, not of the commission).
 */
export async function getAmbassadorTierRates(
  client: Prisma.TransactionClient | typeof db,
  tier: AmbassadorTier,
): Promise<AmbassadorTierRateValue> {
  const row = await client.ambassadorTierRate.findUnique({ where: { tier } });
  return row
    ? { firstPurchasePercent: row.firstPurchasePercent, continuousPercent: row.continuousPercent }
    : DEFAULT_AMBASSADOR_TIER_RATES[tier];
}

/**
 * Whether this PAID order is the very first transaction `userId` has ever
 * been party to — as a buyer OR as a seller (an item in the order belongs
 * to them). Order status is already flipped to PAID in the same
 * transaction before recordSale runs, so "this order is the only one" (a
 * count of 1) means it's their first. Drives which of a tier's two rates
 * (first-purchase vs. continuous) an ambassador earns for this specific
 * referred person — tracked once per person across BOTH buying and
 * selling, not separately per role.
 */
async function isFirstQualifyingTransaction(tx: Prisma.TransactionClient, userId: string): Promise<boolean> {
  const [priorAsBuyer, priorAsSeller] = await Promise.all([
    tx.order.count({ where: { buyerId: userId, status: "PAID" } }),
    tx.order.count({ where: { status: "PAID", items: { some: { product: { creatorId: userId } } } } }),
  ]);
  return priorAsBuyer + priorAsSeller <= 1;
}

/**
 * Automatic, per-sale credit to an ambassador when `referredUserId` (either
 * this order's buyer or its seller) is one of their referrals — carved out
 * of the platform's own commission on THIS sale, never the seller's net.
 *
 * firstPurchasePercent/continuousPercent (AmbassadorTierRate) are a whole
 * percent OF GROSS — explicit ask, 2026-09-15: a moderator types "2" and
 * means literally 2% of the sale, not 2% of whatever the commission happens
 * to be, so the split stays exactly what they set it to (e.g. "Gold keeps
 * 2, platform keeps 10" on a 12%-commission sale) even if the underlying
 * per-type commission rate is later changed. Always clamped to the
 * commissionKobo actually collected on this sale — never taken from the
 * seller's own net — which is also what stops firstPurchasePercent's
 * default of 12 (sized for the 12% RELEASE/BEAT/MERCH rate) from ever
 * overpaying an ambassador on a lower-commission sale, like a 5%-commission
 * EVENT ticket: the clamp caps it at that sale's own (smaller) commission.
 *
 * Pays the tier's firstPurchasePercent on referredUserId's first-ever
 * transaction (buying or selling, tracked as one combined "have they ever
 * transacted" state) and continuousPercent on every one after that. Tier
 * itself comes from the ambassador's active-invite count. No-ops (and
 * touches nothing) if the computed cut rounds to zero.
 */
async function recordAmbassadorCommission(
  tx: Prisma.TransactionClient,
  args: { ambassadorId: string; referredUserId: string; orderId: string; grossKobo: number; commissionKobo: number },
) {
  const [isFirst, activeInviteCount] = await Promise.all([
    isFirstQualifyingTransaction(tx, args.referredUserId),
    getAmbassadorActiveInviteCount(tx, args.ambassadorId),
  ]);
  const tier = ambassadorTierFor(activeInviteCount);
  const rates = await getAmbassadorTierRates(tx, tier);
  const percent = isFirst ? rates.firstPurchasePercent : rates.continuousPercent;
  const ambassadorKobo = Math.min(args.commissionKobo, Math.round(args.grossKobo * (percent / 100)));
  if (ambassadorKobo <= 0) return;

  await tx.walletLedgerEntry.create({
    data: {
      userId: args.ambassadorId,
      orderId: args.orderId,
      amountKobo: ambassadorKobo,
      kind: "AMBASSADOR_COMMISSION",
      status: "AVAILABLE",
      availableAt: null,
    },
  });
}

/**
 * Reverses a previously recorded sale: an immutable debit for the net
 * amount the seller actually received (gross minus commission minus any
 * promoter cut), so every entry recordSale created for this order nets to
 * zero regardless of whether it's settled yet — plus symmetric clawbacks
 * from a promoter and/or ambassador if this sale credited either of them.
 * Takes effect immediately (availableAt: null) rather than after the usual
 * settlement window — a seller (or promoter, or ambassador) holding funds
 * from a reversed sale owes them back now, not in 7 days. Used by the
 * copyright takedown path (PRD §14): "a takedown path plus a way to
 * reverse the associated payout."
 *
 * Reverses whatever was *actually* charged/credited on this specific
 * order — looked up from the entries recordSale created for it — rather
 * than recomputing from today's rates. Rates (commission %, an event's
 * promoter %, an ambassador's tier %) can all change between when a sale
 * settles and when it's later refunded or taken down; recomputing from
 * whatever they happen to be *now* would silently over- or under-reverse a
 * sale made under different rates. Both call sites only invoke this when
 * `payment` exists on the order, and recordSale (which always creates the
 * COMMISSION_FEE entry alongside SALE_CREDIT, in the same transaction) is
 * the only path that ever produces a paid order — so that entry existing
 * isn't optional to handle, it's guaranteed. PROMOTER_FEE/AMBASSADOR_
 * COMMISSION are optional, since not every sale has either.
 *
 * COMMISSION_FEE is summed, not read as a single row: a moderator's legacy
 * commission correction (app/api/admin/events/recompute-commission/
 * route.ts) writes an additional delta COMMISSION_FEE entry for an order
 * rather than editing the original (money is a ledger, never a mutable
 * balance) — summing here is what keeps a later refund/takedown correct
 * for an order that's been through that correction.
 */
export async function recordRefund(
  tx: Prisma.TransactionClient,
  args: { sellerId: string; orderId: string; grossKobo: number },
) {
  const [commissionEntries, promoterFeeEntry, ambassadorEntries, royaltyCreditEntries] = await Promise.all([
    // COMMISSION_FEE only — never TIP_COMMISSION_FEE: grossKobo excludes any
    // tip (refundableKobo), and the tip itself is never reversed.
    tx.walletLedgerEntry.findMany({ where: { orderId: args.orderId, kind: "COMMISSION_FEE" } }),
    tx.walletLedgerEntry.findFirst({ where: { orderId: args.orderId, kind: "PROMOTER_FEE" } }),
    // Up to two — a sale can credit an ambassador on the buyer's side, the
    // seller's side, or both (recordSale above), each its own row.
    tx.walletLedgerEntry.findMany({ where: { orderId: args.orderId, kind: "AMBASSADOR_COMMISSION" } }),
    // Featured artists' royalty shares on this order — each gives theirs back.
    tx.walletLedgerEntry.findMany({ where: { orderId: args.orderId, kind: "ROYALTY_SPLIT_CREDIT" } }),
  ]);
  if (commissionEntries.length === 0) throw new Error(`No COMMISSION_FEE entry found for order ${args.orderId}`);
  const commissionKobo = -commissionEntries.reduce((sum, e) => sum + e.amountKobo, 0);
  const promoterKobo = promoterFeeEntry ? -promoterFeeEntry.amountKobo : 0;
  const royaltyKobo = royaltyCreditEntries.reduce((sum, e) => sum + e.amountKobo, 0);
  const netKobo = args.grossKobo - commissionKobo - promoterKobo - royaltyKobo;

  const entries: Prisma.WalletLedgerEntryCreateManyInput[] = [
    { userId: args.sellerId, orderId: args.orderId, amountKobo: -netKobo, kind: "REFUND_DEBIT", status: "AVAILABLE", availableAt: null },
  ];

  if (promoterFeeEntry && promoterKobo > 0) {
    const promoterCreditEntry = await tx.walletLedgerEntry.findFirstOrThrow({
      where: { orderId: args.orderId, kind: "PROMOTER_CREDIT" },
    });
    entries.push({
      userId: promoterCreditEntry.userId,
      orderId: args.orderId,
      amountKobo: -promoterKobo,
      kind: "REFUND_DEBIT",
      status: "AVAILABLE",
      availableAt: null,
    });
  }

  for (const royaltyEntry of royaltyCreditEntries) {
    entries.push({
      userId: royaltyEntry.userId,
      orderId: args.orderId,
      amountKobo: -royaltyEntry.amountKobo,
      kind: "REFUND_DEBIT",
      status: "AVAILABLE",
      availableAt: null,
    });
  }

  for (const ambassadorEntry of ambassadorEntries) {
    entries.push({
      userId: ambassadorEntry.userId,
      orderId: args.orderId,
      amountKobo: -ambassadorEntry.amountKobo,
      kind: "REFUND_DEBIT",
      status: "AVAILABLE",
      availableAt: null,
    });
  }

  await tx.walletLedgerEntry.createMany({ data: entries });
}

// Available/pending are computed from `availableAt` at query time rather
// than trusted from the stored `status` column, so a balance is always
// correct the instant the settlement window elapses — no dependency on a
// sweep job having run recently. Entries with no availableAt (payout debits,
// which take effect immediately) count as available right away.
//
// Accepts an optional transaction client so a caller that needs to check
// the balance and then write a debit atomically (withdraw route) can run
// both inside the same `db.$transaction` — see that route for why this
// matters (a plain sequential check-then-write has a race window two
// near-simultaneous withdrawals could both slip through).
export async function getWalletBalances(userId: string, client: Prisma.TransactionClient | typeof db = db) {
  const now = new Date();
  const [available, pending] = await Promise.all([
    client.walletLedgerEntry.aggregate({
      where: { userId, OR: [{ availableAt: null }, { availableAt: { lte: now } }] },
      _sum: { amountKobo: true },
    }),
    client.walletLedgerEntry.aggregate({
      where: { userId, availableAt: { gt: now } },
      _sum: { amountKobo: true },
    }),
  ]);
  return {
    availableKobo: available._sum.amountKobo ?? 0,
    pendingKobo: pending._sum.amountKobo ?? 0,
  };
}

/**
 * Nets a credit kind (AMBASSADOR_COMMISSION or PROMOTER_CREDIT) against its
 * refund clawbacks, exactly rather than approximately: a clawback is always
 * written with the same (orderId, userId) as the credit it reverses (see
 * recordRefund above), and that pairing can never coincidentally collide
 * with an unrelated REFUND_DEBIT (a seller can't be their own promoter or
 * referring ambassador), so matching on it is safe.
 */
async function netOfClawbacks(client: Prisma.TransactionClient | typeof db, kind: "AMBASSADOR_COMMISSION" | "PROMOTER_CREDIT") {
  const credits = await client.walletLedgerEntry.findMany({
    where: { kind },
    select: { orderId: true, userId: true, amountKobo: true },
  });
  if (credits.length === 0) return 0;
  const clawbacks = await client.walletLedgerEntry.findMany({
    where: { kind: "REFUND_DEBIT", OR: credits.map((c) => ({ orderId: c.orderId, userId: c.userId })) },
    select: { orderId: true, userId: true, amountKobo: true },
  });
  const clawbackByKey = new Map(clawbacks.map((c) => [`${c.orderId}:${c.userId}`, c.amountKobo]));
  return credits.reduce((sum, c) => sum + c.amountKobo + (clawbackByKey.get(`${c.orderId}:${c.userId}`) ?? 0), 0);
}

/**
 * Membership referral commissions (2026-12-01), net of refund clawbacks —
 * reported apart from ticket promoters. A clawback is written with the same
 * (paymentId, userId) as the credit it reverses (lib/communities/refunds.ts),
 * and a referrer is never the community's owner, so matching on that pair is exact.
 */
async function membershipReferralNetKobo(client: Prisma.TransactionClient | typeof db) {
  const credits = await client.walletLedgerEntry.findMany({
    where: { kind: "MEMBERSHIP_REFERRAL_CREDIT" },
    select: { paymentId: true, userId: true, amountKobo: true },
  });
  const keyed = credits.filter((c): c is typeof c & { paymentId: string } => Boolean(c.paymentId));
  if (keyed.length === 0) return 0;
  const clawbacks = await client.walletLedgerEntry.findMany({
    where: { kind: "REFUND_DEBIT", OR: keyed.map((c) => ({ paymentId: c.paymentId, userId: c.userId })) },
    select: { paymentId: true, userId: true, amountKobo: true },
  });
  const clawbackByKey = new Map(clawbacks.map((c) => [`${c.paymentId}:${c.userId}`, c.amountKobo]));
  return keyed.reduce((sum, c) => sum + c.amountKobo + (clawbackByKey.get(`${c.paymentId}:${c.userId}`) ?? 0), 0);
}

/**
 * Platform-wide financial overview for the moderator dashboard — "everything
 * concerning finance" (explicit ask), not just the four headline figures.
 *
 * Headline:
 * - platformRevenueKobo: total commission ever collected across every sale
 *   (SUM of -COMMISSION_FEE), plus Billboard revenue (SUM of Billboard.paidKobo
 *   for every billboard that isn't REJECTED — a rejection is always a full
 *   refund for zero service rendered, unlike an order refund/takedown, so it's
 *   the one case actually excluded here). Billboard revenue is read from the
 *   Billboard table itself, not the ledger, since a Bachs-paid billboard has
 *   no WalletLedgerEntry footprint at all (see lib/commerce/billboards.ts) —
 *   reading BILLBOARD_FEE/BILLBOARD_REFUND from the ledger here too would
 *   double-count the wallet-paid ones. Commission itself is not reduced by
 *   refunds — a refund only ever gives back a seller's *net* (gross minus
 *   commission, see recordRefund's own comment), so the commission itself is
 *   kept by design, matching how this ledger has always behaved.
 * - netIncomeKobo: total transaction volume — all the money that has ever
 *   passed through the platform, gross, before any commission/split is
 *   taken out (SUM of SALE_CREDIT). Always >= platformRevenueKobo, since
 *   revenue is only the slice of this the platform itself keeps. Not
 *   reduced by refunds, same reasoning as platformRevenueKobo: a sale that
 *   happened still passed through the platform even if later reversed.
 * - owingKobo: total currently sitting in every real user's wallet
 *   (available + pending), not yet withdrawn — the platform's outstanding
 *   liability. Equal to summing every WalletLedgerEntry ever written: money
 *   taken as commission is never credited to any wallet row in the first
 *   place, so this sum nets out to exactly what's still owed to people,
 *   automatically correct across refunds without any special-casing.
 * - paidKobo: total actually paid out (Payout.status = PAID only — a
 *   PENDING/PROCESSING withdrawal hasn't left the platform yet, and a
 *   FAILED one never did).
 *
 * Breakdown:
 * - ambassadorCommissionsKobo / promoterPayoutsKobo: each net of clawbacks.
 * - billboardRevenueKobo: the Billboard-table slice of platformRevenueKobo
 *   above, broken out on its own so it's visible separately from ordinary
 *   commission.
 * - revenueByType: commission actually collected (from COMMISSION_FEE
 *   ledger rows, not recomputed from price*quantity*rate) per Product.type —
 *   always sums to exactly platformRevenueKobo's commission component.
 * - payoutsByStatus: count + gross amountKobo per Payout.status.
 * - refundedKobo: total seller-side REFUND_DEBIT (what sellers gave back,
 *   net of the commission the platform itself keeps on a refunded sale).
 * - liveRevenueKobo: Xoldout Live's margin — same "read the cash side from
 *   its own table, not the ledger" shape as billboardRevenueKobo, since a
 *   gift/paid-access/paid-request has no matching commission-style debit of
 *   its own — the platform's margin is realized entirely at XG top-up time,
 *   as the spread between what a buyer paid per XG and the creator payout
 *   rate (PlatformSettings.xgPayoutRateKobo, lib/live/xgEarnings.ts). Total
 *   successful XG top-up cash collected, minus everything owed to creators
 *   for XG they received: the legacy instant LIVE_*_CREDIT rows plus every
 *   XgEarning (converted or not — XG_EARNINGS_PAYOUT rows are just the
 *   converted subset of these, so they're deliberately not summed again).
 */
export async function getPlatformFinancials(client: Prisma.TransactionClient | typeof db = db) {
  const [
    commissionTotal,
    volumeTotal,
    ledgerTotal,
    paidTotal,
    ambassadorCommissionsKobo,
    promoterPayoutsKobo,
    billboardRevenueTotal,
    payoutGroups,
    commissionRows,
    refundRows,
    coinTopUpCashTotal,
    liveCreditTotal,
    xgEarnedKobo,
    membershipReferralRows,
    communityGross,
  ] = await Promise.all([
      // Community memberships count too (2026-12-02: they were missing from
      // Revenue and Net income): MEMBERSHIP_COMMISSION_FEE is XOLDOUT's cut,
      // MEMBERSHIP_CREDIT the gross a member paid.
      client.walletLedgerEntry.aggregate({ where: { kind: { in: ["COMMISSION_FEE", "TIP_COMMISSION_FEE", "MEMBERSHIP_COMMISSION_FEE"] } }, _sum: { amountKobo: true } }),
      client.walletLedgerEntry.aggregate({ where: { kind: { in: ["SALE_CREDIT", "TIP_CREDIT", "MEMBERSHIP_CREDIT"] } }, _sum: { amountKobo: true } }),
      client.walletLedgerEntry.aggregate({ _sum: { amountKobo: true } }),
      client.payout.aggregate({ where: { status: "PAID" }, _sum: { amountKobo: true } }),
      netOfClawbacks(client, "AMBASSADOR_COMMISSION"),
      netOfClawbacks(client, "PROMOTER_CREDIT"),
      // Read from the Billboard table, not the ledger — see this function's
      // own doc comment for why (a Bachs-paid billboard never touches the
      // ledger at all, so summing BILLBOARD_FEE here would both miss those
      // and double-count the wallet-paid ones).
      client.billboard.aggregate({ where: { status: { not: "REJECTED" } }, _sum: { paidKobo: true } }),
      client.payout.groupBy({ by: ["status"], _count: { _all: true }, _sum: { amountKobo: true } }),
      // Every COMMISSION_FEE row, joined to its order's product type — reads
      // the commission actually charged (recordSale's own computation, which
      // for MERCH includes the buyer's shipping fee in the commission base)
      // instead of independently recomputing priceKobo*quantity*rate here,
      // which used to silently exclude shipping and so undercount MERCH's
      // slice versus the real ledger total. Grouping by type this way also
      // means revenueByType always sums to exactly platformRevenueKobo's
      // commission component, by construction, with no way for the two to
      // drift apart again.
      client.walletLedgerEntry.findMany({
        where: { kind: { in: ["COMMISSION_FEE", "TIP_COMMISSION_FEE", "MEMBERSHIP_COMMISSION_FEE"] } },
        select: {
          kind: true,
          amountKobo: true,
          order: { select: { items: { take: 1, select: { product: { select: { type: true } } } } } },
        },
      }),
      // Every REFUND_DEBIT row for the order, so the seller's own can be
      // told apart from a promoter/ambassador clawback riding the same
      // order (see the refundedKobo comment below for why that matters).
      client.walletLedgerEntry.findMany({
        where: { kind: "REFUND_DEBIT" },
        select: {
          userId: true,
          amountKobo: true,
          order: { select: { items: { take: 1, select: { product: { select: { creatorId: true } } } } } },
        },
      }),
      client.payment.aggregate({ where: { coinTopUpUserId: { not: null }, status: "SUCCESSFUL" }, _sum: { amountKobo: true } }),
      client.walletLedgerEntry.aggregate({
        where: { kind: { in: ["LIVE_GIFT_CREDIT", "LIVE_ACCESS_CREDIT", "LIVE_REQUEST_CREDIT"] } },
        _sum: { amountKobo: true },
      }),
      getTotalXgEarnedKobo(client),
      membershipReferralNetKobo(client),
      client.walletLedgerEntry.aggregate({ where: { kind: "MEMBERSHIP_CREDIT" }, _sum: { amountKobo: true } }),
    ]);

  const revenueByType: Record<string, number> = {};
  for (const row of commissionRows) {
    const type = row.kind === "TIP_COMMISSION_FEE" ? "TIP" : row.kind === "MEMBERSHIP_COMMISSION_FEE" ? "MEMBERSHIP" : row.order?.items[0]?.product.type;
    if (!type) continue;
    revenueByType[type] = (revenueByType[type] ?? 0) - row.amountKobo;
  }

  const payoutsByStatus = Object.fromEntries(
    payoutGroups.map((g) => [g.status, { count: g._count._all, amountKobo: g._sum.amountKobo ?? 0 }]),
  );

  const billboardRevenueKobo = billboardRevenueTotal._sum.paidKobo ?? 0;
  const liveRevenueKobo = (coinTopUpCashTotal._sum.amountKobo ?? 0) - (liveCreditTotal._sum.amountKobo ?? 0) - xgEarnedKobo;
  const platformRevenueKobo = -(commissionTotal._sum.amountKobo ?? 0) + billboardRevenueKobo + liveRevenueKobo;
  return {
    platformRevenueKobo,
    billboardRevenueKobo,
    liveRevenueKobo,
    netIncomeKobo: volumeTotal._sum.amountKobo ?? 0,
    owingKobo: ledgerTotal._sum.amountKobo ?? 0,
    paidKobo: paidTotal._sum.amountKobo ?? 0,
    ambassadorCommissionsKobo,
    promoterPayoutsKobo,
    membershipReferralPayoutsKobo: membershipReferralRows,
    // Community memberships on their own: what members paid, and XOLDOUT's fee on it.
    communityGrossKobo: communityGross._sum.amountKobo ?? 0,
    communityFeeKobo: revenueByType.MEMBERSHIP ?? 0,
    revenueByType,
    payoutsByStatus,
    // A refunded order can have up to three REFUND_DEBIT rows (seller,
    // promoter, ambassador — recordRefund) — summing all of them would
    // triple-count the same refund. Keeping only the row whose userId
    // matches that order's own seller isolates the one row every refund
    // always has, so the total is exact, not an approximation.
    refundedKobo: -refundRows
      .filter((r) => r.order?.items[0]?.product.creatorId === r.userId)
      .reduce((sum, r) => sum + r.amountKobo, 0),
  };
}

import { randomBytes } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import type { Prisma } from "@/generated/prisma/client";
import { getOptionalUser } from "@/lib/auth/session";
import { db } from "@/lib/db";
import { reserveStock, confirmStock, releaseReservation } from "@/lib/commerce/stock";
import { GIFTABLE_TYPES, giftExpiresAt } from "@/lib/commerce/gifts";
import { buildTicketInfo } from "@/lib/commerce/tickets";
import { sendOrderConfirmationEmail } from "@/lib/email";
import { resolveGuestBuyer, activatePendingGuest } from "@/lib/commerce/guestCheckout";
import { isGuestEmailVerified } from "@/lib/commerce/guestVerification";
import { adminAuth } from "@/lib/firebase/admin";
import { computeCreatorPlanCheckout } from "@/lib/commerce/creatorPlans";
import { startProcessorCheckout } from "@/lib/commerce/processorCheckout";
import { PAY_WHAT_YOU_WANT_MIN_KOBO, MIN_TIP_KOBO, MAX_TIP_KOBO } from "@/lib/commerce/constants";
import { reserveVariant, confirmVariant, releaseVariant, variantLabel } from "@/lib/commerce/variants";
import { assertTicketLimit, resolveEventDiscount, promoterCommissionFor, MarketplaceError } from "@/lib/event/marketplace";
import { resolveProductReferrer, productReferralCommission } from "@/lib/commerce/productReferrals";
import { isExclusiveSnapshot, closeBeatAfterExclusive } from "@/lib/commerce/beatLicenses";


const shippingSchema = z.object({
  recipientName: z.string().min(1).max(120),
  phone: z.string().min(1).max(30),
  addressLine1: z.string().min(1).max(200),
  addressLine2: z.string().max(200).optional(),
  city: z.string().min(1).max(100),
  state: z.string().min(1).max(100),
  country: z.string().min(1).max(60).default("Nigeria"),
});

// Collected only when there's no Firebase session at all (guest checkout —
// "do not force a customer to create an account or log in before
// purchasing"). Name/email only, matching the doc's own minimal-checkout
// requirement — no username/password/profile step.
const guestSchema = z.object({
  name: z.string().trim().min(1).max(120),
  email: z.string().trim().toLowerCase().email(),
  // Proof the buyer entered the emailed code (POST /api/guest-checkout/
  // verify-code) — checked against `email` before any account is touched.
  verificationToken: z.string().optional(),
});

const bodySchema = z.object({
  // Required for a purchase. A tip needs either this (tip from a release
  // page) or tipCreatorId (tip from an artist's profile, no release at all).
  productId: z.string().min(1).optional(),
  tipCreatorId: z.string().min(1).optional(),
  shipping: shippingSchema.optional(),
  isGift: z.boolean().optional(),
  guest: guestSchema.optional(),
  // Ticket/merch group buys (explicit ask). Capped at 20 per checkout — a
  // sane real-world ceiling (matches common ticketing sites' per-order
  // limits), not a stock/business rule; raise it if that turns out too low.
  quantity: z.number().int().min(1).max(20).default(1),
  // Buyer-selected checkout processor — ignored for free (₦0) orders, which
  // never reach a processor at all. Bachs is the default (and, per
  // GatewayPickerSheet.tsx, the only buyer-visible option right now):
  // Flutterwave and Monnify's merchant accounts are still pending approval,
  // so a client that hasn't been updated to send this should land on the
  // processor that's actually live.
  gateway: z.enum(["flutterwave", "monnify", "bachs"]).default("bachs"),
  // Ticket promoter split (EVENT only, explicit ask) — the `?promo=<code>`
  // query param a promoter's share link carries (EventTierPicker). Resolved
  // against EventPromoter below; a stale/invalid/self-referral code is
  // silently ignored rather than blocking checkout.
  promoCode: z.string().optional(),
  // Product referral (2026-12-02, music/beats/merch): the ?ref= code from a
  // referrer's link (lib/commerce/productReferrals.ts). Ineligible codes are ignored.
  referralCode: z.string().trim().min(1).max(64).optional(),
  // Event discount code typed by the buyer (2026-11-11). Automatic offers apply without one.
  discountCode: z.string().trim().max(40).optional(),
  // Merch size/colour (MerchVariant) — required when the listing has variants.
  variantId: z.string().min(1).optional(),
  // Beat license tier (BeatLicense) and the buyer's agreement to its terms —
  // both required when the beat has tiers.
  licenseId: z.string().min(1).optional(),
  acceptedLicenseTerms: z.boolean().optional(),
  // "Let fans pay anything" releases (Product.payWhatYouWant): the price the
  // fan chose, in kobo. Must be at least the product's priceKobo floor
  // (never below PAY_WHAT_YOU_WANT_MIN_KOBO). Ignored for fixed-price items.
  payAmountKobo: z.number().int().positive().optional(),
  // Fan tip (explicit ask, 2026-11-06): extra on top of the purchase, or, with
  // tipOnly, the whole payment (the "Tip artist" button — nothing is bought).
  tipKobo: z.number().int().min(0).max(MAX_TIP_KOBO).default(0),
  tipOnly: z.boolean().default(false),
});

// RELEASE/BEAT stay single-copy — a digital single never had a reason to be
// bought twice by the same person. EVENT/MERCH are the ones this feature is
// actually for (explicit ask: "buy as many as possible of the tickets and
// merch").
const MULTI_UNIT_TYPES = new Set(["EVENT", "MERCH"]);

export async function POST(req: NextRequest) {
  try {
    const { productId, tipCreatorId, shipping, isGift = false, guest, quantity, gateway, promoCode, referralCode, discountCode, payAmountKobo, tipKobo, tipOnly, variantId, licenseId, acceptedLicenseTerms } =
      bodySchema.parse(await req.json());
    if (!tipOnly && !productId) return NextResponse.json({ error: "Missing product" }, { status: 400 });
    if (tipOnly && !productId && !tipCreatorId) return NextResponse.json({ error: "Who is this tip for?" }, { status: 400 });
    if (tipKobo > 0 && tipKobo < MIN_TIP_KOBO) {
      return NextResponse.json({ error: `The smallest tip is ₦${MIN_TIP_KOBO / 100}` }, { status: 400 });
    }
    if (tipOnly && tipKobo === 0) {
      return NextResponse.json({ error: "Enter a tip amount" }, { status: 400 });
    }

    // No Firebase session at all → guest checkout: resolve the account for
    // the (code-confirmed) email, rather than a bespoke "no account" order
    // shape — see lib/commerce/guestCheckout.ts for why. A brand-new email
    // only gets a hidden pending placeholder here; it becomes a real account
    // once payment succeeds. A free order "pays" right away, so it's
    // activated and signed in below; a paid one hands back guestOrderToken,
    // which the checkout return page uses to sign in once the order is PAID.
    const optionalUser = await getOptionalUser(req);
    let buyer;
    let customToken: string | null = null;
    let guestAccessToken: string | null = null;
    if (optionalUser) {
      buyer = optionalUser;
    } else {
      if (!guest) {
        return NextResponse.json({ error: "Sign in, or provide your name and email to continue as a guest" }, { status: 401 });
      }
      if (!(await isGuestEmailVerified(guest.email, guest.verificationToken))) {
        return NextResponse.json({ error: "Confirm your email with the code we sent before checking out", code: "EMAIL_NOT_VERIFIED" }, { status: 403 });
      }
      const { user, isPendingGuest } = await resolveGuestBuyer({ name: guest.name, email: guest.email });
      buyer = user;
      if (isPendingGuest) guestAccessToken = randomBytes(32).toString("hex");
    }

    // Standalone tip (explicit ask, 2026-11-07): no purchase needed, from a
    // release page or straight from the artist's profile. Nothing is bought,
    // so none of the stock/ownership/gift rules below apply. A release tip
    // keeps the release as one quantity-0 OrderItem (stock code and sales
    // counts skip it); a profile tip has no OrderItem at all.
    if (tipOnly) {
      let recipient: { id: string; displayName: string } | null = null;
      let tipProduct: { id: string; title: string } | null = null;
      if (productId) {
        const p = await db.product.findUnique({
          where: { id: productId },
          select: { id: true, title: true, type: true, status: true, creator: { select: { id: true, displayName: true } } },
        });
        if (!p || p.status !== "PUBLISHED" || p.type !== "RELEASE") {
          return NextResponse.json({ error: "Not available" }, { status: 404 });
        }
        recipient = p.creator;
        tipProduct = { id: p.id, title: p.title };
      } else {
        recipient = await db.user.findFirst({
          where: { id: tipCreatorId, pendingGuestAt: null, deletedAt: null },
          select: { id: true, displayName: true },
        });
        if (!recipient) return NextResponse.json({ error: "Artist not found" }, { status: 404 });
      }
      if (recipient.id === buyer.id) return NextResponse.json({ error: "You can't tip yourself" }, { status: 400 });

      try {
        const order = await db.order.create({
          data: {
            buyerId: buyer.id,
            status: "PENDING",
            guestAccessToken,
            isTipOnly: true,
            tipKobo,
            tipRecipientId: recipient.id,
            ...(tipProduct ? { items: { create: { productId: tipProduct.id, priceKobo: 0, quantity: 0 } } } : {}),
          },
        });
        await db.payment.create({
          data: { orderId: order.id, processor: gateway, processorRef: order.id, amountKobo: tipKobo, status: "INITIATED" },
        });
        const checkoutUrl = await startProcessorCheckout({
          gateway,
          txRef: order.id,
          amountKobo: tipKobo,
          customerEmail: buyer.email,
          customerName: buyer.displayName,
          redirectUrl: `${req.nextUrl.origin}/checkout/callback`,
          title: tipProduct ? `Tip · ${tipProduct.title}` : `Tip for ${recipient.displayName}`,
        });
        return NextResponse.json({ orderId: order.id, checkoutUrl, guestOrderToken: guestAccessToken }, { status: 201 });
      } catch (err) {
        console.error(err);
        return NextResponse.json({ error: "Could not start checkout" }, { status: 502 });
      }
    }
    if (!productId) return NextResponse.json({ error: "Missing product" }, { status: 400 });

    // Sellable types are added here as each one's purchase flow ships
    // (Beat/Merch now; Event has its own tier-as-Product purchase path).
    const product = await db.product.findUnique({
      where: { id: productId },
      include: { release: true, beat: true, merchItem: true, ticketTier: true, creator: { select: { creatorPlan: true } } },
    });
    const hasSubtype =
      product?.type === "RELEASE"
        ? Boolean(product.release)
        : product?.type === "BEAT"
          ? Boolean(product.beat)
          : product?.type === "MERCH"
            ? Boolean(product.merchItem)
            : product?.type === "EVENT"
              ? Boolean(product.ticketTier)
              : false;
    if (!product || product.status !== "PUBLISHED" || !hasSubtype) {
      return NextResponse.json({ error: "Not available" }, { status: 404 });
    }
    // Creator paused this tier (app/api/events/[id]/tiers/[tierId]'s PATCH) —
    // stops new sales without touching the Product/tickets already sold.
    if (product.type === "EVENT" && product.ticketTier?.pausedAt) {
      return NextResponse.json({ error: "This ticket isn't on sale right now" }, { status: 409 });
    }
    if (product.creatorId === buyer.id) {
      return NextResponse.json({ error: "You can't buy your own listing" }, { status: 400 });
    }

    // Beat license tiers (lib/commerce/licenseTerms.ts): pick one, agree to
    // its terms, pay its price. Name + full terms are snapshotted on the
    // order line so later edits never change what was bought.
    let license: { id: string; name: string; priceKobo: number; snapshot: Prisma.InputJsonValue } | null = null;
    if (product.type === "BEAT") {
      const licenses = await db.beatLicense.findMany({ where: { productId } });
      if (licenses.length > 0) {
        const picked = licenses.find((l) => l.id === licenseId);
        if (!picked) return NextResponse.json({ error: "Pick a license first" }, { status: 400 });
        if (acceptedLicenseTerms !== true) {
          return NextResponse.json({ error: `Agree to the ${picked.name} license terms to buy` }, { status: 400 });
        }
        license = {
          id: picked.id,
          name: picked.name,
          priceKobo: picked.priceKobo,
          snapshot: { formats: picked.formats, isExclusive: picked.isExclusive, terms: picked.terms } as Prisma.InputJsonValue,
        };
      }
    }

    // Pay-what-you-want: the fan's chosen price replaces priceKobo as the
    // per-unit price, never below the release's own floor (₦500 minimum).
    let unitPriceKobo = license ? license.priceKobo : product.priceKobo;
    if (product.payWhatYouWant) {
      const floorKobo = Math.max(product.priceKobo, PAY_WHAT_YOU_WANT_MIN_KOBO);
      unitPriceKobo = payAmountKobo ?? floorKobo;
      if (unitPriceKobo < floorKobo) {
        return NextResponse.json({ error: `The lowest you can pay for this is ₦${(floorKobo / 100).toLocaleString("en-NG")}` }, { status: 400 });
      }
      if (unitPriceKobo > MAX_TIP_KOBO) {
        return NextResponse.json({ error: "That amount is too high" }, { status: 400 });
      }
    }
    // Buying songs/beats/tickets as gifts is switched off (explicit ask,
    // 2026-10-08): unclaimed gifts expired and were refunded, which made
    // creators' sales counts go up and then back down. Gifts bought before
    // this keep working — claim links, the Library "Gifts" tab and the
    // expiry sweep (lib/commerce/gifts.ts) are untouched. To bring gifting
    // back, remove this check and restore the "Gift" buttons.
    if (isGift) {
      return NextResponse.json({ error: "Gifting isn't available right now" }, { status: 400 });
    }
    if (isGift && !GIFTABLE_TYPES.includes(product.type as (typeof GIFTABLE_TYPES)[number])) {
      return NextResponse.json({ error: "This can't be gifted" }, { status: 400 });
    }
    if (quantity > 1) {
      if (!MULTI_UNIT_TYPES.has(product.type)) {
        return NextResponse.json({ error: "Only one of this can be purchased" }, { status: 400 });
      }
      // A gift is for one specific claimant — "buy 5, gift all 5 to one
      // person" isn't a real scenario this needs to support.
      if (isGift) {
        return NextResponse.json({ error: "A gift can only be for one item" }, { status: 400 });
      }
    }
    // Creator-shipped fulfilment (DECISIONS.md): the platform only collects
    // the address here, at checkout time — it's stored on the Order
    // immediately (not deferred to the payment webhook) the same way
    // OrderItem already is, since it doesn't depend on payment succeeding.
    if (product.type === "MERCH" && !shipping) {
      return NextResponse.json({ error: "Shipping address is required" }, { status: 400 });
    }

    // Merch sizes & colours (lib/commerce/variants.ts): a listing with
    // variants needs one picked, and it must belong to this listing.
    let variant: { id: string; label: string } | null = null;
    if (product.type === "MERCH") {
      const variants = await db.merchVariant.findMany({ where: { productId }, select: { id: true, size: true, color: true } });
      if (variants.length > 0) {
        const picked = variants.find((v) => v.id === variantId);
        if (!picked) return NextResponse.json({ error: "Pick a size or colour first" }, { status: 400 });
        variant = { id: picked.id, label: variantLabel(picked) };
      }
    }

    // Ticket promoter split (EVENT only) — resolve the promo code against
    // this specific event's promoters. Invalid/missing/self-referral codes
    // (and any code on a non-EVENT product) are silently ignored, not an
    // error — a stale or copy-pasted-wrong link shouldn't block checkout.
    let promoterId: string | null = null;
    let promoterTerms: { sharePercent: number } | null = null;
    if (promoCode && product.type === "EVENT" && product.ticketTier) {
      const promoter = await db.eventPromoter.findUnique({
        where: { code: promoCode },
      });
      // Approved promoters only; never on their own purchase (2026-11-11).
      if (promoter && promoter.status === "APPROVED" && promoter.eventId === product.ticketTier.eventId && promoter.userId !== buyer.id) {
        promoterId = promoter.id;
        promoterTerms = { sharePercent: promoter.sharePercent };
      }
    }

    // Shipping fee is a flat per-order cost (explicit ask), not multiplied by
    // quantity — "one package, one shipping cost" for items shipped together.
    // Snapshotted onto MerchOrderFulfillment so a later fee edit never
    // changes what a past buyer paid (same pattern as OrderItem.priceKobo).
    // Events marketplace (2026-11-11): per-buyer ticket limits, then the
    // discount (typed code or best automatic offer) — both enforced here.
    let discountId: string | null = null;
    let discountKobo = 0;
    let promoterCommissionKobo: number | null = null;
    if (product.type === "EVENT" && product.ticketTier) {
      try {
        await assertTicketLimit({ buyerId: buyer.id, eventId: product.ticketTier.eventId, tierProductId: productId, quantity });
        const applied = await resolveEventDiscount({ eventId: product.ticketTier.eventId, tierProductId: productId, unitPriceKobo, quantity, code: discountCode });
        if (applied) {
          unitPriceKobo = applied.unitPriceKobo;
          discountId = applied.discount.id;
          discountKobo = applied.discountKobo;
        }
      } catch (err) {
        if (err instanceof MarketplaceError) return NextResponse.json({ error: err.message }, { status: 400 });
        throw err;
      }
      if (promoterId && promoterTerms) {
        const ev = await db.event.findUnique({ where: { id: product.ticketTier.eventId }, select: { promoterPayType: true, promoterFlatKobo: true } });
        promoterCommissionKobo = promoterCommissionFor({
          payType: ev?.promoterPayType ?? "PERCENT",
          sharePercent: promoterTerms.sharePercent,
          flatKobo: ev?.promoterFlatKobo ?? 0,
          ticketSubtotalKobo: unitPriceKobo * quantity,
          quantity,
        });
      }
    }

    // Product referral (music/beats/merch, 2026-12-02): the referrer's % of
    // the item price paid, fixed now and paid out as recordSale's promoter
    // split when the payment is confirmed. The buyer's own link and the
    // seller's never count (resolveProductReferrer).
    let productReferrerId: string | null = null;
    if (referralCode && product.type !== "EVENT") {
      const ref = await resolveProductReferrer({ productId, code: referralCode, buyerId: buyer.id });
      if (ref) {
        productReferrerId = ref.id;
        promoterCommissionKobo = productReferralCommission(unitPriceKobo * quantity, ref.percent);
      }
    }

    const shippingFeeKobo = product.type === "MERCH" ? (product.merchItem?.shippingFeeKobo ?? 0) : 0;
    const baseKobo = unitPriceKobo * quantity + shippingFeeKobo;
    // Creator plans (DECISIONS.md): a BUYER_PAYS_FEE seller's service charge
    // is added on top here, shown to the buyer as such (checkout UI) —
    // commissionOverrideKobo is snapshotted onto the Order below so
    // lib/commerce/confirmPayment.ts's finalizePayment charges the seller
    // (via recordSale) exactly what was actually collected, regardless of
    // any plan change between now and webhook confirmation.
    const planCheckout = await computeCreatorPlanCheckout(product.creator.creatorPlan, baseKobo, product.type);
    const { commissionOverrideKobo } = planCheckout;
    // A tip is added after the plan math: no service charge on a tip, and
    // recordTip takes its own cut separately (lib/commerce/ledger.ts).
    const amountKobo = planCheckout.amountKobo + tipKobo;

    // Repeat/multi-unit purchases are the whole point for EVENT/MERCH — this
    // guard now only protects RELEASE/BEAT, which never had a reason to be
    // bought twice by the same person.
    if (!isGift && !MULTI_UNIT_TYPES.has(product.type)) {
      const existing = await db.entitlement.findFirst({
        where: { userId: buyer.id, productId },
      });
      if (existing && !existing.revokedAt) {
        return NextResponse.json({ error: "You already own this" }, { status: 409 });
      }
    }

    const reservation = await reserveStock(productId, quantity);
    if (!reservation.ok) {
      return NextResponse.json({ error: "Sold out" }, { status: 409 });
    }
    if (variant && !(await reserveVariant(variant.id, quantity))) {
      await releaseReservation(productId, quantity);
      return NextResponse.json({ error: `${variant.label} is sold out` }, { status: 409 });
    }
    // Releases both holds (listing + size/colour) when checkout can't go ahead.
    const releaseHolds = async () => {
      await releaseReservation(productId, quantity);
      if (variant) await releaseVariant(variant.id, quantity);
    };

    // Free releases are a sale at ₦0 (PRD §7.1/§8): no payment processor
    // involved, entitlement granted immediately, still counted as a unit sold.
    // A free Merch listing with a nonzero shipping fee is NOT a ₦0 order —
    // it still owes the fee, so it falls through to the paid path below.
    if (amountKobo === 0) {
      try {
        const checkInCodes: string[] = [];
        const order = await db.$transaction(async (tx) => {
          const created = await tx.order.create({
            data: {
              buyerId: buyer.id,
              status: "PAID",
              isGift,
              promoterId,
              productReferrerId,
              promoterCommissionKobo,
              discountId,
              discountKobo,
              commissionOverrideKobo,
              items: {
                create: {
                  productId,
                  priceKobo: 0,
                  quantity,
                  variantId: variant?.id,
                  variantLabel: variant?.label,
                  licenseId: license?.id,
                  licenseName: license?.name,
                  licenseTerms: license?.snapshot,
                },
              },
              merchFulfillment: shipping ? { create: { ...shipping, shippingFeeKobo } } : undefined,
            },
          });
          if (isGift) {
            await tx.gift.create({
              data: { productId, giverId: buyer.id, orderId: created.id, expiresAt: giftExpiresAt() },
            });
          } else {
            for (let i = 0; i < quantity; i++) {
              const entitlement = await tx.entitlement.create({ data: { userId: buyer.id, productId, orderId: created.id } });
              if (product.type === "EVENT") {
                const checkIn = await tx.ticketCheckIn.create({ data: { entitlementId: entitlement.id } });
                checkInCodes.push(checkIn.code);
              }
            }
          }
          await confirmStock(productId, quantity, tx);
          if (variant) await confirmVariant(variant.id, quantity, tx);
          if (license && isExclusiveSnapshot(license.snapshot)) await closeBeatAfterExclusive(tx, productId);
          return created;
        });

        if (!isGift) {
          void sendOrderConfirmationEmail({
            to: buyer.email,
            buyerName: buyer.displayName,
            orderId: order.id,
            productTitle: product.title,
            priceKobo: 0,
            tickets: (await Promise.all(checkInCodes.map((code) => buildTicketInfo(productId, code)))).filter((t) => t !== null),
            productType: product.type,
          }).catch((err) => console.error("order confirmation email failed", err));
        }

        // A free order is "paid" the moment it exists — turn a pending guest
        // into a real account now and sign this browser in. Best-effort: the
        // order itself already stands, so a failure here is logged, not thrown.
        if (guestAccessToken) {
          try {
            const activated = await activatePendingGuest(buyer.id);
            if (activated) customToken = await adminAuth().createCustomToken(activated.firebaseUid);
          } catch (err) {
            console.error("guest activation after free order failed", buyer.id, err);
          }
        }

        return NextResponse.json({ free: true, orderId: order.id, customToken }, { status: 201 });
      } catch (err) {
        await releaseHolds();
        throw err;
      }
    }

    try {
      const order = await db.order.create({
        data: {
          buyerId: buyer.id,
          status: "PENDING",
          guestAccessToken,
          isGift,
          promoterId,
          productReferrerId,
          promoterCommissionKobo,
          discountId,
          discountKobo,
          commissionOverrideKobo,
          tipKobo,
          items: {
            create: {
              productId,
              priceKobo: unitPriceKobo,
              quantity,
              variantId: variant?.id,
              variantLabel: variant?.label,
              licenseId: license?.id,
              licenseName: license?.name,
              licenseTerms: license?.snapshot,
            },
          },
          merchFulfillment: shipping ? { create: { ...shipping, shippingFeeKobo } } : undefined,
        },
      });
      await db.payment.create({
        data: { orderId: order.id, processor: gateway, processorRef: order.id, amountKobo, status: "INITIATED" },
      });

      const checkoutUrl = await startProcessorCheckout({
        gateway,
        txRef: order.id,
        amountKobo,
        customerEmail: buyer.email,
        customerName: buyer.displayName,
        redirectUrl: `${req.nextUrl.origin}/checkout/callback`,
        title: product.title,
      });

      return NextResponse.json({ orderId: order.id, checkoutUrl, guestOrderToken: guestAccessToken }, { status: 201 });
    } catch (err) {
      await releaseHolds();
      console.error(err);
      return NextResponse.json({ error: "Could not start checkout" }, { status: 502 });
    }
  } catch (err) {
    if (err instanceof z.ZodError) return NextResponse.json({ error: err.issues }, { status: 400 });
    console.error(err);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}

import { NextRequest, NextResponse } from "next/server";
import { getOptionalUser } from "@/lib/auth/session";
import { db } from "@/lib/db";
import { downloadsEnabled } from "@/lib/audio/serveDownload";
import { getSellerServiceChargePercent } from "@/lib/commerce/creatorPlans";
import { hasActiveSubscription } from "@/lib/subscriptions/payments";

// Track list + preview windows are public browsing info — served to signed-out
// visitors too (entitled/isOwner just default false). Only /api/orders (the
// actual purchase) requires a signed-in user.
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const user = await getOptionalUser(req);
  const { id } = await params;

  const product = await db.product.findUnique({
    where: { id },
    include: { release: { include: { tracks: { orderBy: { order: "asc" } } } } },
  });
  if (!product || !product.release) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const entitlement = user ? await db.entitlement.findFirst({ where: { userId: user.id, productId: id } }) : null;
  const entitled = Boolean(entitlement && !entitlement.revokedAt);
  // Catalog subscriber (v2): streams this release in full without owning it.
  const subscribed = !entitled && (await hasActiveSubscription(user?.id, product.creatorId));

  return NextResponse.json({
    entitled,
    subscribed,
    // Lets the release page's Playlist chip add this purchase to a playlist.
    entitlementId: entitled && entitlement ? entitlement.id : null,
    isOwner: user ? product.creatorId === user.id : false,
    // Explicit ask: when a super-moderator turns real-file downloads off,
    // the Download button should disappear entirely (not just error on
    // click) — in-app streaming keeps working either way.
    downloadsEnabled: await downloadsEnabled(),
    // Creator plans (DECISIONS.md): null unless this seller is on
    // BUYER_PAYS_FEE, in which case the buyer sees this as an added
    // "service charge" before checkout (app/api/orders/route.ts charges the
    // exact same rate).
    serviceChargePercent: await getSellerServiceChargePercent(product.creatorId, "RELEASE"),
    // Product referrals (2026-12-02): "Refer & earn" on the page.
    referral: { enabled: product.referralsEnabled && product.status === "PUBLISHED", percent: product.referralPercent },
    tracks: product.release.tracks.map((t) => ({
      id: t.id,
      title: t.title,
      description: t.description,
      order: t.order,
      durationSec: t.durationSec,
      previewStartSec: t.previewStartSec,
      previewEndSec: t.previewEndSec,
      lyricsText: t.lyricsText,
    })),
  });
}

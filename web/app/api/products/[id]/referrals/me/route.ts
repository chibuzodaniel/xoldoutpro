import { NextRequest, NextResponse } from "next/server";
import { requireUser, AuthError } from "@/lib/auth/session";
import { db } from "@/lib/db";
import { ensureProductReferrer, getMyProductReferrals, REFERRAL_PRODUCT_TYPES } from "@/lib/commerce/productReferrals";

// The signed-in user's "Refer & earn" for one product (2026-12-02): their
// link (made the first time they open it), clicks, purchases, earnings and
// history. Loaded when the sheet opens, never polled.
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { user } = await requireUser(req);
    const { id } = await params;
    const product = await db.product.findUnique({
      where: { id },
      select: { id: true, title: true, type: true, status: true, creatorId: true, referralsEnabled: true, referralPercent: true },
    });
    if (!product || product.status === "DELETED" || !REFERRAL_PRODUCT_TYPES.has(product.type)) return NextResponse.json({ error: "Not found" }, { status: 404 });
    const isOwner = product.creatorId === user.id;
    const enabled = product.referralsEnabled && product.status === "PUBLISHED";
    if (enabled && !isOwner) await ensureProductReferrer(id, user.id);
    const mine = await getMyProductReferrals(id, user.id);
    const origin = req.nextUrl.origin.includes("localhost") ? req.nextUrl.origin : "https://www.xoldout.app";
    const path = product.type === "BEAT" ? "b" : product.type === "MERCH" ? "m" : "r";
    return NextResponse.json({
      product: { id: product.id, title: product.title },
      enabled,
      percent: product.referralPercent,
      isOwner,
      link: mine.code && enabled && !isOwner ? `${origin}/${path}/${id}?ref=${mine.code}` : null,
      ...mine,
    });
  } catch (err) {
    if (err instanceof AuthError) return NextResponse.json({ error: err.message }, { status: err.status });
    throw err;
  }
}

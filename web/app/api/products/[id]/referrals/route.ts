import { NextRequest, NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireUser, AuthError } from "@/lib/auth/session";
import { db } from "@/lib/db";
import { getProductReferralReport, MAX_PRODUCT_REFERRAL_PERCENT, MIN_PRODUCT_REFERRAL_PERCENT, REFERRAL_PRODUCT_TYPES } from "@/lib/commerce/productReferrals";

// Product referral settings and performance for the product's seller
// (2026-12-02, music/beats/merch — lib/commerce/productReferrals.ts).

async function ownedProduct(req: NextRequest, id: string) {
  const { user } = await requireUser(req);
  const product = await db.product.findUnique({ where: { id }, select: { id: true, creatorId: true, type: true, status: true } });
  if (!product || product.status === "DELETED") return { error: NextResponse.json({ error: "Not found" }, { status: 404 }) };
  if (product.creatorId !== user.id) return { error: NextResponse.json({ error: "Only the seller can manage referrals" }, { status: 403 }) };
  if (!REFERRAL_PRODUCT_TYPES.has(product.type)) {
    return { error: NextResponse.json({ error: "Tickets use the promoter settings in your event dashboard" }, { status: 400 }) };
  }
  return { product };
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const owned = await ownedProduct(req, id);
    if (owned.error) return owned.error;
    const report = await getProductReferralReport(id);
    if (!report) return NextResponse.json({ error: "Not found" }, { status: 404 });
    return NextResponse.json({ ...report, limits: { min: MIN_PRODUCT_REFERRAL_PERCENT, max: MAX_PRODUCT_REFERRAL_PERCENT } });
  } catch (err) {
    if (err instanceof AuthError) return NextResponse.json({ error: err.message }, { status: err.status });
    throw err;
  }
}

const patchSchema = z.object({
  enabled: z.boolean(),
  percent: z.number().int().min(MIN_PRODUCT_REFERRAL_PERCENT).max(MAX_PRODUCT_REFERRAL_PERCENT),
});

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const owned = await ownedProduct(req, id);
    if (owned.error) return owned.error;
    const parsed = patchSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
      return NextResponse.json({ error: `Set a commission between ${MIN_PRODUCT_REFERRAL_PERCENT}% and ${MAX_PRODUCT_REFERRAL_PERCENT}%.` }, { status: 400 });
    }
    // Applies to checkouts started from now on; each order keeps the commission it was started with.
    const updated = await db.product.update({
      where: { id },
      data: { referralsEnabled: parsed.data.enabled, referralPercent: parsed.data.percent },
      select: { referralsEnabled: true, referralPercent: true, type: true },
    });
    revalidatePath(`/${updated.type === "BEAT" ? "b" : updated.type === "MERCH" ? "m" : "r"}/${id}`);
    return NextResponse.json({ enabled: updated.referralsEnabled, percent: updated.referralPercent });
  } catch (err) {
    if (err instanceof AuthError) return NextResponse.json({ error: err.message }, { status: err.status });
    throw err;
  }
}

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";

// A visit through a product referral link (2026-12-02). Counted once per
// browser session per link (count: true, one indexed update); otherwise just
// says whose link it is. Unknown, disabled or wrong-product codes → referrer: null.
const schema = z.object({ code: z.string().trim().min(1).max(64), count: z.boolean().default(false) });

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const parsed = schema.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ referrer: null }, { status: 400 });
  const referrer = await db.productReferrer.findUnique({
    where: { code: parsed.data.code },
    select: { id: true, productId: true, user: { select: { displayName: true, handle: true } }, product: { select: { referralsEnabled: true, status: true } } },
  });
  if (!referrer || referrer.productId !== id || !referrer.product.referralsEnabled || referrer.product.status !== "PUBLISHED") return NextResponse.json({ referrer: null });
  if (parsed.data.count) await db.productReferrer.update({ where: { id: referrer.id }, data: { clickCount: { increment: 1 } } });
  return NextResponse.json({ referrer: { displayName: referrer.user.displayName, handle: referrer.user.handle } });
}

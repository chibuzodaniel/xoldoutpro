import { NextRequest, NextResponse } from "next/server";
import { requireUser, AuthError } from "@/lib/auth/session";
import { getViewer } from "@/lib/communities/server";
import { getCommunitySales } from "@/lib/communities/sales";
import { getMembershipCommissionRate, membershipFeePercent } from "@/lib/communities/payments";
import { MAX_REFERRAL_PERCENT, MIN_REFERRAL_PERCENT } from "@/lib/communities/referrals";

// Organiser dashboard → Sales & referrals (2026-12-01): every membership
// sale, sales by tier, who referred each buyer, commissions and the referral
// settings. Community admins can view; only the owner changes settings or
// refunds. Loaded when the tab is opened, never polled.
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { user } = await requireUser(req);
    const { id } = await params;
    const viewer = await getViewer(id, user.id);
    if (!viewer) return NextResponse.json({ error: "Not found" }, { status: 404 });
    if (!viewer.isAdmin) return NextResponse.json({ error: "Admins only" }, { status: 403 });
    const [report, rate, serviceFeePercent] = await Promise.all([getCommunitySales(id), getMembershipCommissionRate(), membershipFeePercent(viewer.group.creatorId)]);
    if (!report) return NextResponse.json({ error: "Not found" }, { status: 404 });
    return NextResponse.json({
      ...report,
      isOwner: viewer.isOwner,
      platformPercent: Math.round(rate * 100),
      // Owner on Buyer Pays Fee (2026-12-02): members pay this % on top and the owner keeps the full price.
      serviceFeePercent,
      limits: { min: MIN_REFERRAL_PERCENT, max: Math.min(MAX_REFERRAL_PERCENT, 100 - Math.round(rate * 100)) },
    });
  } catch (err) {
    if (err instanceof AuthError) return NextResponse.json({ error: err.message }, { status: err.status });
    throw err;
  }
}

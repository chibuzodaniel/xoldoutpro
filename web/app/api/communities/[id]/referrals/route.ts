import { NextRequest, NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireUser, AuthError } from "@/lib/auth/session";
import { db } from "@/lib/db";
import { getMembershipCommissionRate } from "@/lib/communities/payments";
import { MAX_REFERRAL_PERCENT, MIN_REFERRAL_PERCENT } from "@/lib/communities/referrals";

// Membership referral settings (2026-12-01). GET is public (the join page
// and community page show "earn N%"); PATCH is the community owner's.
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const group = await db.fanbaseGroup.findUnique({ where: { id }, select: { referralsEnabled: true, referralPercent: true, suspendedAt: true } });
  if (!group) return NextResponse.json({ error: "Not found" }, { status: 404 });
  return NextResponse.json({ enabled: group.referralsEnabled && !group.suspendedAt, percent: group.referralPercent });
}

const patchSchema = z.object({
  enabled: z.boolean(),
  percent: z.number().int().min(MIN_REFERRAL_PERCENT).max(MAX_REFERRAL_PERCENT),
});

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { user } = await requireUser(req);
    const { id } = await params;
    const parsed = patchSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: `Set a commission between ${MIN_REFERRAL_PERCENT}% and ${MAX_REFERRAL_PERCENT}%.` }, { status: 400 });
    const group = await db.fanbaseGroup.findUnique({ where: { id }, select: { creatorId: true, handle: true } });
    if (!group) return NextResponse.json({ error: "Not found" }, { status: 404 });
    if (group.creatorId !== user.id) return NextResponse.json({ error: "Only the community's owner can change referral settings" }, { status: 403 });
    // The referrer's cut comes out of what the owner nets after XOLDOUT's commission.
    const platformPercent = Math.round((await getMembershipCommissionRate()) * 100);
    if (parsed.data.percent > 100 - platformPercent) {
      return NextResponse.json({ error: `The commission can be at most ${100 - platformPercent}% (XOLDOUT takes ${platformPercent}%).` }, { status: 400 });
    }
    // Applies to checkouts started from now on; each referral keeps the % it started with.
    const updated = await db.fanbaseGroup.update({
      where: { id },
      data: { referralsEnabled: parsed.data.enabled, referralPercent: parsed.data.percent },
      select: { referralsEnabled: true, referralPercent: true },
    });
    // The join page is cached for 5 minutes; show the change there now.
    revalidatePath(`/join/${id}`);
    if (group.handle) revalidatePath(`/join/${group.handle}`);
    return NextResponse.json({ enabled: updated.referralsEnabled, percent: updated.referralPercent });
  } catch (err) {
    if (err instanceof AuthError) return NextResponse.json({ error: err.message }, { status: err.status });
    throw err;
  }
}

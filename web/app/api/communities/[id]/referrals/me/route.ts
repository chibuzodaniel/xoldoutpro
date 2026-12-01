import { NextRequest, NextResponse } from "next/server";
import { requireUser, AuthError } from "@/lib/auth/session";
import { db } from "@/lib/db";
import { ensureReferrer } from "@/lib/communities/referrals";
import { getMyReferrals } from "@/lib/communities/sales";

// The signed-in user's referral dashboard for one community (2026-12-01):
// their unique link (made the first time they open this), clicks, people
// referred, purchases, earnings and history. Any registered user can refer;
// the owner can't earn on their own community.
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { user } = await requireUser(req);
    const { id } = await params;
    const group = await db.fanbaseGroup.findUnique({
      where: { id },
      select: { id: true, name: true, handle: true, creatorId: true, referralsEnabled: true, referralPercent: true, suspendedAt: true },
    });
    if (!group) return NextResponse.json({ error: "Not found" }, { status: 404 });
    const isOwner = group.creatorId === user.id;
    const enabled = group.referralsEnabled && !group.suspendedAt;
    if (enabled && !isOwner) await ensureReferrer(id, user.id);
    const mine = await getMyReferrals(id, user.id);
    const origin = req.nextUrl.origin.includes("localhost") ? req.nextUrl.origin : "https://www.xoldout.app";
    return NextResponse.json({
      community: { id: group.id, name: group.name },
      enabled,
      percent: group.referralPercent,
      isOwner,
      link: mine.code && enabled && !isOwner ? `${origin}/join/${group.handle ?? group.id}?ref=${mine.code}` : null,
      ...mine,
    });
  } catch (err) {
    if (err instanceof AuthError) return NextResponse.json({ error: err.message }, { status: err.status });
    throw err;
  }
}

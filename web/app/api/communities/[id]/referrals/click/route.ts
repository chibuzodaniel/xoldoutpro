import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";

// A visit through a membership referral link (2026-12-01). The join page
// calls this once per browser session per link with count: true (one indexed
// update), and again without counting when it needs the referrer's name for
// checkout. Unknown, disabled or wrong-community codes get referrer: null.
const schema = z.object({ code: z.string().trim().min(1).max(64), count: z.boolean().default(false) });

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const parsed = schema.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ referrer: null }, { status: 400 });
  const referrer = await db.communityReferrer.findUnique({
    where: { code: parsed.data.code },
    select: { id: true, groupId: true, user: { select: { displayName: true, handle: true } }, group: { select: { id: true, handle: true, referralsEnabled: true, suspendedAt: true } } },
  });
  // The join page may be opened by id or by handle.
  const sameCommunity = referrer && (referrer.group.id === id || (referrer.group.handle && referrer.group.handle === id.toLowerCase()));
  if (!referrer || !sameCommunity || !referrer.group.referralsEnabled || referrer.group.suspendedAt) return NextResponse.json({ referrer: null });
  if (parsed.data.count) await db.communityReferrer.update({ where: { id: referrer.id }, data: { clickCount: { increment: 1 } } });
  return NextResponse.json({ referrer: { displayName: referrer.user.displayName, handle: referrer.user.handle } });
}

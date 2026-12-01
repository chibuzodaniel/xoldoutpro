import { NextRequest, NextResponse } from "next/server";
import { requireUser, AuthError } from "@/lib/auth/session";
import { MembershipRefundError, refundMembershipPayment } from "@/lib/communities/refunds";

// Owner refunds one membership payment (lib/communities/refunds.ts).
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string; paymentId: string }> }) {
  try {
    const { user } = await requireUser(req);
    const { id, paymentId } = await params;
    const result = await refundMembershipPayment({ groupId: id, paymentId, actorId: user.id });
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    if (err instanceof AuthError) return NextResponse.json({ error: err.message }, { status: err.status });
    if (err instanceof MembershipRefundError) return NextResponse.json({ error: err.message }, { status: err.status });
    console.error(err);
    return NextResponse.json({ error: "Couldn't refund this payment" }, { status: 500 });
  }
}

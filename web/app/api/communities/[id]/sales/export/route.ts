import { NextRequest, NextResponse } from "next/server";
import { requireUser, AuthError } from "@/lib/auth/session";
import { getViewer } from "@/lib/communities/server";
import { getCommunitySales, naira, toCsv } from "@/lib/communities/sales";

// CSV exports for the organiser dashboard (2026-12-01): ?type=sales (every
// membership sale) or ?type=referrals (every referral and its commission).
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { user } = await requireUser(req);
    const { id } = await params;
    const viewer = await getViewer(id, user.id);
    if (!viewer) return NextResponse.json({ error: "Not found" }, { status: 404 });
    if (!viewer.isAdmin) return NextResponse.json({ error: "Admins only" }, { status: 403 });
    const report = await getCommunitySales(id);
    if (!report) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const type = req.nextUrl.searchParams.get("type") === "referrals" ? "referrals" : "sales";
    const csv =
      type === "sales"
        ? toCsv(
            ["Date", "Buyer", "Buyer email", "Tier", "Type", "Amount (NGN)", "Status", "Refunded at", "Referred by", "Referral commission (NGN)", "Payment reference"],
            report.sales.map((s) => [
              s.date,
              s.buyer?.displayName ?? "",
              viewer.isOwner ? (s.buyer?.email ?? "") : "",
              s.plan,
              s.kind,
              naira(s.amountKobo),
              s.status,
              s.refundedAt ?? "",
              s.referrer ? `${s.referrer.displayName} (@${s.referrer.handle})` : "",
              naira(s.commissionKobo),
              s.reference ?? "",
            ]),
          )
        : toCsv(
            ["Date", "Referrer", "Buyer", "Tier", "Amount (NGN)", "Share %", "Commission (NGN)", "Status"],
            report.referralHistory.map((r) => [
              r.date,
              r.referrer ? `${r.referrer.displayName} (@${r.referrer.handle})` : "",
              r.buyer?.displayName ?? "",
              r.plan,
              naira(r.amountKobo),
              r.sharePercent,
              naira(r.commissionKobo),
              r.status,
            ]),
          );
    const slug = report.community.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "community";
    return new NextResponse(csv, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${slug}-${type}-${new Date().toISOString().slice(0, 10)}.csv"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    if (err instanceof AuthError) return NextResponse.json({ error: err.message }, { status: err.status });
    throw err;
  }
}

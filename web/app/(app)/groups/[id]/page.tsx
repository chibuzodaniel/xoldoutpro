import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { db } from "@/lib/db";
import { buildOgMetadata } from "@/lib/og";
import { CommunityPage } from "@/components/communities/CommunityPage";

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const { id } = await params;
  const group = await db.fanbaseGroup.findUnique({
    where: { id },
    select: { name: true, description: true, coverImageUrl: true },
  });
  if (!group) return {};
  return buildOgMetadata({
    title: `${group.name} on XOLDOUT`,
    description: group.description || `Join ${group.name}, a community on XOLDOUT.`,
    imageUrl: group.coverImageUrl,
    path: `/groups/${id}`,
  });
}

// Communities: the community page with its Timeline (2026-11-11 — channels
// replaced). Old ?channel= links from notifications open the Timeline too.
export default async function GroupDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ channel?: string }>;
}) {
  const [{ id }, { channel }] = await Promise.all([params, searchParams]);
  void channel;
  // A link by handle (/groups/redhouseclub, as the join page advertises it):
  // send it to the id address everything else here uses. Ids never match
  // the handle pattern, so a normal id link costs no query.
  if (/^[a-z0-9_.]{3,30}$/i.test(id) && !/^c[a-z0-9]{24}$/.test(id)) {
    const byHandle = await db.fanbaseGroup.findFirst({ where: { handle: id.toLowerCase() }, select: { id: true } });
    if (byHandle) redirect(`/groups/${byHandle.id}`);
  }
  return <CommunityPage id={id} />;
}

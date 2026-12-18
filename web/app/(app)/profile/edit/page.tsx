"use client";

import { useCallback, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { signOut } from "firebase/auth";
import { useAuth, type AppUser } from "@/components/auth/AuthProvider";
import { firebaseAuth } from "@/lib/firebase/client";
import { apiFetch } from "@/lib/api";
import { uploadImage } from "@/lib/uploadImage";
import { CountryPicker } from "@/components/currency/CountryPicker";
import { ImageCropModal } from "@/components/upload/ImageCropModal";
import { DeleteAccountSheet } from "@/components/profile/DeleteAccountSheet";
import { PlanPickerSheet } from "@/components/plans/PlanPickerSheet";
import { BackHeader } from "@/components/ui/BackHeader";
import { useToast } from "@/components/ui/ToastProvider";
import { LoadingSpinner } from "@/components/ui/LoadingSpinner";
import { PushStatusNotice } from "@/components/push/PushStatusNotice";
import { BottomSheet } from "@/components/ui/BottomSheet";
import { safePath } from "@/lib/returnTo";


const PLAN_LABEL: Record<NonNullable<AppUser["creatorPlan"]>, string> = {
  UNLIMITED: "Unlimited",
  BUYER_PAYS_FEE: "Buyer Pays Fee",
  LIMITED: "Limited",
};

export default function EditProfilePage() {
  const router = useRouter();
  const toast = useToast();
  const { appUser, refreshAppUser } = useAuth();

  const [handle, setHandle] = useState(appUser?.handle ?? "");
  const [displayName, setDisplayName] = useState(appUser?.displayName ?? "");
  const [bio, setBio] = useState(appUser?.bio ?? "");
  const [tags, setTags] = useState<string[]>(appUser?.tags ?? []);
  const [tagInput, setTagInput] = useState("");
  const [avatarFile, setAvatarFile] = useState<File | null>(null);
  const [coverFile, setCoverFile] = useState<File | null>(null);
  const [avatarPreview, setAvatarPreview] = useState<string | null>(appUser?.avatarUrl ?? null);
  const [coverPreview, setCoverPreview] = useState<string | null>(appUser?.coverUrl ?? null);
  const [cropTarget, setCropTarget] = useState<{ file: File; kind: "avatar" | "cover" } | null>(null);
  const [digestSubscribed, setDigestSubscribed] = useState(appUser?.emailDigestSubscribed ?? false);
  const [digestBusy, setDigestBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [deleteSheetOpen, setDeleteSheetOpen] = useState(false);
  const [planSheetOpen, setPlanSheetOpen] = useState(false);

  function addTag() {
    const t = tagInput.trim();
    if (!t || tags.includes(t) || tags.length >= 8) return;
    setTags((cur) => [...cur, t]);
    setTagInput("");
  }

  function removeTag(tag: string) {
    setTags((cur) => cur.filter((t) => t !== tag));
  }



  async function handleToggleDigest() {
    setDigestBusy(true);
    const next = !digestSubscribed;
    try {
      const res = await apiFetch("/api/me", { method: "PATCH", body: JSON.stringify({ emailDigestSubscribed: next }) });
      if (res.ok) setDigestSubscribed(next);
    } finally {
      setDigestBusy(false);
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      // Links are edited on /profile/links now (link-in-bio, 2026-11-09), so
      // this form no longer sends socialLinks — it can't overwrite them.
      const patchRes = await apiFetch("/api/me", {
        method: "PATCH",
        body: JSON.stringify({ handle, displayName, bio, tags }),
      });
      if (!patchRes.ok) {
        const data = await patchRes.json().catch(() => ({}));
        throw new Error(typeof data.error === "string" ? data.error : "Could not save profile");
      }
      if (avatarFile) {
        const key = await uploadImage(avatarFile, "avatar");
        await apiFetch("/api/me/avatar", { method: "POST", body: JSON.stringify({ key }) });
      }
      if (coverFile) {
        const key = await uploadImage(coverFile, "cover");
        await apiFetch("/api/me/cover", { method: "POST", body: JSON.stringify({ key }) });
      }
      await refreshAppUser();
      toast.success("Profile saved.");
      // ?next= (e.g. a new member sent here from their community welcome, 2026-11-17) goes back there.
      router.push(safePath(new URLSearchParams(window.location.search).get("next")) ?? "/profile");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Something went wrong");
    } finally {
      setBusy(false);
    }
  }

  const [logoutOpen, setLogoutOpen] = useState(false);
  const closeLogout = useCallback(() => setLogoutOpen(false), []);

  async function handleLogout() {
    // Logging out lands on Discover (explicit ask, 2026-12-18), as a full page
    // load: it wins over the app shell's own signed-out redirect to /login,
    // and leaves no state from the old session behind.
    if (firebaseAuth) await signOut(firebaseAuth).catch(() => {});
    window.location.replace("/discover");
  }

  if (!appUser) return <LoadingSpinner full size="lg" />;

  return (
    <div className="pb-10">
      <BackHeader title="Settings" />

      <form onSubmit={handleSubmit} className="px-4 flex flex-col gap-8 max-w-sm mx-auto">
        <div className="flex flex-col gap-4">
          <h2 className="text-[12px] font-bold uppercase tracking-widest text-ink-3">Photos</h2>
          <div className="flex flex-col gap-1">
            <label className="text-[12px] uppercase tracking-widest text-ink-3">Cover photo</label>
            <label className="flex h-24 w-full items-center justify-center rounded-lg border border-dashed border-line bg-surface cursor-pointer overflow-hidden">
              {coverPreview ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={coverPreview} alt="Cover preview" className="h-full w-full object-cover" />
              ) : (
                <span className="text-xs text-ink-3">Add cover photo</span>
              )}
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) setCropTarget({ file, kind: "cover" });
                  e.target.value = "";
                }}
              />
            </label>
          </div>
          <div className="flex flex-col gap-1">
            <label className="text-[12px] uppercase tracking-widest text-ink-3">Avatar</label>
            <label className="flex h-20 w-20 items-center justify-center rounded-full border border-dashed border-line bg-surface cursor-pointer overflow-hidden">
              {avatarPreview ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={avatarPreview} alt="Avatar preview" className="h-full w-full object-cover" />
              ) : (
                <span className="text-xs text-ink-3">Add</span>
              )}
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) setCropTarget({ file, kind: "avatar" });
                  e.target.value = "";
                }}
              />
            </label>
          </div>
        </div>

        {cropTarget && (
          <ImageCropModal
            file={cropTarget.file}
            aspect={cropTarget.kind === "avatar" ? 1 : 3}
            cropShape={cropTarget.kind === "avatar" ? "round" : "rect"}
            outputWidth={cropTarget.kind === "avatar" ? 512 : 1200}
            outputHeight={cropTarget.kind === "avatar" ? 512 : 400}
            onCancel={() => setCropTarget(null)}
            onConfirm={(cropped) => {
              if (cropTarget.kind === "avatar") {
                setAvatarFile(cropped);
                setAvatarPreview(URL.createObjectURL(cropped));
              } else {
                setCoverFile(cropped);
                setCoverPreview(URL.createObjectURL(cropped));
              }
              setCropTarget(null);
            }}
          />
        )}

        <div className="flex flex-col gap-4">
          <h2 className="text-[12px] font-bold uppercase tracking-widest text-ink-3">Profile</h2>
          <div className="flex flex-col gap-1">
            <label className="text-[12px] uppercase tracking-widest text-ink-3">Handle</label>
            <input
              value={handle}
              onChange={(e) => setHandle(e.target.value.toLowerCase())}
              required
              minLength={3}
              maxLength={24}
              pattern="[a-z0-9_]+"
              className="rounded-lg border border-line bg-surface px-4 py-3 text-sm outline-none transition-colors duration-150 focus:border-red"
            />
          </div>
          <div className="flex flex-col gap-1">
            <label className="text-[12px] uppercase tracking-widest text-ink-3">Display name</label>
            <input
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              required
              maxLength={60}
              className="rounded-lg border border-line bg-surface px-4 py-3 text-sm outline-none transition-colors duration-150 focus:border-red"
            />
          </div>
        </div>

        <div className="flex flex-col gap-2">
          <h2 className="text-[12px] font-bold uppercase tracking-widest text-ink-3">Bio</h2>
          <textarea
            value={bio}
            onChange={(e) => setBio(e.target.value)}
            maxLength={280}
            rows={3}
            className="rounded-lg border border-line bg-surface px-4 py-3 text-sm outline-none transition-colors duration-150 focus:border-red resize-none"
          />
        </div>

        <div className="flex flex-col gap-2">
          <h2 className="text-[12px] font-bold uppercase tracking-widest text-ink-3">Tags</h2>
          <div className="flex flex-wrap gap-2 mb-1">
            {tags.map((tag) => (
              <span key={tag} className="flex items-center gap-1.5 rounded-full border border-line px-3 py-1.5 text-xs">
                {tag}
                <button type="button" onClick={() => removeTag(tag)} className="text-ink-3" aria-label={`Remove ${tag}`}>
                  ×
                </button>
              </span>
            ))}
          </div>
          <div className="flex gap-2">
            <input
              value={tagInput}
              onChange={(e) => setTagInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  addTag();
                }
              }}
              placeholder="Add a tag (e.g. Producer)"
              maxLength={24}
              className="flex-1 rounded-lg border border-line bg-surface px-3 py-2 text-sm outline-none transition-colors duration-150 focus:border-red"
            />
            <button
              type="button"
              onClick={addTag}
              className="rounded-lg border border-line px-4 text-sm font-semibold"
            >
              Add
            </button>
          </div>
        </div>

        <div className="flex flex-col gap-2">
          <h2 className="text-[12px] font-bold uppercase tracking-widest text-ink-3">Links</h2>
          <Link href="/profile/links" className="flex items-center justify-between rounded-xl border border-line bg-surface px-4 py-3">
            <span>
              <span className="block text-sm font-semibold">Manage links</span>
              <span className="block text-xs text-ink-3">
                {appUser?.socialLinks.length ? `${appUser.socialLinks.length} link${appUser.socialLinks.length === 1 ? "" : "s"}` : "Add your socials, music and website"}
              </span>
            </span>
            <span className="text-ink-3">›</span>
          </Link>
        </div>

        <button
          type="submit"
          disabled={busy}
          className="rounded-lg bg-red px-4 py-3.5 text-sm font-semibold text-white disabled:opacity-50"
        >
          {busy ? "Saving…" : "Save Changes"}
        </button>
      </form>

      <div className="px-4 max-w-sm mx-auto mt-8">
        <Link
          href="/verification"
          className="flex items-center justify-between rounded-lg border border-line px-4 py-3.5 text-sm font-semibold mb-4"
        >
          {appUser.isVerified ? "Verification" : "Get verified"}
          <span className="text-ink-3">›</span>
        </Link>

        <button
          type="button"
          onClick={() => setPlanSheetOpen(true)}
          className="flex w-full items-center justify-between rounded-lg border border-line px-4 py-3.5 text-sm font-semibold mb-8"
        >
          <span>Creator plan: {appUser.creatorPlan ? PLAN_LABEL[appUser.creatorPlan] : "Not chosen"}</span>
          <span className="text-ink-3 font-normal">Change ›</span>
        </button>

        <h2 className="text-[12px] font-bold uppercase tracking-widest text-ink-3 mb-3">Push Notifications</h2>
        <PushStatusNotice showWhenOn className="mb-8" />

        <h2 className="text-[12px] font-bold uppercase tracking-widest text-ink-3 mb-3">Country &amp; Currency</h2>
        <CountryPicker />

        <h2 className="text-[12px] font-bold uppercase tracking-widest text-ink-3 mb-3">Email Digest</h2>
        <div className="flex items-center justify-between gap-4 rounded-xl border border-line bg-surface p-4 mb-8">
          <div>
            <p className="text-sm font-semibold mb-0.5">Best-sellers, by email</p>
            <p className="text-xs text-ink-3">Weekly, monthly, and yearly top songs plus a few things worth checking out.</p>
          </div>
          <button
            type="button"
            onClick={handleToggleDigest}
            disabled={digestBusy}
            aria-pressed={digestSubscribed}
            className="relative h-6 w-11 rounded-full shrink-0 border border-line bg-surface-2 transition-colors disabled:opacity-50"
          >
            {/* left-0 is load-bearing: buttons center inline content, so without an
                explicit left the dot's static position lands off-center and the
                translate-x-0.5/-5 offsets miss the 42px padding box. */}
            <span
              className={`absolute left-0 top-0.5 h-5 w-5 rounded-full transition-[transform,background-color] ${
                digestSubscribed ? "translate-x-5 bg-red" : "translate-x-0.5 bg-white"
              }`}
            />
          </button>
        </div>

        <button
          onClick={() => setLogoutOpen(true)}
          className="w-full rounded-lg border border-line px-4 py-3.5 text-sm font-semibold text-red-soft"
        >
          Log Out
        </button>

        <h2 className="text-[12px] font-bold uppercase tracking-widest text-ink-3 mb-3 mt-8">Danger Zone</h2>
        <button
          onClick={() => setDeleteSheetOpen(true)}
          className="w-full rounded-lg border border-red-soft px-4 py-3.5 text-sm font-semibold text-red-soft transition-colors duration-150 hover:bg-red-soft/10"
        >
          Delete Account
        </button>
      </div>

      {/* Log out confirmation (v2, design/v2-prototype). */}
      <BottomSheet open={logoutOpen} onClose={closeLogout} title="Log out?">
        <div className="flex flex-col gap-3 px-5 pb-2">
          <p className="text-sm text-ink-3">You can sign back in any time with your email or Google.</p>
          <button type="button" onClick={closeLogout} className="w-full rounded-full bg-white px-4 py-3.5 text-[15px] font-bold text-black">
            Stay signed in
          </button>
          <button type="button" onClick={handleLogout} className="w-full rounded-full border border-line px-4 py-3.5 text-[15px] font-bold text-red-soft">
            Log out
          </button>
        </div>
      </BottomSheet>
      <DeleteAccountSheet open={deleteSheetOpen} onClose={() => setDeleteSheetOpen(false)} handle={appUser.handle} />
      <PlanPickerSheet open={planSheetOpen} onClose={() => setPlanSheetOpen(false)} />
    </div>
  );
}

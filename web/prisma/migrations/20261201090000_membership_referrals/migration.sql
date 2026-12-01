-- Community membership referrals + membership refunds (2026-12-01). Additive only.

-- Referral split ledger kinds (owner's fee, referrer's credit).
ALTER TYPE "LedgerKind" ADD VALUE 'MEMBERSHIP_REFERRAL_CREDIT';
ALTER TYPE "LedgerKind" ADD VALUE 'MEMBERSHIP_REFERRAL_FEE';

-- Organiser settings: referrals off until turned on.
ALTER TABLE "FanbaseGroup" ADD COLUMN "referralsEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "FanbaseGroup" ADD COLUMN "referralPercent" INTEGER NOT NULL DEFAULT 10;

-- A refund is started once per payment.
ALTER TABLE "Payment" ADD COLUMN "refundedAt" TIMESTAMP(3);

-- Membership ledger rows name the payment they belong to.
ALTER TABLE "WalletLedgerEntry" ADD COLUMN "paymentId" TEXT;
CREATE INDEX "WalletLedgerEntry_paymentId_idx" ON "WalletLedgerEntry"("paymentId");

-- A user's referral link for one community.
CREATE TABLE "CommunityReferrer" (
    "id" TEXT NOT NULL,
    "groupId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "clickCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CommunityReferrer_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CommunityReferrer_code_key" ON "CommunityReferrer"("code");
CREATE INDEX "CommunityReferrer_groupId_idx" ON "CommunityReferrer"("groupId");
CREATE UNIQUE INDEX "CommunityReferrer_groupId_userId_key" ON "CommunityReferrer"("groupId", "userId");
ALTER TABLE "CommunityReferrer" ADD CONSTRAINT "CommunityReferrer_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "FanbaseGroup"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CommunityReferrer" ADD CONSTRAINT "CommunityReferrer_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- One row per membership checkout started through a referral link.
CREATE TABLE "MembershipReferral" (
    "id" TEXT NOT NULL,
    "referrerId" TEXT NOT NULL,
    "referrerUserId" TEXT NOT NULL,
    "groupId" TEXT NOT NULL,
    "planId" TEXT NOT NULL,
    "planName" TEXT NOT NULL,
    "buyerId" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "amountKobo" INTEGER NOT NULL,
    "sharePercent" INTEGER NOT NULL,
    "commissionKobo" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "creditedAt" TIMESTAMP(3),
    "reversedAt" TIMESTAMP(3),
    CONSTRAINT "MembershipReferral_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "MembershipReferral_paymentId_key" ON "MembershipReferral"("paymentId");
CREATE INDEX "MembershipReferral_referrerId_createdAt_idx" ON "MembershipReferral"("referrerId", "createdAt");
CREATE INDEX "MembershipReferral_referrerUserId_groupId_idx" ON "MembershipReferral"("referrerUserId", "groupId");
CREATE INDEX "MembershipReferral_groupId_createdAt_idx" ON "MembershipReferral"("groupId", "createdAt");
ALTER TABLE "MembershipReferral" ADD CONSTRAINT "MembershipReferral_referrerId_fkey" FOREIGN KEY ("referrerId") REFERENCES "CommunityReferrer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MembershipReferral" ADD CONSTRAINT "MembershipReferral_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "FanbaseGroup"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MembershipReferral" ADD CONSTRAINT "MembershipReferral_buyerId_fkey" FOREIGN KEY ("buyerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

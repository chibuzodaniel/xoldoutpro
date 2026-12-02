-- Product referrals (music/beats/merch) and open ticket-promoter links (2026-12-02). Additive only.

-- Per-product referral settings: off until the seller turns them on.
ALTER TABLE "Product" ADD COLUMN "referralsEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Product" ADD COLUMN "referralPercent" INTEGER NOT NULL DEFAULT 10;

-- Events: approve promoter applications straight away (open links).
ALTER TABLE "Event" ADD COLUMN "promoterAutoApprove" BOOLEAN NOT NULL DEFAULT false;

-- A user's referral link for one product.
CREATE TABLE "ProductReferrer" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "clickCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ProductReferrer_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ProductReferrer_code_key" ON "ProductReferrer"("code");
CREATE INDEX "ProductReferrer_productId_idx" ON "ProductReferrer"("productId");
CREATE INDEX "ProductReferrer_userId_idx" ON "ProductReferrer"("userId");
CREATE UNIQUE INDEX "ProductReferrer_productId_userId_key" ON "ProductReferrer"("productId", "userId");
ALTER TABLE "ProductReferrer" ADD CONSTRAINT "ProductReferrer_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ProductReferrer" ADD CONSTRAINT "ProductReferrer_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Which referral link an order came through.
ALTER TABLE "Order" ADD COLUMN "productReferrerId" TEXT;
ALTER TABLE "Order" ADD CONSTRAINT "Order_productReferrerId_fkey" FOREIGN KEY ("productReferrerId") REFERENCES "ProductReferrer"("id") ON DELETE SET NULL ON UPDATE CASCADE;

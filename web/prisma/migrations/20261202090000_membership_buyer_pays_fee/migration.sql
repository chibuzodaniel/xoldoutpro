-- Membership Buyer Pays Fee (2026-12-02). Additive only: the service charge
-- added on top of a membership price at checkout, when the owner is on BUYER_PAYS_FEE.
ALTER TABLE "Payment" ADD COLUMN "membershipFeeKobo" INTEGER;

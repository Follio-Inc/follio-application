-- Concise menu layout for section entries.
-- Null = section default (chocolate-box for certifications and awards, off otherwise).
-- OFF | VERTICAL | HORIZONTAL | PILLS | CHOCOLATE
ALTER TABLE "ProfileSection" ADD COLUMN IF NOT EXISTS "conciseLayout" TEXT;

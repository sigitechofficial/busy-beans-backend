ALTER TABLE `accounts` ADD COLUMN IF NOT EXISTS `twoFactorEnabled` TINYINT(1) NOT NULL DEFAULT 1;
ALTER TABLE `subAdmins` ADD COLUMN IF NOT EXISTS `twoFactorEnabled` TINYINT(1) NOT NULL DEFAULT 1;
ALTER TABLE `employees` ADD COLUMN IF NOT EXISTS `twoFactorEnabled` TINYINT(1) NOT NULL DEFAULT 1;
ALTER TABLE `salesReps` ADD COLUMN IF NOT EXISTS `twoFactorEnabled` TINYINT(1) NOT NULL DEFAULT 1;

-- Per-account two-step sign-in switch (models: account, subAdmin, employee, salesRep). Each person can
-- turn their own emailed sign-in code on or off; the main admin's global switch still applies first.
-- Comments stay at the end: migrate.js drops statements that start with a comment.

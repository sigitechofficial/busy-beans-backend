ALTER TABLE `accounts` ADD COLUMN IF NOT EXISTS `twoFactorMayDisable` TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE `subAdmins` ADD COLUMN IF NOT EXISTS `twoFactorMayDisable` TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE `employees` ADD COLUMN IF NOT EXISTS `twoFactorMayDisable` TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE `salesReps` ADD COLUMN IF NOT EXISTS `twoFactorMayDisable` TINYINT(1) NOT NULL DEFAULT 0;

-- Main admin's permission for a person to turn their own sign-in code off while their group's two-step
-- mode is "required" (utils/twoFactorPolicy.js). Models: account, subAdmin, employee, salesRep.
-- Comments stay at the end: migrate.js drops statements that start with a comment.

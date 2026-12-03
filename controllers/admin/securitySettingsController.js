/**
 * Security settings in the admin panel (main admin only).
 *   GET   /admin/security-settings  → { partnerTwoFactor }
 *   PATCH /admin/security-settings  { partnerTwoFactor: true|false }
 */
const AppError = require("../../utils/appError");
const catchAsync = require("../../utils/catchAsync");
const { getSecuritySettings, setPartnerTwoFactor } = require("../../utils/securitySettings");
const { logAudit } = require("../../utils/auditTrail");

exports.onlyMainAdmin = (req, res, next) => {
  if (req.user?.entity !== "admin") {
    return next(new AppError("Only the main admin can change security settings.", 403));
  }
  next();
};

exports.get = catchAsync(async (req, res) => {
  res.status(200).json({ status: "success", data: await getSecuritySettings() });
});

exports.update = catchAsync(async (req, res, next) => {
  const value = req.body?.partnerTwoFactor;
  if (typeof value !== "boolean") {
    return next(new AppError("partnerTwoFactor must be true or false.", 400));
  }
  const before = await getSecuritySettings();
  const after = await setPartnerTwoFactor(value);
  if (before.partnerTwoFactor !== after.partnerTwoFactor) {
    await logAudit({
      req,
      entityType: "settings",
      entityId: null,
      action: "updated",
      summary: `Two-step verification for local partners turned ${after.partnerTwoFactor ? "on" : "off"}`,
      changes: { partnerTwoFactor: { from: before.partnerTwoFactor, to: after.partnerTwoFactor } },
    });
  }
  res.status(200).json({
    status: "success",
    message: `Two-step verification for local partners is ${after.partnerTwoFactor ? "on" : "off"}`,
    data: after,
  });
});

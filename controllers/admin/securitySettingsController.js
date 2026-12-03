/**
 * Security settings in the admin panel (main admin only).
 *   GET   /admin/security-settings  → { staffTwoFactor, partnerTwoFactor }
 *   PATCH /admin/security-settings  { staffTwoFactor?: true|false, partnerTwoFactor?: true|false }
 */
const AppError = require("../../utils/appError");
const catchAsync = require("../../utils/catchAsync");
const { getSecuritySettings, updateSecuritySettings } = require("../../utils/securitySettings");

const LABELS = {
  staffTwoFactor: "admins, sub-admins and admin employees",
  partnerTwoFactor: "local partners",
};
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
  const changes = {};
  for (const name of Object.keys(LABELS)) {
    if (req.body?.[name] === undefined) continue;
    if (typeof req.body[name] !== "boolean") return next(new AppError(`${name} must be true or false.`, 400));
    changes[name] = req.body[name];
  }
  if (!Object.keys(changes).length) {
    return next(new AppError("Send staffTwoFactor and/or partnerTwoFactor (true or false).", 400));
  }
  const before = await getSecuritySettings();
  const after = await updateSecuritySettings(changes);
  const changed = Object.keys(changes).filter((name) => before[name] !== after[name]);
  for (const name of changed) {
    await logAudit({
      req,
      entityType: "settings",
      entityId: null,
      action: "updated",
      summary: `Two-step verification for ${LABELS[name]} turned ${after[name] ? "on" : "off"}`,
      changes: { [name]: { from: before[name], to: after[name] } },
    });
  }
  const message = changed.length
    ? changed.map((name) => `Two-step verification for ${LABELS[name]} is ${after[name] ? "on" : "off"}`).join(". ")
    : "No change";
  res.status(200).json({ status: "success", message, data: after });
});

/**
 * Each person's own two-step sign-in switch (emailed code at sign-in on a new device).
 *   GET   /admin/my-two-factor                → { enabled, appliesToMe, groupOn }
 *   PATCH /admin/my-two-factor { enabled, password }  (password needed to turn it off)
 *   GET   /admin/security-settings/two-factor-off     → accounts that turned it off (main admin only)
 *
 * The main admin's global switches (utils/securitySettings.js) still come first: when the switch for a
 * person's group is off, nobody in that group gets a code, whatever their own setting says.
 */
const bcrypt = require("bcryptjs");
const AppError = require("../../utils/appError");
const catchAsync = require("../../utils/catchAsync");
const { account, subAdmin, employee, salesRep } = require("../../models");
const { getSecuritySettings } = require("../../utils/securitySettings");
const { logAudit } = require("../../utils/auditTrail");

const MODEL = {
  admin: account,
  subAdmin,
  adminEmployee: employee,
  partnerEmployee: employee,
  localPartner: salesRep,
};
const GROUP = {
  admin: "staffTwoFactor",
  subAdmin: "staffTwoFactor",
  adminEmployee: "staffTwoFactor",
  localPartner: "partnerTwoFactor",
  partnerEmployee: "partnerTwoFactor",
};

async function loadSelf(req, next, withPassword = false) {
  const entity = req.user?.entity;
  const Model = MODEL[entity];
  if (!Model) {
    next(new AppError("Two-step verification is not available for this account.", 400));
    return null;
  }
  const attributes = ["id", "email", "twoFactorEnabled", ...(withPassword ? ["password"] : [])];
  const record = await Model.findOne({ where: { id: req.user.id, deleted: 0 }, attributes });
  if (!record) {
    next(new AppError("Account not found.", 404));
    return null;
  }
  return { entity, Model, record };
}

async function view(entity, record) {
  const settings = await getSecuritySettings();
  const groupOn = Boolean(settings[GROUP[entity]]);
  const enabled = record.twoFactorEnabled !== false && record.twoFactorEnabled !== 0;
  return { enabled, groupOn, appliesToMe: groupOn && enabled };
}

exports.get = catchAsync(async (req, res, next) => {
  const self = await loadSelf(req, next);
  if (!self) return;
  res.status(200).json({ status: "success", data: await view(self.entity, self.record) });
});

exports.update = catchAsync(async (req, res, next) => {
  const { enabled, password } = req.body || {};
  if (typeof enabled !== "boolean") return next(new AppError("enabled must be true or false.", 400));
  const self = await loadSelf(req, next, true);
  if (!self) return;
  const { entity, Model, record } = self;
  const before = record.twoFactorEnabled !== false && record.twoFactorEnabled !== 0;

  if (!enabled && before) {
    // Turning the code off needs the password again, so an unattended signed-in browser cannot do it.
    if (!password || !(await bcrypt.compare(String(password), record.password || ""))) {
      return next(new AppError("Enter your current password to turn off two-step verification.", 400));
    }
  }

  if (before !== enabled) {
    await Model.update({ twoFactorEnabled: enabled }, { where: { id: record.id } });
    record.twoFactorEnabled = enabled;
    await logAudit({
      req,
      entityType: "settings",
      entityId: null,
      action: "updated",
      summary: `Own two-step verification turned ${enabled ? "on" : "off"} (${entity} ${record.id})`,
      changes: { twoFactorEnabled: { from: before, to: enabled } },
    });
  }

  res.status(200).json({
    status: "success",
    message: `Two-step verification is ${enabled ? "on" : "off"} for your account.`,
    data: await view(entity, record),
  });
});

/** Main admin: who has turned their own code off. */
exports.listOff = catchAsync(async (req, res) => {
  const where = { twoFactorEnabled: false, deleted: 0 };
  const [admins, subs, emps, partners] = await Promise.all([
    account.findAll({ where, attributes: ["id", "name", "email"], raw: true }),
    subAdmin.findAll({ where, attributes: ["id", "name", "email"], raw: true }),
    employee.findAll({ where, attributes: ["id", "name", "email", "accountId", "salesRepId"], raw: true }),
    salesRep.findAll({ where, attributes: ["id", "srName", "email"], raw: true }),
  ]);
  const people = [
    ...admins.map((r) => ({ type: "Main admin", id: r.id, name: r.name, email: r.email })),
    ...subs.map((r) => ({ type: "Sub-admin", id: r.id, name: r.name, email: r.email })),
    ...emps.map((r) => ({
      type: r.accountId ? "Admin employee" : "Partner employee",
      id: r.id,
      name: r.name,
      email: r.email,
    })),
    ...partners.map((r) => ({ type: "Local partner", id: r.id, name: r.srName, email: r.email })),
  ];
  res.status(200).json({ status: "success", data: { people } });
});

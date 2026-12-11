/**
 * Each person's own two-step sign-in switch (emailed code at sign-in on a new device).
 *   GET   /admin/my-two-factor                → the person's state from utils/twoFactorPolicy.js
 *   PATCH /admin/my-two-factor { enabled, password }  (password needed to turn it off)
 *
 * The switch is locked when the main admin has turned the group off, or made it compulsory without
 * allowing this person to turn theirs off; the response says which (lockReason "off" / "required").
 */
const bcrypt = require("bcryptjs");
const AppError = require("../../utils/appError");
const catchAsync = require("../../utils/catchAsync");
const { account, subAdmin, employee, salesRep } = require("../../models");
const { policyFor } = require("../../utils/twoFactorPolicy");
const { logAudit } = require("../../utils/auditTrail");

const MODEL = {
  admin: account,
  subAdmin,
  adminEmployee: employee,
  partnerEmployee: employee,
  localPartner: salesRep,
};

async function loadSelf(req, next, withPassword = false) {
  const entity = req.user?.entity;
  const Model = MODEL[entity];
  if (!Model) {
    next(new AppError("Two-step verification is not available for this account.", 400));
    return null;
  }
  const attributes = ["id", "email", "twoFactorEnabled", "twoFactorMayDisable", ...(withPassword ? ["password"] : [])];
  const record = await Model.findOne({ where: { id: req.user.id, deleted: 0 }, attributes });
  if (!record) {
    next(new AppError("Account not found.", 404));
    return null;
  }
  return { entity, Model, record };
}

const view = (p) => ({
  enabled: p.enabled,
  getsCode: p.getsCode,
  locked: p.locked,
  lockReason: p.lockReason,
  mode: p.mode,
  allowedToDisable: p.allowedToDisable,
  isMainAdmin: p.isMainAdmin,
});

exports.get = catchAsync(async (req, res, next) => {
  const self = await loadSelf(req, next);
  if (!self) return;
  res.status(200).json({ status: "success", data: view(await policyFor(self.entity, self.record)) });
});

exports.update = catchAsync(async (req, res, next) => {
  const { enabled, password } = req.body || {};
  if (typeof enabled !== "boolean") return next(new AppError("enabled must be true or false.", 400));
  const self = await loadSelf(req, next, true);
  if (!self) return;
  const { entity, Model, record } = self;
  const policy = await policyFor(entity, record);

  if (policy.locked) {
    const why =
      policy.lockReason === "required"
        ? "The main admin has made two-step verification compulsory for your account."
        : "The main admin has turned two-step verification off for your group.";
    return next(new AppError(why, 403));
  }

  if (!enabled && policy.enabled) {
    // Turning the code off needs the password again, so an unattended signed-in browser cannot do it.
    if (!password || !(await bcrypt.compare(String(password), record.password || ""))) {
      return next(new AppError("Enter your current password to turn off two-step verification.", 400));
    }
  }

  if (policy.enabled !== enabled) {
    await Model.update({ twoFactorEnabled: enabled }, { where: { id: record.id } });
    record.twoFactorEnabled = enabled;
    await logAudit({
      req,
      entityType: "settings",
      entityId: null,
      action: "updated",
      summary: `Own two-step verification turned ${enabled ? "on" : "off"} (${entity} ${record.id})`,
      changes: { twoFactorEnabled: { from: policy.enabled, to: enabled } },
    });
  }

  res.status(200).json({
    status: "success",
    message: `Two-step verification is ${enabled ? "on" : "off"} for your account.`,
    data: view(await policyFor(entity, record)),
  });
});

/** Main admin (older panels): who has turned their own code off. */
exports.listOff = catchAsync(async (req, res) => {
  const where = { twoFactorEnabled: false, deleted: 0 };
  const [admins, subs, emps, partners] = await Promise.all([
    account.findAll({ where, attributes: ["id", "name", "email"], raw: true }),
    subAdmin.findAll({ where, attributes: ["id", "name", "email"], raw: true }),
    employee.findAll({ where, attributes: ["id", "name", "email", "accountId"], raw: true }),
    salesRep.findAll({ where, attributes: ["id", "srName", "email"], raw: true }),
  ]);
  const people = [
    ...admins.map((r) => ({ type: "Main admin", id: r.id, name: r.name, email: r.email })),
    ...subs.map((r) => ({ type: "Sub-admin", id: r.id, name: r.name, email: r.email })),
    ...emps.map((r) => ({ type: r.accountId ? "Admin employee" : "Partner employee", id: r.id, name: r.name, email: r.email })),
    ...partners.map((r) => ({ type: "Local partner", id: r.id, name: r.srName, email: r.email })),
  ];
  res.status(200).json({ status: "success", data: { people } });
});

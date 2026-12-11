/**
 * Security settings in the admin panel (main admin only).
 *   GET   /admin/security-settings          → { staffMode, partnerMode, staffTwoFactor, partnerTwoFactor }
 *   PATCH /admin/security-settings          { staffMode?: "off"|"on"|"required", partnerMode?: … }
 *                                           (old clients: staffTwoFactor / partnerTwoFactor true|false)
 *   GET   /admin/security-settings/two-factor-users   → everyone in both groups with their 2FA state
 *   PATCH /admin/security-settings/two-factor-users   { type, id, mayDisable }  allow / stop one person
 *                                           turning their own code off while the mode is "required"
 */
const AppError = require("../../utils/appError");
const catchAsync = require("../../utils/catchAsync");
const { getSecuritySettings, updateSecuritySettings, MODES } = require("../../utils/securitySettings");
const { policyFor } = require("../../utils/twoFactorPolicy");
const { logAudit } = require("../../utils/auditTrail");
const { account, subAdmin, employee, salesRep } = require("../../models");
const { Op } = require("sequelize");

const LABELS = {
  staffMode: "admins, sub-admins and admin employees",
  partnerMode: "local partners",
};
const MODE_TEXT = { off: "off", on: "on (each person may turn theirs off)", required: "compulsory" };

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
    let value = req.body?.[name];
    const legacy = req.body?.[name.replace("Mode", "TwoFactor")];
    if (value === undefined && typeof legacy === "boolean") value = legacy ? "on" : "off";
    if (value === undefined) continue;
    if (!MODES.includes(value)) return next(new AppError(`${name} must be off, on or required.`, 400));
    changes[name] = value;
  }
  if (!Object.keys(changes).length) {
    return next(new AppError("Send staffMode and/or partnerMode (off, on or required).", 400));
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
      summary: `Two-step verification for ${LABELS[name]} set to ${MODE_TEXT[after[name]]}`,
      changes: { [name]: { from: before[name], to: after[name] } },
    });
  }
  const message = changed.length
    ? changed.map((name) => `Two-step verification for ${LABELS[name]} is ${MODE_TEXT[after[name]]}`).join(". ")
    : "No change";
  res.status(200).json({ status: "success", message, data: after });
});

const PEOPLE = {
  subAdmin: { model: subAdmin, where: {}, name: "name", label: "Sub-admin" },
  adminEmployee: { model: employee, where: { accountId: { [Op.ne]: null } }, name: "name", label: "Admin employee" },
  localPartner: { model: salesRep, where: {}, name: "srName", label: "Local partner" },
  partnerEmployee: { model: employee, where: { salesRepId: { [Op.ne]: null } }, name: "name", label: "Partner employee" },
};
const ATTRS = ["id", "email", "status", "twoFactorEnabled", "twoFactorMayDisable"];

/** Everyone in the staff and partner groups, with what the sign-in rule does for each. */
exports.listPeople = catchAsync(async (req, res) => {
  const settings = await getSecuritySettings();
  const people = [];
  for (const [type, p] of Object.entries(PEOPLE)) {
    const rows = await p.model.findAll({
      where: { deleted: 0, ...p.where },
      attributes: [...ATTRS, p.name],
      order: [["id", "ASC"]],
      raw: true,
    });
    for (const r of rows) {
      const policy = await policyFor(type, r, settings);
      people.push({
        type,
        typeLabel: p.label,
        group: policy.group,
        id: r.id,
        name: r[p.name],
        email: r.email,
        active: Boolean(r.status),
        enabled: policy.enabled,
        mayDisable: policy.allowedToDisable,
        getsCode: policy.getsCode,
      });
    }
  }
  const self = await account.findOne({ where: { id: req.user.id }, attributes: ["twoFactorEnabled"], raw: true });
  res.status(200).json({
    status: "success",
    data: { settings, mainAdminGetsCode: (await policyFor("admin", self || {})).getsCode, people },
  });
});

/** Allow or stop one person turning their own code off while their group is "required". */
exports.setMayDisable = catchAsync(async (req, res, next) => {
  const { type, id, mayDisable } = req.body || {};
  const p = PEOPLE[type];
  if (!p) return next(new AppError("Unknown account type.", 400));
  if (typeof mayDisable !== "boolean") return next(new AppError("mayDisable must be true or false.", 400));
  const row = await p.model.findOne({ where: { id, deleted: 0, ...p.where }, attributes: ["id", "email", p.name] });
  if (!row) return next(new AppError("Account not found.", 404));
  await p.model.update({ twoFactorMayDisable: mayDisable }, { where: { id: row.id } });
  await logAudit({
    req,
    entityType: "settings",
    entityId: null,
    action: "updated",
    summary: `${p.label} ${row[p.name] || row.email}: ${mayDisable ? "may" : "may not"} turn off own two-step verification`,
    changes: { twoFactorMayDisable: { to: mayDisable }, type, id: row.id },
  });
  res.status(200).json({ status: "success", message: "Saved", data: { type, id: row.id, mayDisable } });
});

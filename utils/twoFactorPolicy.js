/**
 * The one rule for "does this person get an emailed sign-in code?", used by login, the person's own
 * Profile switch and the main admin's list, so all three always agree.
 *
 *   main admin            → their own switch (twoFactorEnabled), whatever the group modes are
 *   group mode "off"      → no code; the person's own switch is locked
 *   group mode "on"       → their own switch decides
 *   group mode "required" → code always, unless the main admin allowed this person to turn it off
 *                           (twoFactorMayDisable) and they did
 *
 * Suppliers and customers are not in any group: never a code from here.
 */
const { getSecuritySettings } = require("./securitySettings");

const GROUP_OF = {
  subAdmin: "staff",
  adminEmployee: "staff",
  localPartner: "partner",
  partnerEmployee: "partner",
};

const isOn = (v) => v !== false && v !== 0 && v !== "0";
const isYes = (v) => v === true || v === 1 || v === "1";

/**
 * @param {string} entity  admin | subAdmin | adminEmployee | localPartner | partnerEmployee | …
 * @param {{ twoFactorEnabled?: any, twoFactorMayDisable?: any }} record
 * @param {object} [settings]  from getSecuritySettings(), to avoid re-reading for a list
 */
async function policyFor(entity, record, settings) {
  const enabled = isOn(record?.twoFactorEnabled);
  const allowedToDisable = isYes(record?.twoFactorMayDisable);

  if (entity === "admin") {
    return { group: null, mode: null, enabled, allowedToDisable: true, locked: false, lockReason: null, getsCode: enabled, isMainAdmin: true };
  }
  const group = GROUP_OF[entity];
  if (!group) {
    return { group: null, mode: null, enabled: false, allowedToDisable: false, locked: true, lockReason: "not_available", getsCode: false, isMainAdmin: false };
  }
  const s = settings || (await getSecuritySettings());
  const mode = s[`${group}Mode`];
  if (mode === "off") {
    return { group, mode, enabled, allowedToDisable, locked: true, lockReason: "off", getsCode: false, isMainAdmin: false };
  }
  if (mode === "required" && !allowedToDisable) {
    return { group, mode, enabled, allowedToDisable, locked: true, lockReason: "required", getsCode: true, isMainAdmin: false };
  }
  return { group, mode, enabled, allowedToDisable, locked: false, lockReason: null, getsCode: enabled, isMainAdmin: false };
}

module.exports = { policyFor, GROUP_OF };

/**
 * Admin-controlled two-step sign-in modes, kept in Redis (no schema change), one per group:
 *   staff   (sub-admins and admin employees)          key security:staff_2fa
 *   partner (local partners and their employees)      key security:partner_2fa
 *
 * Each mode is one of:
 *   "off"      nobody in the group gets a code
 *   "on"       everyone gets a code, but each person may turn their own off (Profile)
 *   "required" everyone must use the code; only people the main admin allowed may turn theirs off
 *
 * Older values: "on" stays "on"; a missing key or an unreadable Redis counts as "on" (the safe side).
 * The main admin's own code follows only their own switch (utils/twoFactorPolicy.js).
 */
const redisClient = require("../redis_connect");

const KEYS = { staff: "security:staff_2fa", partner: "security:partner_2fa" };
const MODES = ["off", "on", "required"];

async function read(key) {
  try {
    return await Promise.race([
      redisClient.get(key),
      new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 2500)),
    ]);
  } catch (err) {
    console.error("[security-settings] read failed, using default:", err.message);
    return null;
  }
}

const toMode = (value) => (MODES.includes(value) ? value : "on");

/** { staffMode, partnerMode, staffTwoFactor, partnerTwoFactor } (the booleans: mode is not "off"). */
async function getSecuritySettings() {
  const [staff, partner] = await Promise.all([read(KEYS.staff), read(KEYS.partner)]);
  const staffMode = toMode(staff);
  const partnerMode = toMode(partner);
  return {
    staffMode,
    partnerMode,
    staffTwoFactor: staffMode !== "off",
    partnerTwoFactor: partnerMode !== "off",
  };
}

/** @param {{ staffMode?: string, partnerMode?: string }} changes */
async function updateSecuritySettings(changes) {
  for (const [group, key] of Object.entries(KEYS)) {
    const mode = changes[`${group}Mode`];
    if (MODES.includes(mode)) await redisClient.set(key, mode);
  }
  return getSecuritySettings();
}

module.exports = { getSecuritySettings, updateSecuritySettings, MODES };

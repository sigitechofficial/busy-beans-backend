/**
 * Admin-controlled security switches, kept in Redis (no schema change).
 *
 * staffTwoFactor: admins, sub-admins and admin employees must enter an emailed code at sign-in on
 * a new device.
 * partnerTwoFactor: the same for local partners and their employees.
 * Both default ON: if a key is missing (fresh Redis) or Redis cannot be read, it counts as on — the
 * safe side.
 */
const redisClient = require("../redis_connect");

const KEYS = { staffTwoFactor: "security:staff_2fa", partnerTwoFactor: "security:partner_2fa" };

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

async function getSecuritySettings() {
  const [staff, partner] = await Promise.all([read(KEYS.staffTwoFactor), read(KEYS.partnerTwoFactor)]);
  return { staffTwoFactor: staff !== "off", partnerTwoFactor: partner !== "off" };
}

/** @param {{ staffTwoFactor?: boolean, partnerTwoFactor?: boolean }} changes */
async function updateSecuritySettings(changes) {
  for (const [name, key] of Object.entries(KEYS)) {
    if (typeof changes[name] === "boolean") await redisClient.set(key, changes[name] ? "on" : "off");
  }
  return getSecuritySettings();
}

module.exports = { getSecuritySettings, updateSecuritySettings };

/**
 * Admin-controlled security switches, kept in Redis (no schema change).
 *
 * partnerTwoFactor: local partners and their employees must enter an emailed code at sign-in on a
 * new device (same flow as HQ staff). Default ON: if the key is missing (fresh Redis) or Redis cannot
 * be read, it counts as on — the safe side.
 */
const redisClient = require("../redis_connect");

const KEYS = { partnerTwoFactor: "security:partner_2fa" };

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
  const partner = await read(KEYS.partnerTwoFactor);
  return { partnerTwoFactor: partner !== "off" };
}

async function setPartnerTwoFactor(on) {
  await redisClient.set(KEYS.partnerTwoFactor, on ? "on" : "off");
  return getSecuritySettings();
}

module.exports = { getSecuritySettings, setPartnerTwoFactor };

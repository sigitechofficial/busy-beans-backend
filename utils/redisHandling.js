const redisClient = require("../redis_connect"); // This returns the client instance

const LOGIN_REDIS_TIMEOUT_MS = 2500;

async function withLoginRedisTimeout(promise, fallback) {
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error("Redis login helper timed out")),
          LOGIN_REDIS_TIMEOUT_MS,
        ),
      ),
    ]);
  } catch (err) {
    console.error("[redis] login helper skipped:", err.message);
    return fallback;
  }
}

//* Token Storage Logic (Login)
async function storeAccessToken(userId, refreshToken) {
  console.log("🚀 ~ Tokenn saved in REDIS:");

  await withLoginRedisTimeout(
    redisClient.set(`${refreshToken}`, userId, {
      EX: 60 * 60 * 24 * 7, // 7 days
    }),
    undefined,
  );

  await withLoginRedisTimeout(redisClient.sAdd(`${userId}`, refreshToken), undefined);
}
// await storeRefreshToken(user.id, refreshToken);

//*  Validate Token Using Only Token Value
async function getUserIdFromToken(refreshToken) {
  console.log("🚀 ~ getUserIdFromToken REDIS:");

  return await redisClient.get(`${refreshToken}`);
}
// const userId = await getUserIdFromToken(token);

//* Logout: Revoke Only One Token
async function revokeSingleToken(userId, refreshToken) {
  console.log("🚀 ~ revokeSingleToken REDIS:");
  await redisClient.del(`${refreshToken}`);
  await redisClient.sRem(`${userId}`, refreshToken);
}
// await revokeSingleToken(user.id, refreshToken);

//* Admin Blocks User: Revoke All Tokens

async function revokeAllTokensForUser(userId) {
  console.log("🚀 ~ revokeAllTokensForUser REDIS:");
  const tokens = await redisClient.sMembers(`${userId}`);

  for (const token of tokens) {
    await redisClient.del(`${token}`);
  }

  await redisClient.del(`${userId}`);
}
// await revokeAllTokensForUser(userId);

//*  All User Tokens (for admin/debug)

async function userAllTokens(userId) {
  console.log("🚀 ~ userAllTokens REDIS:");
  const tokens = await redisClient.sMembers(`${userId}`);
  console.log(`Tokens for user ${userId}: ${tokens.length}`);
  return tokens;
}

// Login failed-attempt tracking per account identity (entity + id)
const LOGIN_FAILED_WINDOW_SEC = 15 * 60;
const LOGIN_FAILED_MAX_ATTEMPTS = 5;

function loginFailedKey(entity, id) {
  return `login_failed:${entity}:${id}`;
}

async function getLoginFailedAttempts(entity, id) {
  const key = loginFailedKey(entity, id);
  const val = await withLoginRedisTimeout(redisClient.get(key), null);
  return val ? parseInt(val, 10) : 0;
}

async function incrementLoginFailedAttempts(entity, id) {
  const key = loginFailedKey(entity, id);
  const count = await withLoginRedisTimeout(redisClient.incr(key), 1);
  const ttl = await withLoginRedisTimeout(redisClient.ttl(key), -2);
  if (ttl === -1) {
    await withLoginRedisTimeout(
      redisClient.expire(key, LOGIN_FAILED_WINDOW_SEC),
      undefined,
    );
  }
  return count;
}

async function resetLoginFailedAttempts(entity, id) {
  const key = loginFailedKey(entity, id);
  await withLoginRedisTimeout(redisClient.del(key), undefined);
}

// Password reset grant: issued only after a correct forgot-password OTP, used once by
// /reset-password. Without it, reset-password would accept any account id.
const PASSWORD_RESET_GRANT_SEC = 15 * 60;

function passwordResetKey(entity, id) {
  return `pwreset:${entity}:${id}`;
}

async function grantPasswordReset(entity, id) {
  const token = require("crypto").randomBytes(24).toString("hex");
  await withLoginRedisTimeout(
    redisClient.set(passwordResetKey(entity, id), token, { EX: PASSWORD_RESET_GRANT_SEC }),
    undefined,
  );
  return token;
}

/** True once per grant. When the client sends the reset token it must match. Fails closed. */
async function consumePasswordReset(entity, id, providedToken) {
  if (!entity || !id) return false;
  const key = passwordResetKey(entity, id);
  const stored = await withLoginRedisTimeout(redisClient.get(key), null);
  if (!stored) return false;
  if (providedToken && String(providedToken) !== stored) return false;
  await withLoginRedisTimeout(redisClient.del(key), undefined);
  return true;
}

// Trusted devices for staff two-factor login: after a verified code with "remember this device", the
// browser keeps a random token; for 30 days a correct password from that browser skips the code.
// Only a hash of the token is stored.
const TRUSTED_DEVICE_SEC = 30 * 24 * 60 * 60;

function trustedDeviceKey(entity, id, token) {
  const hash = require("crypto").createHash("sha256").update(String(token)).digest("hex");
  return `trusted_device:${entity}:${id}:${hash}`;
}

async function rememberTrustedDevice(entity, id) {
  const token = require("crypto").randomBytes(32).toString("base64url");
  await withLoginRedisTimeout(
    redisClient.set(trustedDeviceKey(entity, id, token), "1", { EX: TRUSTED_DEVICE_SEC }),
    undefined,
  );
  return token;
}

/** False when Redis is down (fails closed: the code is asked for). */
async function isTrustedDevice(entity, id, token) {
  if (!token || typeof token !== "string" || token.length > 200) return false;
  const hit = await withLoginRedisTimeout(redisClient.get(trustedDeviceKey(entity, id, token)), null);
  return hit === "1";
}

module.exports = {
  rememberTrustedDevice,
  isTrustedDevice,
  grantPasswordReset,
  consumePasswordReset,
  storeAccessToken,
  getUserIdFromToken,
  revokeSingleToken,
  revokeAllTokensForUser,
  userAllTokens,
  getLoginFailedAttempts,
  incrementLoginFailedAttempts,
  resetLoginFailedAttempts,
  LOGIN_FAILED_MAX_ATTEMPTS,
};

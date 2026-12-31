/**
 * Customer sign-up, emailed codes and password reset (local API only): sign-up accepts only the
 * customer's own details, a code is always needed, codes work once and cannot be guessed, and a
 * password reset does not skip admin approval.
 *
 *   node scripts/signupSecurityTest.js        (API on API_TEST_URL, default http://localhost:8013)
 *
 * Run the API with TRUST_PROXY_HOPS=1 (each check uses its own address, so the rate limits do not
 * mix) and with mail, QuickBooks and Stripe disabled. Creates temporary customers and removes them.
 */
require("dotenv").config();
const bcrypt = require("bcryptjs");
const { Op } = require("sequelize");
const { user, address, billingAddress, deviceToken, sequelize } = require("../models");

const API = (process.env.API_TEST_URL || "http://localhost:8013").replace(/\/+$/, "");
const LOCAL = /^(localhost|127\.0\.0\.1)$/;
if (!LOCAL.test(new URL(API).hostname) || !LOCAL.test(sequelize.config.host)) {
  console.error("[signup-security] local API and database only");
  process.exit(1);
}
const RUN = `sus${Date.now().toString(36)}`;
const PW = "Test-pass-1";
const failures = [];
const check = (condition, message) => {
  if (!condition) failures.push(message);
};

let ip = 0;
async function post(path, body, from = `10.9.${(ip += 1) >> 8}.${ip & 255}`) {
  const res = await fetch(`${API}/api/v1/users/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Forwarded-For": from },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  return { http: res.status, status: json?.status, message: json?.message, token: json?.data?.token, json };
}
const row = (id) => user.findByPk(id, { raw: true });
const byEmail = (email) => user.findOne({ where: { email }, raw: true });
const mail = (n) => `${RUN}-${n}@example.test`;
const customer = async (n, fields = {}) =>
  user.create({ name: `Sus ${n}`, email: mail(n), status: 1, deleted: 0, password: bcrypt.hashSync(PW, 4), ...fields }, { hooks: false });
const signup = (n, info = {}, extra = {}) =>
  post("signup", {
    info: { name: `Sus ${n}`, email: mail(n), password: PW, companyName: "Sus Co", phoneNumber: "+1 8435550100", status: true, ...info },
    address: { addressLineOne: "1 Test St", town: "X", zipCode: "1", country: "US", state: RUN, status: true, ...extra },
    billingAddress: { addressLineOne: "1 Test St", town: "X", zipCode: "1", country: "US", state: RUN, status: true },
  });
const wrong = (code) => (Number(code) === 1111 ? "2222" : "1111");

async function run() {
  /* ---- 1) Sign-up saves only the customer's own details ---- */
  const outsider = await customer("outsider");
  let r = await signup("social", { registerBy: "google" });
  let u = await byEmail(mail("social"));
  check(!r.token && u && !u.approvedByAdmin && !u.verifiedAt && u.registerBy === "email", "registerBy cannot skip the email code or approval");
  r = await signup(
    "extra",
    { createdBy: "admin", approvedByAdmin: Date.now(), verifiedAt: Date.now(), defaultDiscount: 50, salesRepId: 1, stripeCustomerIdForPartner: "acct_x", verificationRequired: true },
    { userId: outsider.id },
  );
  u = await byEmail(mail("extra"));
  check(r.status === "success" && u, `a normal sign-up works (got ${r.http} ${r.message})`);
  check(u.createdBy === "registration" && !u.approvedByAdmin && !u.verifiedAt, "approval fields are ignored");
  check(Number(u.defaultDiscount || 0) === 0 && !u.salesRepId && !u.stripeCustomerIdForPartner && !u.verificationRequired, "discount and internal fields are ignored");
  check(u.companyName === "Sus Co" && u.phoneNumber === "+1 8435550100" && bcrypt.compareSync(PW, u.password), "own details are saved");
  check((await address.count({ where: { userId: u.id } })) === 1 && (await address.count({ where: { userId: outsider.id } })) === 0, "the address belongs to the new customer");
  check((await billingAddress.count({ where: { userId: u.id } })) === 1, "the billing address is saved");
  r = await signup("extra");
  check(r.status !== "success" && /already exists/i.test(r.message || ""), "the same email cannot sign up twice");
  r = await signup("weak", { password: "12345" });
  check(r.status !== "success" && !(await byEmail(mail("weak"))), "a short password is refused before the account is made");

  /* ---- 2) The code after sign-up ---- */
  const verify = (id, otp, on = "signup") => post("otp/verfication", { id, otp, on });
  r = await verify(u.id, wrong(u.latestOtp));
  check(r.message === "Invalid OTP" && !(await row(u.id)).verifiedAt, "a wrong code is refused");
  r = await verify(u.id, String(u.latestOtp).padStart(4, "0"));
  check(r.status === "admin-approval-required" && !r.token, `after the code the account waits for approval (got ${r.status})`);
  check(Boolean((await row(u.id)).verifiedAt), "the email is verified");
  r = await verify(u.id, String(u.latestOtp));
  check(r.status !== "success" && !r.token && r.message === "Invalid OTP", "a used code does not work again");
  r = await post("login", { email: mail("extra"), password: PW });
  check(r.status === "admin-approval-required" && !r.token, "no login before approval");

  /* ---- 3) No code, no login ---- */
  const byAdmin = await customer("by-admin", { createdBy: "admin", verifiedAt: new Date() });
  const fresh = await customer("by-admin2", { createdBy: "admin" });
  for (const [who, id] of [["verified", byAdmin.id], ["unverified", fresh.id]]) {
    for (const on of ["signup", "login", "forgotPassword", undefined]) {
      for (const otp of [undefined, null, "", 0, "null"]) {
        r = await verify(id, otp, on);
        check(!r.token && r.status !== "success", `${who} customer without a code: no login with otp=${JSON.stringify(otp)} on=${on}`);
      }
    }
  }
  check(!(await row(fresh.id)).verifiedAt, "an email is not verified without a code");

  /* ---- 4) Codes cannot be guessed ---- */
  await signup("guess");
  u = await byEmail(mail("guess"));
  for (let i = 0; i < 5; i += 1) r = await verify(u.id, wrong(u.latestOtp));
  check(/too many/i.test(r.message || ""), `5 wrong codes: a new code is needed (got ${r.message})`);
  r = await verify(u.id, String(u.latestOtp));
  check(!r.token && !["success", "admin-approval-required"].includes(r.status), "the old code stops working after 5 wrong tries");
  await post("resend-otp/signup", { email: u.email });
  u = await row(u.id);
  r = await verify(u.id, String(u.latestOtp));
  check(r.status === "admin-approval-required", `a new code works again (got ${r.status} ${r.message})`);
  let limited = false;
  for (let i = 0; i < 17 && !limited; i += 1) limited = (await post("otp/verfication", { id: 0, otp: "1111", on: "signup" }, "10.8.0.1")).http === 429;
  check(limited, "code guesses are rate limited per address");

  /* ---- 5) Password reset ---- */
  const reset = async (id, password, resetToken) => post("reset-password", { userId: id, password, resetToken });
  const forgot = async (record) => {
    await post("forgot-password", { email: record.email });
    const code = (await row(record.id)).verificationOtp;
    const v = await verify(record.id, String(code), "forgotPassword");
    return v.json?.data?.data?.resetToken;
  };
  r = await reset(byAdmin.id, "New-pass-2");
  check(r.http === 400 && !r.token, "no reset without a code");
  let grant = await forgot(byAdmin);
  check(Boolean(grant), "the reset code gives a one-time grant");
  r = await reset(byAdmin.id, "12345", grant);
  check(!r.token && bcrypt.compareSync(PW, (await row(byAdmin.id)).password), "a short new password is refused");
  r = await reset(byAdmin.id, "New-pass-2"); // the websites do not send resetToken
  check(r.status === "success" && r.token && bcrypt.compareSync("New-pass-2", (await row(byAdmin.id)).password), `an approved customer resets and is signed in (got ${r.http} ${r.message})`);
  r = await reset(byAdmin.id, "New-pass-3");
  check(r.http === 400, "the grant works once");
  for (const [n, fields] of [["waiting", { verifiedAt: new Date() }], ["waiting2", {}]]) {
    const w = await customer(n, fields);
    await forgot(w);
    r = await reset(w.id, "New-pass-2");
    const after = await row(w.id);
    check(r.status === "admin-approval-required" && !r.token, `${n}: a reset does not skip approval (got ${r.status})`);
    check(bcrypt.compareSync("New-pass-2", after.password) && after.verifiedAt && !after.approvedByAdmin, `${n}: password saved, still waiting for approval`);
  }

  /* ---- 6) Unlocking after 5 wrong passwords ---- */
  const locked = await customer("locked", { verifiedAt: new Date(), approvedByAdmin: new Date() });
  for (let i = 0; i < 5; i += 1) r = await post("login", { email: locked.email, password: "nope" });
  check(r.status === "temporary-block", `5 wrong passwords block the login (got ${r.status})`);
  const first = (await row(locked.id)).verificationOtp;
  await post("resend-otp/signup", { email: locked.email }); // what the websites send for every resend
  const second = (await row(locked.id)).verificationOtp;
  check(second && second !== first, "resend gives a new unlock code");
  r = await verify(locked.id, String(second), "login");
  check(r.status === "success" && r.token, `the unlock code signs in (got ${r.status} ${r.message})`);
  const leaked = JSON.stringify(r.json).match(/"(latestOtp|verificationOtp|password)"/g);
  check(!leaked, `codes and password are not in the answer (got ${leaked})`);
  const locked2 = await customer("locked2");
  for (let i = 0; i < 5; i += 1) await post("login", { email: locked2.email, password: "nope" });
  r = await verify(locked2.id, String((await row(locked2.id)).verificationOtp), "login");
  check(r.status === "admin-approval-required" && !(await row(locked2.id)).verificationRequired, `an unlock code also confirms a new email (got ${r.status} ${r.message})`);
  r = await verify(locked.id, "1234", "login");
  check(r.message === "Invalid OTP", "an unlock code works once");
}

async function cleanup() {
  const ids = (await user.findAll({ where: { email: { [Op.like]: `${RUN}-%` } }, attributes: ["id"], raw: true })).map((x) => x.id);
  if (!ids.length) return;
  for (const model of [address, billingAddress, deviceToken]) await model.destroy({ where: { userId: ids }, force: true });
  await user.destroy({ where: { id: ids }, force: true });
}

run()
  .catch((error) => failures.push(`crashed: ${error.stack || error.message}`))
  .finally(async () => {
    await new Promise((resolve) => setTimeout(resolve, 500)); // billing addresses are saved in the background
    await cleanup().catch((error) => failures.push(`cleanup failed: ${error.message}`));
    if (failures.length) {
      console.error(`[signup-security] ${failures.length} failure(s)`);
      failures.forEach((f) => console.error(`  ✗ ${f}`));
    } else {
      console.log("[signup-security] passed");
    }
    await sequelize.close().catch(() => {});
    process.exit(failures.length ? 1 : 0);
  });

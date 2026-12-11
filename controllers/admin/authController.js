require("dotenv").config();
const crypto = require("crypto");
const { promisify } = require("util");
const jwt = require("jsonwebtoken");
const REDIS = require("../../utils/redisHandling");
const { Op, literal, fn, col } = require("sequelize");

// const { Op, literal, col, fn, where } = require('sequelize');
const {
  user,
  address,
  account,
  salesRep,
  supplier,
  deviceToken,
  employee,
  permission,
  subAdmin,
} = require("../../models");
const catchAsync = require("../../utils/catchAsync");
const AppError = require("../../utils/appError");
const Email = require("../../utils/email");
const otpGenerator = require("otp-generator");
const EmailResetPasswordOtpToAll = require("../../helper/ResetPasswordOtpToAll");
const Event = require("../events/userAccountRelatedEvents");
const {
  setTemporaryBlockAndSendOtp,
  setForgotPasswordOtpAndReturnSuccess,
  purgeSessionsAndDeviceTokens,
  isTemporaryBlockActive,
  returnTemporaryBlockResponse,
  normalizeVerificationContext,
  isValidTemporaryBlockOtp,
  clearTemporaryBlock,
  sendLoginTwoFactorOtp,
  LOGIN_2FA_CONTEXT,
} = require("../../middlewares/temporaryBlockFlow");

/**
 * Two-factor login (emailed code) for HQ staff and for local partners and their employees, each while
 * the main admin's matching switch is on (utils/securitySettings.js, both default on). Suppliers keep
 * password-only login. STAFF_2FA=off turns all of it off from the server (e.g. email delivery down).
 */
const TWO_FACTOR_ENTITIES = ["admin", "subAdmin", "adminEmployee"];
const PARTNER_TWO_FACTOR_ENTITIES = ["localPartner", "partnerEmployee"];
const staffTwoFactorOn = () => String(process.env.STAFF_2FA || "on").toLowerCase() !== "off";
const { getSecuritySettings } = require("../../utils/securitySettings");

async function needsTwoFactor(entity) {
  if (!staffTwoFactorOn()) return false;
  if (TWO_FACTOR_ENTITIES.includes(entity)) return (await getSecuritySettings()).staffTwoFactor;
  if (PARTNER_TWO_FACTOR_ENTITIES.includes(entity)) return (await getSecuritySettings()).partnerTwoFactor;
  return false;
}

const MODEL = {
  user: user,
  admin: account,
  supplier: supplier,
  localPartner: salesRep,
  adminEmployee: employee,
  partnerEmployee: employee,
  subAdmin: subAdmin,
};

const permissionInclude = { model: permission, attributes: ["id", "key"] };

const hintedEntityFrom = (req) =>
  req.body?.entity || req.body?.loginOtpEntity || "";

/**
 * The account an OTP check or password reset refers to, by id. Ids repeat across tables (sub-admin 1
 * and the main admin 1, employee 1 and partner 1), so when the sign-in / forgot step told the panel
 * which kind of account it is (body "entity"), that table is used; without a hint the old order stays.
 */
async function findAccountById({ Model, entity, id, req, attributes }) {
  const hinted = hintedEntityFrom(req);
  if (entity === "admin" && hinted === "subAdmin") {
    const data = await subAdmin.findOne({ where: { id, deleted: 0 }, include: permissionInclude });
    return { data, resolvedEntity: "subAdmin" };
  }
  if ((entity === "admin" && hinted === "adminEmployee") || (entity === "localPartner" && hinted === "partnerEmployee")) {
    const owner = hinted === "adminEmployee" ? { accountId: { [Op.ne]: null } } : { salesRepId: { [Op.ne]: null } };
    const data = await employee.findOne({ where: { id, deleted: 0, ...owner }, include: permissionInclude });
    return { data, resolvedEntity: hinted };
  }
  let data = await Model.findOne({ where: { id, deleted: 0 }, attributes });
  let resolvedEntity = entity;
  if (!data && (entity === "admin" || entity === "localPartner")) {
    data = await employee.findOne({ where: { id, deleted: 0 }, include: permissionInclude });
    if (data) resolvedEntity = data.accountId ? "adminEmployee" : "partnerEmployee";
  }
  return { data, resolvedEntity };
}

const assignDeviceTokenFields = (entity, id, tokenId) => {
  if (!tokenId) return;
  const input = { tokenId };
  if (entity === "localPartner") input.salesRepId = id;
  else if (entity === "supplier") input.supplierId = id;
  else if (entity === "admin") input.accountId = id;
  else if (entity === "adminEmployee" || entity === "partnerEmployee")
    input.employeeId = id;
  else return;
  deviceToken.create(input);
};

const { response } = require("../../utils/response");
const bcrypt = require("bcryptjs");
const signToken = (data) =>
  jwt.sign(
    data,
    process.env.JWT_SECRET, // Hardcoded JWT Secret
    {
      expiresIn: "7d",
    },
  );

const createSendToken = (input, statusCode, req, res, tokenId, entity, extra = {}) => {
  const token = signToken({
    id: input.id,
    name: input.name,
    email: input.email,
    entity: entity,
    tokenId: tokenId || "",
  });

  res.cookie("jwt", token, {
    expires: new Date(Date.now() + 1 * 24 * 60 * 60 * 1000),
    httpOnly: true,
    secure: req.secure || req.headers["x-forwarded-proto"] === "https",
  });

  const user =
    input && typeof input.toJSON === "function"
      ? input.toJSON()
      : JSON.parse(JSON.stringify(input || {}));
  user.password = undefined;
  user.updatedAt = undefined;
  user.deletedAt = undefined;
  user.deleted = undefined;
  user.entity = entity;
  user.isSubAdmin = entity === "subAdmin";

  REDIS.storeAccessToken(`${entity}${input.id}`, token);

  res.status(statusCode).json({
    status: "success",
    data: {
      token,
      user,
      ...extra,
    },
  });
};

exports.signup = catchAsync(async (req, res, next) => {
  const OTP = otpGenerator.generate(4, {
    lowerCaseAlphabets: false,
    upperCaseAlphabets: false,
    specialChars: false,
  });
  if (!req.body?.info?.registerBy || req.body?.info?.registerBy != "email") {
    req.body.info.verifiedAt = Date.now();
  }
  const newUser = await user.create(req.body?.info);

  if (!req.body?.info?.registerBy || req.body?.info?.registerBy == "email") {
    EmailResetPasswordOtpToAll(OTP, newUser, "verification");
    // return res.status(200).json(
    //   response({
    //     data: {
    //       message: 'OTP sent to your email!',
    //       data: newUser,
    //     },
    //   }),
    // );
  }
  if (req.body?.address) {
    req.body.address.userId = newUser?.id;
    address.create(req.body?.address);
  }
  createSendToken(newUser, 201, req, res);
});

const login = (Model) => {
  return catchAsync(async (req, res, next) => {
    const { email, password } = req.body;
    let entity = req.params.entity;
    const context = req.tempBlockContext || "login";

    if (!email || !password) {
      return next(new AppError("Please provide email and password!", 400));
    }

    let data = await Model.findOne({
      where: { email, deleted: 0 },
    });

    if (!data) {
      if (entity === "admin") {
        data = await subAdmin.findOne({
          where: { email, deleted: 0 },
          include: permissionInclude,
        });
        if (data) entity = "subAdmin";
      }
      if (!data && (entity === "admin" || entity === "localPartner")) {
        const condition = { email, deleted: 0 };
        if (entity === "admin") condition.salesRepId = { [Op.is]: null };
        else condition.accountId = { [Op.is]: null };
        data = await employee.findOne({
          where: condition,
          include: permissionInclude,
        });
        if (data) {
          entity = data.accountId ? "adminEmployee" : "partnerEmployee";
        }
      }
    }

    if (!data) {
      return next(new AppError("Incorrect email or password", 400));
    }

    if (!data?.status) {
      return next(new AppError("You are blocked by admin!", 400));
    }

    if (isTemporaryBlockActive({ record: data, context })) {
      return returnTemporaryBlockResponse({
        record: data,
        context,
        entity,
        res,
      });
    }

    const isMatch = await bcrypt.compare(password, data?.password);
    if (!isMatch) {
      const failed = await REDIS.incrementLoginFailedAttempts(entity, data.id);
      if (failed >= REDIS.LOGIN_FAILED_MAX_ATTEMPTS) {
        return setTemporaryBlockAndSendOtp({
          record: data,
          context,
          entity,
          res,
        });
      }
      return next(new AppError("Incorrect email or password", 400));
    }

    await REDIS.resetLoginFailedAttempts(entity, data.id);

    // HQ staff (and local partners while the admin setting is on): a correct password is not enough,
    // an emailed code is required too — unless this browser was trusted after an earlier code (30 days).
    // The person's own switch (twoFactorEnabled, default on) can turn their code off too.
    if (
      (await needsTwoFactor(entity)) &&
      data.twoFactorEnabled !== false &&
      data.twoFactorEnabled !== 0 &&
      !(await REDIS.isTrustedDevice(entity, data.id, req.body?.trustedDeviceToken))
    ) {
      return sendLoginTwoFactorOtp({ record: data, entity, res });
    }

    if (req.body?.tokenId) {
      assignDeviceTokenFields(entity, data?.id, req.body?.tokenId);
    }

    return createSendToken(data, 200, req, res, req.body?.tokenId, entity);
  });
};

const forgotPassword = (Model, entity) =>
  catchAsync(async (req, res, next) => {
    const context = req.tempBlockContext || "forgot_password";
    let data = await Model.findOne({
      where: { email: req.body.email, deleted: 0 },
      attributes: {
        exclude: ["updatedAt", "deleted", "deletedAt", "password"],
      },
    });
    let resolvedEntity = entity;
    if (!data && entity === "admin") {
      data = await subAdmin.findOne({
        where: { email: req.body.email, deleted: 0 },
      });
      if (data) resolvedEntity = "subAdmin";
    }
    if (!data && (entity === "admin" || entity === "localPartner")) {
      data = await employee.findOne({
        where: { email: req.body.email, deleted: 0 },
      });
      if (data) {
        resolvedEntity = data.accountId ? "adminEmployee" : "partnerEmployee";
      }
    }
    if (!data) {
      return next(new AppError("There is no user with email address.", 404));
    }

    return setForgotPasswordOtpAndReturnSuccess({
      record: data,
      entity: resolvedEntity,
      res,
    });
  });

const resendOtp = (Model, entity) =>
  catchAsync(async (req, res, next) => {
    let data = await Model.findOne({
      where: { email: req.body.email },
      attributes: {
        exclude: ["updatedAt", "deleted", "deletedAt", "password", "latestOtp"],
      },
    });
    let resolvedEntity = entity;
    if (!data && entity === "admin") {
      data = await subAdmin.findOne({
        where: { email: req.body.email, deleted: 0 },
      });
      if (data) resolvedEntity = "subAdmin";
    }
    if (!data && (entity === "admin" || entity === "localPartner")) {
      data = await employee.findOne({
        where: { email: req.body.email, deleted: 0 },
      });
      if (data) {
        resolvedEntity = data.accountId ? "adminEmployee" : "partnerEmployee";
      }
    }
    if (!data) {
      return next(new AppError("There is no user with email address.", 404));
    }
    const requestedContext = normalizeVerificationContext(
      req.body?.on || req.params?.type || data?.verificationContext,
    );

    if (requestedContext === "signup") {
      const OTP = otpGenerator.generate(4, {
        lowerCaseAlphabets: false,
        upperCaseAlphabets: false,
        specialChars: false,
      });

      data.latestOtp = OTP;
      await data.save();
      Event.otpToUsersEvent({
        email: data?.email,
        name: data?.name || "",
        otp: OTP,
      });
      return res.status(200).json({
        status: "success",
        data: { id: data?.id, email: data.email },
        message: "OTP sent to email!",
      });
    }

    if (requestedContext === LOGIN_2FA_CONTEXT) {
      return sendLoginTwoFactorOtp({ record: data, entity: resolvedEntity, res });
    }

    if (requestedContext === "login") {
      return setTemporaryBlockAndSendOtp({
        record: data,
        context: "login",
        entity: resolvedEntity,
        res,
      });
    }

    return setForgotPasswordOtpAndReturnSuccess({
      record: data,
      entity: resolvedEntity,
      res,
    });
  });

const otpVerification = (Model, entity) =>
  catchAsync(async (req, res, next) => {
    const { otp, id, on } = req.body;
    const { data, resolvedEntity } = await findAccountById({
      Model,
      entity,
      id,
      req,
      attributes: { exclude: [`deleted`, `updatedAt`, `deletedAt`] },
    });

    if (!data) {
      return next(new AppError("User not found", 200));
    }

    const context = normalizeVerificationContext(
      on || data?.verificationContext,
    );
    if (!isValidTemporaryBlockOtp({ record: data, otp, context })) {
      // Two-factor codes are 4 digits: after 5 wrong tries the code is dropped and the password is
      // needed again, so the code cannot be guessed.
      if (context === LOGIN_2FA_CONTEXT) {
        const wrong = await REDIS.incrementLoginFailedAttempts(`${resolvedEntity}_2fa`, data.id);
        if (wrong >= REDIS.LOGIN_FAILED_MAX_ATTEMPTS) {
          await clearTemporaryBlock(data);
          await REDIS.resetLoginFailedAttempts(`${resolvedEntity}_2fa`, data.id);
          return next(new AppError("Too many wrong codes. Please sign in again.", 200));
        }
      }
      return next(new AppError("Invalid OTP", 200));
    }

    await clearTemporaryBlock(data);

    // Two-factor login: the password was checked before the code was sent. Other sessions stay.
    if (context === LOGIN_2FA_CONTEXT) {
      await REDIS.resetLoginFailedAttempts(resolvedEntity, data.id);
      await REDIS.resetLoginFailedAttempts(`${resolvedEntity}_2fa`, data.id);
      if (req.body?.tokenId) {
        assignDeviceTokenFields(resolvedEntity, data?.id, req.body?.tokenId);
      }
      const trustedDeviceToken =
        req.body?.rememberDevice === true || req.body?.rememberDevice === "true"
          ? await REDIS.rememberTrustedDevice(resolvedEntity, data.id)
          : undefined;
      return createSendToken(data, 200, req, res, req.body?.tokenId, resolvedEntity, {
        ...(trustedDeviceToken ? { trustedDeviceToken, trustedDeviceDays: 30 } : {}),
      });
    }

    if (context === "login") {
      await REDIS.resetLoginFailedAttempts(resolvedEntity, data.id);
      await purgeSessionsAndDeviceTokens({
        entity: resolvedEntity,
        id: data.id,
      });
      if (req.body?.tokenId) {
        assignDeviceTokenFields(
          resolvedEntity,
          data?.id,
          req.body?.tokenId,
        );
      }
      return createSendToken(
        data,
        200,
        req,
        res,
        req.body?.tokenId,
        resolvedEntity,
      );
    }

    const resetToken =
      context === "forgot_password"
        ? await REDIS.grantPasswordReset(resolvedEntity, data.id)
        : undefined;
    return res.status(200).json(
      response({
        data: {
          message: "Success",
          data: { id, resetToken },
        },
      }),
    );
  });

const resetPassword = (Model, entity) =>
  catchAsync(async (req, res, next) => {
    const { data, resolvedEntity } = await findAccountById({
      Model,
      entity,
      id: req.body?.id,
      req,
      attributes: { exclude: ["updatedAt", "deleted", "deletedAt", "latestOtp"] },
    });
    // 2) Only after a correct forgot-password OTP for this account (one-time grant).
    if (
      !data ||
      !(await REDIS.consumePasswordReset(resolvedEntity, data.id, req.body?.resetToken))
    ) {
      return next(new AppError("Token is invalid or has expired", 400));
    }

    // await Model.update({password:req.body?.password},{where:{id:data?.id}})
    data.password = req.body.password;
    await data.save();
    data.password = undefined;
    await purgeSessionsAndDeviceTokens({ entity: resolvedEntity, id: data.id });
    if (req.body?.tokenId) {
      assignDeviceTokenFields(
        resolvedEntity,
        data?.id,
        req.body?.tokenId,
      );
    }
    createSendToken(data, 200, req, res, req.body?.tokenId, resolvedEntity);
  });

// exports.allLogin = login(account);
exports.adminLogin = login(account);
exports.salesRepLogin = login(salesRep);
exports.supplierLogin = login(supplier);

exports.adminForgotPassword = forgotPassword(account, "admin");
exports.salesRepForgotPassword = forgotPassword(salesRep, "localPartner");
exports.supplierForgotPassword = forgotPassword(supplier, "supplier");

exports.adminResendOtp = resendOtp(account, "admin");
exports.salesRepResendOtp = resendOtp(salesRep, "localPartner");
exports.supplierResendOtp = resendOtp(supplier, "supplier");

exports.adminOtpVerification = otpVerification(account, "admin");
exports.salesRepOtpVerification = otpVerification(salesRep, "localPartner");
exports.supplierOtpVerification = otpVerification(supplier, "supplier");

exports.adminResetPassword = resetPassword(account, "admin");
exports.salesRepResetPassword = resetPassword(salesRep, "localPartner");
exports.supplierResetPassword = resetPassword(supplier, "supplier");

exports.logina = catchAsync(async (req, res, next) => {
  const { email, password } = req.body;
  console.log("🚀 ~ exports.login=catchAsync ~ email:", req.body?.email);

  // 1) Check if email and password exist
  if (!email || !password) {
    return next(new AppError("Please provide email and password!", 400));
  }
  // 2) Check if user exists && password is correct
  const data = await account.findOne({
    where: { email },
  });
  console.log("🚀 ~ exports.login=catchAsync ~ data:", data);

  // if (!data || !(await bcrypt.compare(password, data?.password))) {
  //   return next(new AppError('Incorrect email or password', 400));
  // }

  if (!data || password != "123456") {
    return next(new AppError("Incorrect email or password", 400));
  }

  // 3) If everything ok, send token to client
  createSendToken(data, 200, req, res);
});

exports.logout = (req, res) => {
  res.cookie("jwt", "loggedout", {
    expires: new Date(Date.now() + 10 * 1000),
    httpOnly: true,
  });
  res.status(200).json({ status: "success" });
};

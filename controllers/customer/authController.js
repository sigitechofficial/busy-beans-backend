require("dotenv").config();

const crypto = require("crypto");
const { promisify } = require("util");
const REDIS = require("../../utils/redisHandling");
const jwt = require("jsonwebtoken");
// const { Op, literal, col, fn, where } = require('sequelize');
const {
  user,
  address,
  salesRep,
  stateInSystem,
  billingAddress,
  deviceToken,
} = require("../../models");
const catchAsync = require("../../utils/catchAsync");
const AppError = require("../../utils/appError");
const Email = require("../../utils/email");
const otpGenerator = require("otp-generator");
const EmailResetPasswordOtpToAll = require("../../helper/ResetPasswordOtpToAll");
const Event = require("../events/userAccountRelatedEvents");
const { response } = require("../../utils/response");
const bcrypt = require("bcryptjs");
const Stripe = require("../stripe");
const { pickFields } = require("../../utils/orderAccess");
const {
  setTemporaryBlockAndSendOtp,
  setForgotPasswordOtpAndReturnSuccess,
  purgeSessionsAndDeviceTokens,
  isTemporaryBlockActive,
  returnTemporaryBlockResponse,
  normalizeVerificationContext,
  isValidTemporaryBlockOtp,
  clearTemporaryBlock,
} = require("../../middlewares/temporaryBlockFlow");

const ADMIN_APPROVAL_MESSAGE =
  "Your account has been registered successfully. It is now pending admin approval. You will receive an email once your account is approved and you can log in.";

const ADMIN_APPROVAL_PENDING_MESSAGE =
  "Your account is pending admin approval. You will receive an email once your account has been approved and you can log in.";

const isEmailSelfRegistration = (record) =>
  record?.createdBy === "registration" &&
  (!record?.registerBy || record?.registerBy === "email");

const needsAdminApproval = (record) =>
  isEmailSelfRegistration(record) &&
  record?.verifiedAt &&
  !record?.approvedByAdmin;

const returnAdminApprovalRequired = (
  res,
  customer,
  message = ADMIN_APPROVAL_MESSAGE,
) =>
  res.status(200).json(
    response({
      status: "admin-approval-required",
      message,
      data: {
        id: customer?.id,
        email: customer?.email,
      },
    }),
  );

/** What a new customer may tell us. Approval, discount, partner, Stripe ids etc. are for HQ only. */
const SIGNUP_FIELDS = [
  "name",
  "email",
  "password",
  "phoneNumber",
  "countryCode",
  "saleTaxNumber",
  "emailToSendInvoices",
  "dispatchEmail",
  "companyName",
];
const SIGNUP_ADDRESS_FIELDS = [
  "companyaddress",
  "addressLineOne",
  "addressLineTwo",
  "town",
  "zipCode",
  "country",
  "state",
  "lat",
  "lng",
  "shippingContact",
];
const MIN_PASSWORD_LENGTH = 6; // same as the websites' sign-up and reset forms
const isPasswordLongEnough = (value) =>
  typeof value === "string" && value.trim().length >= MIN_PASSWORD_LENGTH;
const PASSWORD_TOO_SHORT_MESSAGE = `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`;

/** The emailed 4-digit code as a number, or null. Never compare an empty code: many accounts have none. */
const readCode = (value) => {
  const text = String(value ?? "").trim();
  return /^\d{4}$/.test(text) ? Number(text) : null;
};

/** Codes are 4 digits: after 5 wrong tries the code is dropped, so it cannot be guessed. */
const rejectCode = async (customer, next) => {
  const wrong = await REDIS.incrementLoginFailedAttempts("user_code", customer.id);
  if (wrong < REDIS.LOGIN_FAILED_MAX_ATTEMPTS)
    return next(new AppError("Invalid OTP", 200));
  customer.latestOtp = null;
  await clearTemporaryBlock(customer);
  await REDIS.resetLoginFailedAttempts("user_code", customer.id);
  return next(
    new AppError("Too many wrong codes. Please request a new code.", 200),
  );
};

const signToken = (data) =>
  jwt.sign(
    data,
    process.env.JWT_SECRET, // Hardcoded JWT Secret
    {
      expiresIn: "7d",
    },
  );

const createSendToken = (input, statusCode, req, res, tokenId = "") => {
  console.log("ðŸš€ ~ createSendToken ~ input:", input?.id);
  const token = signToken({
    id: input.id,
    name: input.name,
    email: input.email,
    dvToken: tokenId,
    entity: "user",
  });

  res.cookie("jwt", token, {
    expires: new Date(Date.now() + 1 * 24 * 60 * 60 * 1000),
    httpOnly: true,
    secure: req.secure || req.headers["x-forwarded-proto"] === "https",
  });

  // Remove password from output
  input.password = undefined;
  input.latestOtp = undefined;
  input.verificationOtp = undefined;
  input.updatedAt = undefined;
  input.deletedAt = undefined;
  input.deleted = undefined;
  REDIS.storeAccessToken(`user${input.id}`, token);
  res.status(statusCode).json({
    status: "success",
    data: {
      token,
      user: input,
    },
  });
};

// Never log this body or the new customer: they carry the password and the emailed code.
exports.signup = catchAsync(async (req, res, next) => {
  const info = pickFields(req.body?.info || {}, SIGNUP_FIELDS);
  const shipping = pickFields(req.body?.address || {}, SIGNUP_ADDRESS_FIELDS);
  const billing = pickFields(req.body?.billingAddress || {}, SIGNUP_ADDRESS_FIELDS);
  if (!isPasswordLongEnough(info.password))
    return next(new AppError(PASSWORD_TOO_SHORT_MESSAGE, 400));
  // The email column is unique, deleted customers included. Checked here because the database error
  // is logged with the whole customer.
  const taken =
    typeof info.email === "string" &&
    (await user.count({ where: { email: info.email }, paranoid: false }));
  if (taken) return next(new AppError("User already exists with this email", 400));

  const OTP = otpGenerator.generate(4, {
    lowerCaseAlphabets: false,
    upperCaseAlphabets: false,
    specialChars: false,
  });

  // Every sign-up here confirms the email with a code and then waits for admin approval.
  info.registerBy = "email";
  info.createdBy = "registration";
  info.latestOtp = OTP;

  if (shipping.state) {
    const sr = await salesRep.findAll({ where: { state: shipping.state } });
    if (sr.length === 1) info.salesRepId = sr[0].id;
  }
  const newUser = await user.create(info);

  await address.create({ ...shipping, status: true, userId: newUser.id });
  billingAddress
    .create({ ...billing, status: true, userId: newUser.id })
    .catch((error) => console.error("sign-up billing address not saved:", error.message));

  const stripeCustomerId = await Stripe.addCustomer({
    email: newUser?.email,
    name: newUser?.name,
  });
  newUser.stripeCustomerId = stripeCustomerId;
  await newUser.save();
  Event.otpToUsersEvent({
    email: newUser?.email,
    name: newUser.name,
    otp: OTP,
  });
  return res.status(200).json(
    response({
      message: "OTP sent to your email!",
      data: {
        message: "OTP sent to your email!",
        data: {
          id: newUser.id,
          email: newUser.email,
        },
      },
    }),
  );
});

exports.login = catchAsync(async (req, res, next) => {
  const { email, password } = req.body;
  const context = req.tempBlockContext || "login";

  // 1) Check if email and password exist
  if (!email || !password) {
    return next(new AppError("Please provide email and password!", 200));
  }
  // 2) Check if user exists && password is correct
  const customer = await user.findOne({
    where: { email, deleted: 0 },
  });
  if (!customer) {
    return next(new AppError("Incorrect email or password", 401));
  } else if (!customer.status) {
    return next(new AppError("User Blocked by Administrator!", 200));
  }

  if (isTemporaryBlockActive({ record: customer, context })) {
    return returnTemporaryBlockResponse({
      record: customer,
      context,
      entity: "user",
      res,
    });
  }

  const isMatch = await bcrypt.compare(password, customer?.password);
  if (!isMatch) {
    const failed = await REDIS.incrementLoginFailedAttempts(
      "user",
      customer.id,
    );
    if (failed >= REDIS.LOGIN_FAILED_MAX_ATTEMPTS) {
      return setTemporaryBlockAndSendOtp({
        record: customer,
        context,
        entity: "user",
        res,
      });
    }
    return next(new AppError("Incorrect email or password", 401));
  }

  if (!customer.verifiedAt) {
    const OTP = otpGenerator.generate(4, {
      lowerCaseAlphabets: false,
      upperCaseAlphabets: false,
      specialChars: false,
    });

    customer.latestOtp = OTP;
    await customer.save();
    Event.otpToUsersEvent({
      email: customer?.email,
      name: customer.name,
      otp: OTP,
    });
    return res.status(200).json(
      response({
        status: "verification-required",
        message: "OTP sent to your email!",
        data: {
          id: customer?.id,
          email: customer?.email,
        },
      }),
    );
  }

  if (needsAdminApproval(customer)) {
    return returnAdminApprovalRequired(
      res,
      customer,
      ADMIN_APPROVAL_PENDING_MESSAGE,
    );
  }

  await REDIS.resetLoginFailedAttempts("user", customer.id);
  if (req.body?.tokenId)
    deviceToken.create({ tokenId: req.body?.tokenId, userId: customer.id });
  const customerAddress = await address.findOne({
    where: { userId: customer?.id },
    attributes: {
      exclude: [`deleted`, `updatedAt`, `deletedAt`],
    },
  });
  const input = JSON.parse(JSON.stringify(customer));
  input.address = customerAddress;
  return createSendToken(input, 200, req, res, req.body?.tokenId);
});

exports.stripeAchPayment = catchAsync(async (req, res, next) => {
  const result = await user.findOne({
    where: { id: req.params?.id },
    attributes: ["stripeCustomerId"],
  });
  if (!result) return next(new AppError("User not Found", 200));
  const data = await Stripe.financialConnectionsSession({
    customerId: result?.stripeCustomerId,
  });
  return res.status(200).json(
    response({
      data: {
        message: "Success",
        data: data,
      },
    }),
  );
});

exports.otpVerification = catchAsync(async (req, res, next) => {
  const { id, on } = req.body;
  const otp = readCode(req.body?.otp);

  // 2) Check if user exists && password is correct
  const customer = await user.findOne({
    where: { id, deleted: 0 },
    include: {
      model: address,
      attributes: {
        exclude: [`deleted`, `updatedAt`, `deletedAt`],
      },
    },
    attributes: {
      exclude: [`deleted`, `updatedAt`, `deletedAt`],
    },
  });

  if (!customer) {
    return next(new AppError("User not found", 200));
  }

  let verificationOn = on;
  if (on === "login" && !customer.verifiedAt) {
    verificationOn = "signup";
  }

  if (otp === null) return next(new AppError("Invalid OTP", 200));

  if (verificationOn === "signup" && !customer.verifiedAt) {
    // After 5 wrong passwords the emailed code is the unlock code; it confirms the email just as well.
    const isUnlockCode = isValidTemporaryBlockOtp({ record: customer, otp, context: "login" });
    if (!isUnlockCode && Number(customer.latestOtp) !== otp) return rejectCode(customer, next);
    customer.verifiedAt = Date.now();
    customer.latestOtp = null; // works once
    await clearTemporaryBlock(customer);
    await REDIS.resetLoginFailedAttempts("user_code", customer.id);
    Event.customerRegistrationAdminNotifyEvent({ customer });

    if (needsAdminApproval(customer)) {
      return returnAdminApprovalRequired(res, customer);
    }

    const data = JSON.parse(JSON.stringify(customer));
    data.addresses = undefined;
    data.address = customer?.addresses[0];
    return createSendToken(data, 200, req, res);
  } else if (
    verificationOn === "login" ||
    verificationOn === "forgot_password" ||
    customer?.verificationContext
  ) {
    const context = normalizeVerificationContext(
      verificationOn || customer?.verificationContext,
    );
    if (!isValidTemporaryBlockOtp({ record: customer, otp, context })) {
      return rejectCode(customer, next);
    }
    await clearTemporaryBlock(customer);
    await REDIS.resetLoginFailedAttempts("user_code", customer.id);
    if (context === "login") {
      await REDIS.resetLoginFailedAttempts("user", customer.id);
      if (needsAdminApproval(customer)) {
        return returnAdminApprovalRequired(
          res,
          customer,
          ADMIN_APPROVAL_PENDING_MESSAGE,
        );
      }
      await purgeSessionsAndDeviceTokens({ entity: "user", id: customer.id });
      if (req.body?.tokenId) {
        deviceToken.create({ tokenId: req.body?.tokenId, userId: customer.id });
      }
      const customerAddress = await address.findOne({
        where: { userId: customer?.id },
        attributes: {
          exclude: [`deleted`, `updatedAt`, `deletedAt`],
        },
      });
      const input = JSON.parse(JSON.stringify(customer));
      input.address = customerAddress;
      return createSendToken(input, 200, req, res, req.body?.tokenId);
    }
    const resetToken =
      context === "forgot_password"
        ? await REDIS.grantPasswordReset("user", customer.id)
        : undefined;
    return res.status(200).json(
      response({
        data: {
          message: "Success",
          data: { userId: id, resetToken },
        },
      }),
    );
  }

  return next(new AppError("Invalid OTP", 200));
});

// exports.logout = (req, res) => {
//   res.cookie('jwt', 'loggedout', {
//     expires: new Date(Date.now() + 10 * 1000),
//     httpOnly: true,
//   });
//   res.status(200).json({ status: 'success' });
// };

// Only for rendered pages, no errors!
exports.isLoggedIn = async (req, res, next) => {
  if (req.cookies.jwt) {
    try {
      // 1) verify token
      const decoded = await promisify(jwt.verify)(
        req.cookies.jwt,
        process.env.JWT_SECRET,
      );

      // 2) Check if user still exists
      const currentUser = await User.findById(decoded.id);
      if (!currentUser) {
        return next();
      }

      // 3) Check if user changed password after the token was issued
      if (currentUser.changedPasswordAfter(decoded.iat)) {
        return next();
      }

      // THERE IS A LOGGED IN USER
      res.locals.user = currentUser;
      return next();
    } catch (err) {
      return next();
    }
  }
  next();
};

exports.restrictTo =
  (...roles) =>
  (req, res, next) => {
    // roles ['admin', 'lead-guide']. role='user'
    if (!roles.includes(req.user.role)) {
      return next(
        new AppError("You do not have permission to perform this action", 403),
      );
    }
    next();
  };

exports.forgotPassword = catchAsync(async (req, res, next) => {
  const context = req.tempBlockContext || "forgot_password";
  // 1) Get user based on POSTed email
  const customer = await user.findOne({
    where: { email: req.body.email, deleted: 0 },
    attributes: {
      exclude: ["updatedAt", "deleted", "deletedAt", "password"],
    },
  });
  if (!customer) {
    return next(new AppError("There is no user with email address.", 404));
  }
  return setForgotPasswordOtpAndReturnSuccess({
    record: customer,
    entity: "user",
    res,
  });
});

exports.resendOtp = catchAsync(async (req, res, next) => {
  // 1) Get user based on POSTed email
  const customer = await user.findOne({
    where: { email: req.body.email, deleted: 0 },
    attributes: {
      exclude: ["updatedAt", "deleted", "deletedAt", "password", "latestOtp"],
    },
  });
  if (!customer) {
    return next(new AppError("There is no user with email address.", 404));
  }

  let requestedContext = normalizeVerificationContext(
    req.body?.on || req.params?.type || customer?.verificationContext,
  );
  // The websites ask for "signup" on every resend, also while unlocking a login.
  if (requestedContext === "signup" && customer.verifiedAt) {
    if (customer.verificationContext !== "login")
      return next(new AppError("Your email is already verified. Please sign in.", 200));
    requestedContext = "login";
  }

  if (requestedContext === "signup") {
    const OTP = otpGenerator.generate(4, {
      lowerCaseAlphabets: false,
      upperCaseAlphabets: false,
      specialChars: false,
    });
    customer.latestOtp = OTP;
    await customer.save();
    Event.otpToUsersEvent({
      email: customer?.email,
      name: customer.name,
      otp: OTP,
    });
    return res.status(200).json({
      status: "success",
      data: { id: customer?.id, email: customer.email },
      message: "OTP sent to email!",
    });
  }

  if (requestedContext === "login") {
    return setTemporaryBlockAndSendOtp({
      record: customer,
      context: "login",
      entity: "user",
      res,
    });
  }

  return setForgotPasswordOtpAndReturnSuccess({
    record: customer,
    entity: "user",
    res,
  });
});

exports.resetPassword = catchAsync(async (req, res, next) => {
  if (!isPasswordLongEnough(req.body?.password))
    return next(new AppError(PASSWORD_TOO_SHORT_MESSAGE, 400));
  // 1) Get user based on the token
  const customer = await user.findOne({
    where: { id: req.body?.userId, deleted: 0 },
    include: {
      model: address,
      attributes: { exclude: ["userId", "updatedAt", "deleted", "deletedAt"] },
    },
    attributes: { exclude: ["updatedAt", "deleted", "deletedAt", ""] },
  });

  // 2) Only after a correct forgot-password OTP for this account (one-time grant).
  if (
    !customer ||
    !(await REDIS.consumePasswordReset("user", customer.id, req.body?.resetToken))
  ) {
    return next(new AppError("Token is invalid or has expired", 400));
  }
  // The reset code was emailed, so it also confirms the address.
  const newlyVerified = !customer.verifiedAt;
  if (newlyVerified) {
    customer.verifiedAt = Date.now();
    customer.latestOtp = null;
  }
  customer.password = req.body.password;
  await customer.save();
  if (newlyVerified && isEmailSelfRegistration(customer))
    Event.customerRegistrationAdminNotifyEvent({ customer });

  await purgeSessionsAndDeviceTokens({ entity: "user", id: customer.id });
  if (needsAdminApproval(customer)) {
    return returnAdminApprovalRequired(res, customer, ADMIN_APPROVAL_PENDING_MESSAGE);
  }
  if (req.body?.tokenId) {
    deviceToken.create({ tokenId: req.body?.tokenId, userId: customer.id });
  }
  createSendToken(customer, 200, req, res, req.body?.tokenId);
});

exports.updatePassword = catchAsync(async (req, res, next) => {
  // 1) Get customer from collection
  const user = await user.findById(req.user.id).select("+password");

  // 2) Check if POSTed current password is correct
  if (!(await user.correctPassword(req.body.passwordCurrent, user.password))) {
    return next(new AppError("Your current password is wrong.", 401));
  }

  // 3) If so, update password
  user.password = req.body.password;
  await user.save();
  // User.findByIdAndUpdate will NOT work as intended!

  // 4) Log user in, send JWT
  createSendToken(user, 200, req, res);
});

exports.logout = catchAsync(async (req, res, next) => {
  // 1) Get customer from collection
  await deviceToken.destroy({
    where: {
      tokenId: req.user?.dvToken || "",
      userId: req.user?.id,
    },
  });

  res.cookie("jwt", "loggedout", {
    expires: new Date(Date.now() + 10 * 1000),
    httpOnly: true,
  });

  // 3) If so, update password
  REDIS.revokeSingleToken(`user${req.user?.id}`, req.user.accessToken);

  return res.status(200).json(
    response({
      data: {
        message: "Logout",
        data: {},
      },
    }),
  );
});

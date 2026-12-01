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

exports.signup = catchAsync(async (req, res, next) => {
  console.log("ðŸš€ ~ exports.signup=catchAsync ~  req.body keys:", Object.keys(req.body || {}));

  const OTP = otpGenerator.generate(4, {
    lowerCaseAlphabets: false,
    upperCaseAlphabets: false,
    specialChars: false,
  });

  const registerBy = req.body?.info?.registerBy || "email";
  req.body.info.registerBy = registerBy;

  if (registerBy === "email") {
    delete req.body.info.verifiedAt;
    delete req.body.info.approvedByAdmin;
  } else {
    req.body.info.verifiedAt = Date.now();
    req.body.info.approvedByAdmin = Date.now();
  }

  const sr = await salesRep.findAll({
    where: { state: req.body?.address?.state },
  });

  if (sr && sr.length === 1) {
    req.body.info.salesRepId = sr[0]?.id;
  }
  console.log("ðŸš€ ~ exports.signup=catchAsync ~ sr:", sr?.id);
  req.body.info.latestOtp = OTP;
  const newUser = await user.create(req.body?.info);

  req.body.address.userId = newUser?.id;
  req.body.billingAddress.userId = newUser?.id;
  const defaultAddress = await address.create(req.body?.address);
  billingAddress.create(req.body?.billingAddress);
  console.log(
    "ðŸš€ ~ exports.signup=catchsasdsadasdasdasdsdAsync ~ req.body?.address:",
    defaultAddress,
  );

  const stripeCustomerId = await Stripe.addCustomer({
    email: newUser?.email,
    name: newUser?.name,
  });
  newUser.stripeCustomerId = stripeCustomerId;
  await newUser.save();
  const input = JSON.parse(JSON.stringify(newUser));
  input.address = defaultAddress;
  if (registerBy === "email") {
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
            id: input?.id,
            email: input?.email,
          },
        },
      }),
    );
  }

  Event.userAccountCreatedEvent({ email: newUser?.email, name: newUser?.name });
  createSendToken(newUser, 201, req, res);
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
  const { otp, id, on } = req.body;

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
  console.log("ðŸš€ ~ exports.login=catchAsync ~ customer:", customer);

  if (!customer) {
    return next(new AppError("User not found", 200));
  }

  let verificationOn = on;
  if (on === "login" && !customer.verifiedAt) {
    verificationOn = "signup";
  }

  if (customer.latestOtp == otp && verificationOn == "signup") {
    if (!customer.verifiedAt) {
      customer.verifiedAt = Date.now();
      await customer.save();
      Event.customerRegistrationAdminNotifyEvent({ customer });
    }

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
      return next(new AppError("Invalid OTP", 200));
    }
    await clearTemporaryBlock(customer);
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

  const requestedContext = normalizeVerificationContext(
    req.body?.on || req.params?.type || customer?.verificationContext,
  );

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
  customer.password = req.body.password;
  await customer.save();

  customer.password = undefined;
  await purgeSessionsAndDeviceTokens({ entity: "user", id: customer.id });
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

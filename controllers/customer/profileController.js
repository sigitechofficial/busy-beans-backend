const { user, address, billingAddress } = require("../../models");
const catchAsync = require("../../utils/catchAsync");
const AppError = require("../../utils/appError");
const factory = require("../handlerFactory");
const { response } = require("../../utils/response");
const bcrypt = require("bcryptjs");
const { pickFields } = require("../../utils/orderAccess");

/** What customers may change about themselves. Discounts, approval, Stripe ids etc. are for HQ only. */
const OWN_PROFILE_FIELDS = ["name", "companyName", "phoneNumber", "countryCode", "saleTaxNumber", "emailToSendInvoices"];
const MIN_PASSWORD_LENGTH = 8;

// Never log this body: it can carry the current and the new password.
exports.updateProfile = catchAsync(async (req, res, next) => {
  const userData = req.body?.userData;
  if (req.user.id && userData) {
    const changes = pickFields(userData, OWN_PROFILE_FIELDS);
    const customer = await user.findOne({ where: { id: req.user.id, deleted: 0 } });
    if (!customer) return next(new AppError("Account not found", 404));

    if (userData.newPassword) {
      // 400, not 401: the websites treat a 401 as an expired login and sign the customer out.
      const isMatch =
        Boolean(customer.password) && (await bcrypt.compare(String(userData.oldPassword || ""), customer.password));
      if (!isMatch) return next(new AppError("Current password is incorrect.", 400));
      if (typeof userData.newPassword !== "string" || userData.newPassword.length < MIN_PASSWORD_LENGTH) {
        return next(new AppError(`New password must be at least ${MIN_PASSWORD_LENGTH} characters.`, 400));
      }
      changes.password = userData.newPassword; // hashed by the model's beforeUpdate hook
    }

    await customer.update(changes);
  }

  if (req.body?.addressId) {
    req.body.addressData.userId = undefined;
    req.body.addressData.id = undefined;
    await address.update(req.body?.addressData, {
      where: { id: req.body?.addressId },
    });
  }

  if (req.body?.billingAddressId) {
    req.body.billingAddressData.userId = undefined;
    req.body.billingAddressData.id = undefined;
    await billingAddress.update(req.body?.billingAddressData, {
      where: { id: req.body?.billingAddressId },
    });
  }

  return res.status(200).json({
    status: "success",
    data: {},
  });
});

exports.addAddress = catchAsync(async (req, res, next) => {
  req.body.address.userId = req.params.id;
  const data = await address.create(req.body?.address);

  return res.status(200).json({
    status: "success",
    data: { data },
  });
});

exports.getAllAddress = factory.getAll(address);

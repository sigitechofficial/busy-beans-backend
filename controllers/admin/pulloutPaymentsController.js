const {
  supplier,
  order,
  salesRep,
  user,
  item,
  product,
} = require("../../models");
const catchAsync = require("../../utils/catchAsync");
const AppError = require("../../utils/appError");
const factory = require("../handlerFactory");
const { Op, literal, where, fn } = require("sequelize");
const APIFeatures = require("../../utils/apiFeatures");
const Stripe = require("../stripe");
const sendPaymentPulloutEmail = require("../../helper/paymentPulloutEmail");
const { sendIfAllowed } = require("../../utils/emailSendGate");
const { expireOpenCheckoutsForOrders } = require("../../utils/pulloutState");
// [QBO-POLICY-2026] Post-pullout QBO reconcile disabled — pulloutIntentId stays in DB only, not pushed to admin QBO.
// const {
//   reconcilePulloutSyncStateForOrders,
// } = require("../../services/pulloutSyncStateService");

//TODO creaete a model where we save that paymentintent and the amount update all order and add pulloutsId against them . pull out has status processiong we will add webhook if succeedd than status change orther wise set all order pulloutsId null so we can pull again

exports.pullPaymentsFromPatnersBankAccounts = catchAsync(
  async (req, res, next) => {
    const patner = await salesRep.findOne({ where: { id: req.params.srId } });
    // console.log('🚀 ~ patner:', patner);

    const { amount, orderList, dateAndTime } = req.body;
    console.log(
      "🚀 ~ exports.pullPaymentsFromPatnersBankAccounts=catchAsync ~ orderList:",
      req.body,
    );

    const orderIds = orderList.map((order) => order.id);
    const invoiceNumbers = orderList.map((order) => order.invoiceNumber);
    console.log("🚀 ~ orderIds:", orderIds);

    if (!patner?.defaultBankAccount) {
      return next(
        new AppError(
          "Payments can’t be pulled because the partner has no default bank account attached.",
          400,
        ),
      );
    }

    const pullouts = await Stripe.pullAmountPaymentIntentFromBankAccount({
      amount,
      customerId: patner?.stripeCustomerId,
      savedPaymentMethodId: patner?.defaultBankAccount,
      orders: orderIds,
      invoiceNumbers: invoiceNumbers,
      partner: patner,
    });

    console.log(
      "🚀 ~ exports.pullPaymentsFromPatnersBankAccounts=catchAsync ~ pullouts:",
      pullouts,
    );

    if (pullouts) {
      console.log(
        "🚀 ~ exports.pullPaymentsFromPatnersBankAccounts=catchAsync ~ pullouts:",
        pullouts,
      );
      // Awaited so downstream reconcile / per-order updates see the new
      // adminReceivableStatus + pulloutIntentId values.
      await order.update(
        {
          adminReceivableStatus: true,
          pulloutDate: Date.now(),
          pulloutIntentId: pullouts.paymentIntentId,
        },
        { where: { id: orderIds } },
      );
      for (const ele of orderList) {
        await order.update(
          {
            adminReceivableAmount: ele.adminReceivableAmount,
            localPatnerCommission: ele.localPatnerCommission,
          },
          { where: { id: ele.id } },
        );
      }

      // Pay links created before the pullout would take the admin share again: expire them so the
      // next one is built with the post-pullout split (utils/pulloutState.js).
      await expireOpenCheckoutsForOrders(orderIds, Stripe);

      // [QBO-POLICY-2026] Disabled: no longer push pulloutIntentId to admin QBO after manual pullout.
      // try {
      //   await reconcilePulloutSyncStateForOrders({
      //     orderIds,
      //     orderType: "customer",
      //   });
      // } catch (stateErr) {
      //   console.warn(
      //     "[pullout-state] reconcile failed (manual pullout):",
      //     stateErr?.message,
      //   );
      // }

      // Send email notification to partner about payment pullout
      if (patner?.email) {
        try {
          await sendIfAllowed({
            recipientType: "partner",
            recipientId: patner.id,
            emailType: "payment_pullout",
            recipients: patner.email,
            send: async () => {
              await sendPaymentPulloutEmail({
                partnerEmail: patner.email,
                partner: patner,
                amount: amount,
                orderList: orderList,
                dateAndTime,
              });
            },
          });
          console.log(
            "✅ Payment pullout notification email sent to:",
            patner.email,
          );
        } catch (emailError) {
          console.error("❌ Failed to send pullout email:", emailError);
          // Don't fail the whole operation if email fails
        }
      }
    } else {
      return next(
        new AppError("Unable to process payment pullout at this time.", 400),
      );
    }

    res.status(200).json({
      status: "success",
      data: {},
    });
  },
);

const pullPaymentsFromPartnersBank = async ({ amount, orderList, patner }) => {
  try {
    console.log("🚀 ~ pullPaymentsFromPartnersBank ~ orderList:", orderList);

    const orderIds = orderList.map((order) => order.id);
    const invoiceNumbers = orderList.map((order) => order.invoiceNumber);
    // Step 1: Check if partner has a default bank account
    if (!patner?.defaultBankAccount) {
      throw new AppError(
        "Payments can’t be pulled because the partner has no default bank account attached.",
        400,
      );
    }

    // Step 2: Pull amount from partner using Stripe Financial Connections
    const pullouts = await Stripe.pullAmountPaymentIntentFromBankAccount({
      amount,
      customerId: patner?.stripeCustomerId,
      savedPaymentMethodId: patner?.defaultBankAccount,
      orders: orderIds,
      invoiceNumbers: invoiceNumbers,
      partner: patner,
    });

    // Step 3: If payment successful, update orders
    if (pullouts) {
      // Generate dateAndTime for email (YYYY-MM-DD format to avoid timezone issues)
      const pulloutDateTime = new Date().toISOString().split("T")[0];

      // Set adminReceivableStatus true for all involved orders
      await order.update(
        {
          adminReceivableStatus: true,
          pulloutDate: Date.now(),
          pulloutIntentId: pullouts.paymentIntentId,
        },
        { where: { id: orderIds } },
      );

      // Update adminReceivableAmount and localPatnerCommission per order
      for (const ele of orderList) {
        await order.update(
          {
            adminReceivableAmount: ele.adminReceivableAmount,
            localPatnerCommission: ele.localPatnerCommission,
            proportionalStripeFee: 0,
            grossPartnerAmount: ele.localPatnerCommission,
          },
          { where: { id: ele.id } },
        );
      }

      // Pay links created before the pullout would take the admin share again: expire them.
      await expireOpenCheckoutsForOrders(orderIds, Stripe);

      // [QBO-POLICY-2026] Disabled: no longer push pulloutIntentId to admin QBO after auto pullout.
      // try {
      //   await reconcilePulloutSyncStateForOrders({
      //     orderIds,
      //     orderType: "customer",
      //   });
      // } catch (stateErr) {
      //   console.warn(
      //     "[pullout-state] reconcile failed (auto pullout):",
      //     stateErr?.message,
      //   );
      // }

      // Send email notification to partner about payment pullout
      if (patner?.email) {
        try {
          await sendIfAllowed({
            recipientType: "partner",
            recipientId: patner.id,
            emailType: "payment_pullout",
            recipients: patner.email,
            send: async () => {
              await sendPaymentPulloutEmail({
                partnerEmail: patner.email,
                partner: patner,
                amount: amount,
                orderList: orderList,
                dateAndTime: pulloutDateTime,
              });
            },
          });
          console.log(
            "✅ Automated pullout notification email sent to:",
            patner.email,
          );
        } catch (emailError) {
          console.error(
            "❌ Failed to send automated pullout email:",
            emailError,
          );
          // Don't fail the whole operation if email fails
        }
      }
    }

    return { success: true, pullouts };
  } catch (error) {
    console.error("❌ Error in pullPaymentsFromPartnersBank:", error);
    throw new AppError(error.message || "Payment pulling failed.", 500);
  }
};

async function getOrdersForLocalPartnerAndPullRequestLamda({ localPatner }) {
  try {
    const twoMonthAgo = new Date();
    twoMonthAgo.setMonth(twoMonthAgo.getMonth() - 2);

    console.log(
      "🚀 ~ getOrdersForLocalPartnerAndPullRequestLamda ~ twoMonthAgo:",
      twoMonthAgo,
    );

    const condition = {
      salesRepId: localPatner.id,
      adminReceivableStatus: false,
      localPatnerCommission: 0.0,
      statusId: {
        [Op.in]: [1, 2, 3, 4, 5],
      },
      on: {
        [Op.lte]: twoMonthAgo,
      },
      [Op.not]: {
        [Op.and]: [{ paymentStatus: "paid" }, { PaymentMethod: "card" }],
      },
    };

    console.log(
      "🚀 ~ getOrdersForLocalPartnerAndPullRequestLamda ~ condition:",
      condition,
    );

    const doc = await order.findAll({
      where: condition,
      include: [
        {
          model: item,
          attributes: [
            "id",
            [
              literal(
                `(SELECT products.name FROM products WHERE products.id = items.productId LIMIT 1)`,
              ),
              "product",
            ],
            "qty",
            "price",
            "discount",
            "orderId",
            "productId",
            "wholesalePrice",
          ],
        },
      ],
      attributes: [
        "id",
        [
          literal(`COALESCE(
            (SELECT SUM(salerCommission)
             FROM items
             WHERE items.orderId = order.id ), 0)`),
          "localPatnerCommission",
        ],
        [
          literal(`COALESCE(order.totalBill, 0) - COALESCE((
            SELECT SUM(salerCommission)
            FROM items
            WHERE items.orderId = order.id
          ), 0)`),
          "adminReceivableAmount",
        ],

        [
          literal(`COALESCE(
            (SELECT SUM(wholesalePrice)
             FROM items
             WHERE items.orderId = order.id ), 0)`),
          "wholesalePrice",
        ],
        "paymentStatus",
        "adminReceivableStatus",
        "shippingCharges",
        "invoiceNumber",
      ],
    });

    if (!doc || doc.length < 1) {
      console.log(
        `🚀❌ ~ NO ORDER ARE TEHRE TO PULL OUT MONEY FROM: localPatner ${localPatner.id}`,
        false,
      );
      return false;
    } else {
      console.log(
        `🔄 ~ (${doc?.length}) ORDER ARE TEHRE TO PULL OUT MONEY FROM: localPatner ${localPatner.id}`,
      );
    }

    const input = JSON.parse(JSON.stringify(doc));

    // Calculate total adminReceivableAmount
    const totalAdminReceivableAmount = input.reduce((sum, order) => {
      const value = parseFloat(order.adminReceivableAmount) || 0;
      return sum + value;
    }, 0);

    pullPaymentsFromPartnersBank({
      amount: totalAdminReceivableAmount,
      orderList: input,
      patner: localPatner,
    });

    return input.length;
  } catch (error) {
    console.error(
      "❌ Error in getOrdersForLocalPartnerAndPullRequestLamda:",
      error,
    );
    throw new AppError(error.message, 500);
  }
}

exports.processAllLocalPartnersForPaymentPullouts = catchAsync(
  async (req, res, next) => {
    // Step 1: Get all active (non-deleted) sales reps
    const patners = await salesRep.findAll({ where: { deleted: 0 } });

    if (!patners || patners.length === 0) {
      console.log("❗ No local partners found.");
      return;
    }
    // Step 2: Loop through each partner and process their orders
    for (const ele of patners) {
      console.log(
        `🔄 Processing orders for local partner ${ele.id} : ${ele?.srName || ele.id}`,
      );
      if (ele?.defaultBankAccount) {
        getOrdersForLocalPartnerAndPullRequestLamda({ localPatner: ele });
      } else {
        console.log(
          "🚀 ~  Payments can’t be pulled because the partner has no default bank account attached.",
          ele?.srName,
        );
      }
    }
    res.status(200).json({
      status: "success",
      message: "Payments pullout request success",
      data: { forNumberOfPatner: patners?.length },
    });
  },
);

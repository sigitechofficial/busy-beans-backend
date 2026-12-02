/**
 * Partner pullouts and later customer payments.
 *
 * When a customer order stays unpaid, the 60-day pullout (or a manual pullout) takes the admin share
 * from the local partner's bank account and stores the pullout PaymentIntent in orders.pulloutIntentId.
 * If the customer then pays online, the admin share has already been collected: the payment must not
 * take it again. Only the Stripe fee is kept as the application fee and the rest goes to the partner
 * (the same rule as direct-partner payments).
 *
 * Applies to customer orders only (the orders table). Partner orders pay the admin directly.
 */
const { QueryTypes } = require("sequelize");
const { order, sequelize } = require("../models");

/** Ids (from `ids`) of customer orders whose admin share was already pulled from the partner. */
async function pulledOutOrderIds(ids) {
  const list = [...new Set((ids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (!list.length) return new Set();
  const rows = await order.findAll({
    where: { id: list },
    attributes: ["id", "pulloutIntentId"],
    raw: true,
  });
  return new Set(rows.filter((r) => r.pulloutIntentId).map((r) => Number(r.id)));
}

async function isPulledOut(orderId) {
  return (await pulledOutOrderIds([orderId])).size > 0;
}

/**
 * After a pullout: expire checkout links that were created with the old split (single-invoice sessions
 * in orders.invoiceId and open multi-invoice batches holding these orders). The next pay attempt then
 * creates a new session with the correct split. Never throws; returns what it expired.
 */
async function expireOpenCheckoutsForOrders(orderIds, stripeApi) {
  const expired = { sessions: 0, batches: 0 };
  const ids = (orderIds || []).map(Number).filter(Boolean);
  if (!ids.length || !stripeApi) return expired;
  try {
    const rows = await order.findAll({
      where: { id: ids },
      attributes: ["id", "invoiceId", "paymentStatus"],
      raw: true,
    });
    for (const row of rows) {
      if (!row.invoiceId || !String(row.invoiceId).startsWith("cs_") || row.paymentStatus === "done") continue;
      try {
        const status = await stripeApi.checkCheckoutSessionStatus(row.invoiceId);
        if (status === "open") {
          await stripeApi.blockCheckoutSession(row.invoiceId);
          expired.sessions += 1;
        }
      } catch (err) {
        console.warn(`[pullout] could not expire checkout ${row.invoiceId} (order ${row.id}):`, err.message);
      }
    }

    const batches = await sequelize.query(
      `SELECT DISTINCT b.id, b.stripeSessionId
         FROM checkout_batches b
         JOIN checkout_batch_orders bo ON bo.checkoutBatchId = b.id
        WHERE b.status = 'open' AND bo.orderId IN (:ids)`,
      { replacements: { ids }, type: QueryTypes.SELECT },
    );
    for (const b of batches) {
      try {
        if (b.stripeSessionId) {
          const status = await stripeApi.checkCheckoutSessionStatus(b.stripeSessionId);
          if (status === "open") await stripeApi.blockCheckoutSession(b.stripeSessionId);
        }
        await sequelize.query("UPDATE checkout_batches SET status = 'expired' WHERE id = :id AND status = 'open'", {
          replacements: { id: b.id },
        });
        expired.batches += 1;
      } catch (err) {
        console.warn(`[pullout] could not expire checkout batch ${b.id}:`, err.message);
      }
    }
  } catch (err) {
    console.warn("[pullout] expiring checkout links failed:", err.message);
  }
  return expired;
}

module.exports = { pulledOutOrderIds, isPulledOut, expireOpenCheckoutsForOrders };

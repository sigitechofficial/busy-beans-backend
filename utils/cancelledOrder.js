const AppError = require("./appError");

/** orders.statusId / partnerOrders.statusId of a cancelled order (statuses table). */
const CANCELLED_STATUS_ID = 6;

const isCancelledOrder = (row) => Number(row?.statusId) === CANCELLED_STATUS_ID;

/** Shown to the customer as it is, so it says what happened and what to do. */
const cancelledOrderError = (rows) => {
  const ids = [].concat(rows).map((row) => `#${row.id}`);
  const subject = ids.length > 1 ? `Orders ${ids.join(", ")} were` : `Order ${ids[0]} was`;
  return new AppError(
    `${subject} cancelled, so there is nothing to pay. Please contact us if you think this is a mistake.`,
    409,
  );
};

module.exports = { isCancelledOrder, cancelledOrderError };

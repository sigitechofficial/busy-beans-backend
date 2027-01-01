/**
 * Which devices get the browser notification of a new order and of an order given to a supplier.
 * Local database only. Nothing leaves the machine: the email gate and the Firebase sender are
 * replaced before the events load. Creates temporary rows and removes them at the end.
 *
 *   node scripts/orderNotificationTest.js
 */
require("dotenv").config();
const sent = [];
const replace = (file, exports) => {
  const id = require.resolve(file);
  require.cache[id] = { id, filename: id, loaded: true, exports };
};
replace("../utils/throwNotification", async (to, notification) => {
  sent.push({ title: notification.title, to: [...to] });
});
replace("../utils/emailSendGate", {
  ...require("../utils/emailSendGate"),
  sendIfAllowed: async () => true,
});

const { user, order, partnerOrder, salesRep, supplier, deviceToken, sequelize } = require("../models");
const { orderEvents } = require("../controllers/events/orderEvents");
const { supplierNewOrderEvent } = require("../controllers/events/orderToSupplierEvents");

const RUN = `ntf${Date.now().toString(36)}`;
const log = console.log;
const failures = [];
const rows = [];
const add = async (model, values) => {
  const row = await model.create(values);
  rows.push(row);
  return row;
};

async function main() {
  if (!["127.0.0.1", "localhost"].includes(sequelize.config.host)) throw new Error("local database only");
  const [partner, otherPartner] = await salesRep.findAll({ attributes: ["id"], limit: 2, order: [["id", "ASC"]] });
  const [sup, otherSup] = await supplier.findAll({ attributes: ["id"], limit: 2, order: [["id", "ASC"]] });
  const customer = await add(user, { name: RUN, companyName: RUN, email: `${RUN}@example.test` });

  const device = (name, owner) => add(deviceToken, { tokenId: `${RUN}-${name}`, ...owner });
  await device("admin", { accountId: 1 });
  await device("supplier", { supplierId: sup.id });
  await device("otherSupplier", { supplierId: otherSup.id });
  await device("partner", { salesRepId: partner.id });
  await device("otherPartner", { salesRepId: otherPartner.id });
  await device("customer", { userId: customer.id });
  await device("nobody", {});

  const full = await add(order, { userId: customer.id, salesRepId: partner.id, supplierId: sup.id, statusId: 1, totalBill: 1 });
  const bare = await add(order, { userId: customer.id, statusId: 1, totalBill: 1 });
  const own = await add(partnerOrder, { salesRepId: partner.id, supplierId: sup.id, statusId: 1, totalBill: 1 });

  const expect = async (label, event, args, wanted) => {
    sent.length = 0;
    await event(args);
    const got = sent.map(({ to }) => to.filter((t) => String(t).startsWith(RUN)).map((t) => t.slice(RUN.length + 1)).sort().join("+"));
    const strangers = sent.slice(1).flatMap(({ to }) => to).filter((t) => t == null).length;
    const ok = JSON.stringify(got) === JSON.stringify(wanted) && !strangers;
    log(`RESULT ${ok ? "ok  " : "FAIL"} ${label}: got ${JSON.stringify(got)}${ok ? "" : ` wanted ${JSON.stringify(wanted)}`}`);
    if (!ok) failures.push(label);
  };
  // Each event sends to the admin first, then to the partner or the supplier.
  await expect("new order with a partner", orderEvents, { orderId: full.id }, ["admin", "partner"]);
  await expect("new order without a partner", orderEvents, { orderId: bare.id }, ["admin", ""]);
  await expect("partner's own order", orderEvents, { orderId: own.id, orderType: "local-partner" }, ["admin", "partner"]);
  await expect("order given to a supplier", supplierNewOrderEvent, { orderId: full.id }, ["admin", "supplier"]);
  await expect("partner's order given to a supplier", supplierNewOrderEvent, { orderId: own.id, orderType: "local-partner" }, ["admin", "supplier"]);
  await expect("supplier event, order without a supplier", supplierNewOrderEvent, { orderId: bare.id }, ["admin", ""]);
}

main()
  .catch((error) => {
    failures.push(error.message);
    log("RESULT error", error.message);
  })
  .finally(async () => {
    for (const row of rows.reverse()) {
      await row.destroy({ force: true }).catch((e) => failures.push(`cleanup: ${e.message}`));
    }
    log(`RESULT ${failures.length ? `${failures.length} failed` : "all passed"}`);
    process.exit(failures.length ? 1 : 0);
  });

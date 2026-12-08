/**
 * Machine tracking: physical coffee machines placed at customers (models/customerMachine.js).
 *
 *   GET    /api/v1/admin/coffee-machine-units              list (+ usage, badges, summary counts)
 *   GET    /api/v1/admin/coffee-machine-units/suggestions  past orders with machine lines not yet tracked
 *   GET    /api/v1/admin/coffee-machine-units/:id
 *   POST   /api/v1/admin/coffee-machine-units
 *   PATCH  /api/v1/admin/coffee-machine-units/:id
 *   DELETE /api/v1/admin/coffee-machine-units/:id          soft delete
 *   POST   /api/v1/admin/lambda-function/send-machine-reminders   service due / warranty ending email
 *
 * Staff only; sub-admins and employees need the "Machine Subscriptions" permission
 * (middlewares/subAdminAcl.js maps /coffee-machine… to the "subscription" feature).
 */
const { Op, QueryTypes } = require("sequelize");
const { customerMachine, coffeeMachine, user, order, sequelize } = require("../../models");
const catchAsync = require("../../utils/catchAsync");
const AppError = require("../../utils/appError");
const { actorOf, logOrderActivity } = require("../../utils/orderActivity");
const { leadAlertRecipients } = require("../../utils/emailRecipients");
const { sendIfAllowed, hqPerson } = require("../../utils/emailSendGate");

const SERVICE_DUE_DAYS = 7; // "Service due" when the next service is within a week (or overdue)
const WARRANTY_SOON_DAYS = 30; // "Warranty ending" within 30 days
const LOW_USAGE_DAYS = 30; // "Low usage" when no coffee order for 30 days
const USAGE_WINDOW_DAYS = 90;
const DEFAULT_WARRANTY_MONTHS = 12;
const MACHINE_LINE = "machine|sensa|brewer|espresso machine";
let lastJobSendDate = null;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const today = () => new Date().toISOString().slice(0, 10);
const addDays = (iso, days) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
const addMonths = (iso, months) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.toISOString().slice(0, 10);
};
const daysBetween = (a, b) => Math.round((new Date(`${b}T00:00:00Z`) - new Date(`${a}T00:00:00Z`)) / 86400000);
const isoDate = (v) => {
  if (!v) return null;
  if (typeof v === "string" && DATE_RE.test(v)) return v;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
};

const TEXT_FIELDS = { serialNumber: 120, installAddress: 500, modelName: 255 };
const DATE_FIELDS = ["installDate", "warrantyEndDate", "lastServiceDate", "nextServiceDate", "returnedDate"];

/** Validated, whitelisted fields from the request body (only the keys that were sent). */
function pickFields(body = {}) {
  const out = {};
  for (const [key, max] of Object.entries(TEXT_FIELDS)) {
    if (body[key] === undefined) continue;
    const value = String(body[key] ?? "").trim();
    if (value.length > max) throw new AppError(`${key} is too long (max ${max} characters).`, 400);
    out[key] = value || null;
  }
  for (const key of DATE_FIELDS) {
    if (body[key] === undefined) continue;
    const value = body[key] === null || body[key] === "" ? null : String(body[key]).slice(0, 10);
    if (value && !(DATE_RE.test(value) && isoDate(new Date(`${value}T00:00:00Z`)) === value)) {
      throw new AppError(`${key} must be a valid date (YYYY-MM-DD).`, 400);
    }
    out[key] = value;
  }
  if (body.notes !== undefined) {
    const notes = String(body.notes ?? "").trim();
    if (notes.length > 5000) throw new AppError("Notes are too long (max 5000 characters).", 400);
    out.notes = notes || null;
  }
  if (body.salePrice !== undefined) {
    if (body.salePrice === null || body.salePrice === "") out.salePrice = null;
    else {
      const n = Number(body.salePrice);
      if (!Number.isFinite(n) || n < 0 || n > 10000000) throw new AppError("Sale price must be 0 or more.", 400);
      out.salePrice = Math.round(n * 100) / 100;
    }
  }
  if (body.status !== undefined) {
    if (!["installed", "returned"].includes(body.status)) throw new AppError("Status must be installed or returned.", 400);
    out.status = body.status;
  }
  return out;
}

async function catalogModel(coffeeMachineId) {
  if (coffeeMachineId === undefined || coffeeMachineId === null || coffeeMachineId === "") return null;
  const id = Number.parseInt(coffeeMachineId, 10);
  if (!Number.isFinite(id) || id < 1) throw new AppError("Pick a machine model.", 400);
  const model = await coffeeMachine.findByPk(id, { attributes: ["id", "name"], raw: true });
  if (!model) throw new AppError("That machine model was not found.", 400);
  return model;
}

/** The order's delivery address as one line, for the default install address. */
async function orderAddressLine(orderId) {
  const [row] = await sequelize.query(
    `SELECT a.addressLineOne, a.addressLineTwo, a.town, a.state, a.zipCode
       FROM orders o JOIN addresses a ON a.id = o.addressId WHERE o.id = :orderId LIMIT 1`,
    { replacements: { orderId }, type: QueryTypes.SELECT },
  );
  if (!row) return null;
  return [row.addressLineOne, row.addressLineTwo, row.town, row.state, row.zipCode]
    .map((s) => String(s || "").trim())
    .filter(Boolean)
    .join(", ")
    .slice(0, 500) || null;
}

/** Orders in the last 90 days and the last order date, per customer (coffee usage). */
async function usageByUser(userIds) {
  const ids = [...new Set(userIds.filter(Boolean).map(Number))];
  if (!ids.length) return new Map();
  const rows = await sequelize.query(
    `SELECT userId,
            SUM(createdAt >= DATE_SUB(NOW(), INTERVAL ${USAGE_WINDOW_DAYS} DAY)) AS recentOrders,
            SUM(CASE WHEN createdAt >= DATE_SUB(NOW(), INTERVAL ${USAGE_WINDOW_DAYS} DAY) THEN totalBill ELSE 0 END) AS recentSpend,
            MAX(createdAt) AS lastOrderAt
       FROM orders
      WHERE deleted = 0 AND userId IN (:ids)
      GROUP BY userId`,
    { replacements: { ids }, type: QueryTypes.SELECT },
  );
  return new Map(
    rows.map((r) => [
      Number(r.userId),
      {
        recentOrders: Number(r.recentOrders || 0),
        recentSpend: Number(Number(r.recentSpend || 0).toFixed(2)),
        lastOrderDate: isoDate(r.lastOrderAt),
      },
    ]),
  );
}

// Order lines that are the machine itself (not service, parts, upgrades or fees).
const MACHINE_SALE_LINE = /machine|sensa|espresso/i;
const NOT_MACHINE_SALE = /service|accessor|upgrade|usage fee|\bpart|brewer|repair kit|filter/i;
const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;

/**
 * Money from each machine (no costs in the system, so revenue only):
 *   machineSale   the machine's price on its order (or the sale price entered on the record)
 *   coffeeSales   the customer's later orders (since the machine order / install, until returned),
 *                 not counting orders that sold another machine
 */
async function revenueFor(machines) {
  const userIds = [...new Set(machines.map((m) => Number(m.userId)))];
  const orderIds = [...new Set(machines.map((m) => m.orderId).filter(Boolean).map(Number))];
  if (!userIds.length) return new Map();
  const [orders, lines] = await Promise.all([
    sequelize.query(
      `SELECT id, userId, createdAt, totalBill, paymentStatus FROM orders WHERE deleted = 0 AND userId IN (:userIds)`,
      { replacements: { userIds }, type: QueryTypes.SELECT },
    ),
    sequelize.query(
      `SELECT i.orderId, i.productName, i.price FROM items i JOIN orders o ON o.id = i.orderId
        WHERE o.deleted = 0 AND o.userId IN (:userIds) AND (i.deleted = 0 OR i.deleted IS NULL)
          AND i.productName REGEXP :pattern`,
      { replacements: { userIds, pattern: MACHINE_LINE }, type: QueryTypes.SELECT },
    ),
  ]);
  const machineSaleByOrder = new Map();
  const ordersWithMachine = new Set();
  for (const l of lines) {
    const name = String(l.productName || "");
    if (!MACHINE_SALE_LINE.test(name) || NOT_MACHINE_SALE.test(name)) continue;
    ordersWithMachine.add(Number(l.orderId));
    machineSaleByOrder.set(Number(l.orderId), round2((machineSaleByOrder.get(Number(l.orderId)) || 0) + Number(l.price || 0)));
  }
  const orderById = new Map(orders.map((o) => [Number(o.id), o]));
  const now = today();
  const out = new Map();
  for (const m of machines) {
    const machineOrder = m.orderId ? orderById.get(Number(m.orderId)) : null;
    const from = isoDate(machineOrder?.createdAt) || m.installDate || isoDate(m.createdAt);
    const until = m.status === "returned" && m.returnedDate ? m.returnedDate : now;
    const autoSale = m.orderId ? machineSaleByOrder.get(Number(m.orderId)) || 0 : 0;
    const machineSale = m.salePrice !== null && m.salePrice !== undefined ? round2(m.salePrice) : autoSale;
    let coffeeSales = 0;
    let coffeePaid = 0;
    let coffeeOrders = 0;
    for (const o of orders) {
      if (Number(o.userId) !== Number(m.userId) || Number(o.id) === Number(m.orderId)) continue;
      if (ordersWithMachine.has(Number(o.id))) continue;
      const at = isoDate(o.createdAt);
      if (!at || at < from || at > until) continue;
      if (machineOrder && new Date(o.createdAt) <= new Date(machineOrder.createdAt)) continue;
      coffeeOrders += 1;
      coffeeSales += Number(o.totalBill || 0);
      if (o.paymentStatus === "done") coffeePaid += Number(o.totalBill || 0);
    }
    const months = Math.max(1, (from ? daysBetween(from, until) : 0) / 30.44);
    out.set(m.id, {
      machineSale,
      machineSaleSource: m.salePrice !== null && m.salePrice !== undefined ? "entered" : autoSale ? "order" : "none",
      machinePaid: machineOrder?.paymentStatus === "done",
      coffeeOrders,
      coffeeSales: round2(coffeeSales),
      coffeePaid: round2(coffeePaid),
      totalRevenue: round2(machineSale + coffeeSales),
      months: Math.round(months * 10) / 10,
      coffeePerMonth: round2(coffeeSales / months),
      since: from,
    });
  }
  return out;
}

function badgesFor(m, usage, now = today()) {
  const installed = m.status === "installed";
  const serviceDue = installed && !!m.nextServiceDate && m.nextServiceDate <= addDays(now, SERVICE_DUE_DAYS);
  const warrantyEnding =
    installed && !!m.warrantyEndDate && m.warrantyEndDate >= now && m.warrantyEndDate <= addDays(now, WARRANTY_SOON_DAYS);
  const settled = !m.installDate || daysBetween(m.installDate, now) >= LOW_USAGE_DAYS;
  const lastOrder = usage?.lastOrderDate;
  const lowUsage = installed && settled && (!lastOrder || daysBetween(lastOrder, now) >= LOW_USAGE_DAYS);
  return {
    serviceDue,
    serviceOverdue: serviceDue && m.nextServiceDate < now,
    warrantyEnding,
    warrantyExpired: !!m.warrantyEndDate && m.warrantyEndDate < now,
    lowUsage,
  };
}

/** Machines with customer, order, usage and badges. */
async function loadMachines(where) {
  const machines = await customerMachine.findAll({ where: { deleted: false, ...where }, order: [["id", "DESC"]], raw: true });
  if (!machines.length) return [];
  const userIds = [...new Set(machines.map((m) => m.userId))];
  const orderIds = [...new Set(machines.map((m) => m.orderId).filter(Boolean))];
  const [users, orders, usage, revenue] = await Promise.all([
    user.findAll({ where: { id: { [Op.in]: userIds } }, attributes: ["id", "name", "email", "companyName", "phoneNumber"], raw: true }),
    orderIds.length
      ? order.findAll({
          where: { id: { [Op.in]: orderIds } },
          attributes: ["id", "invoiceNumber", "createdAt", "totalBill", "paymentStatus"],
          raw: true,
        })
      : [],
    usageByUser(userIds),
    revenueFor(machines),
  ]);
  const userMap = new Map(users.map((u) => [u.id, u]));
  const orderMap = new Map(orders.map((o) => [o.id, o]));
  const now = today();
  return machines.map((m) => {
    const u = usage.get(Number(m.userId)) || { recentOrders: 0, recentSpend: 0, lastOrderDate: null };
    return {
      ...m,
      customer: userMap.get(m.userId) || null,
      order: m.orderId ? orderMap.get(m.orderId) || null : null,
      usage: { ...u, windowDays: USAGE_WINDOW_DAYS },
      revenue: revenue.get(m.id) || null,
      badges: badgesFor(m, u, now),
    };
  });
}

exports.listMachines = catchAsync(async (req, res) => {
  const where = {};
  const { status = "installed", userId, orderId, due, search } = req.query;
  if (status === "installed" || status === "returned") where.status = status;
  if (userId) where.userId = Number(userId) || 0;
  if (orderId) where.orderId = Number(orderId) || 0;

  let machines = await loadMachines(where);
  if (search) {
    const q = String(search).trim().toLowerCase();
    machines = machines.filter((m) =>
      [m.modelName, m.serialNumber, m.installAddress, m.customer?.name, m.customer?.email, m.customer?.companyName, m.orderId]
        .map((v) => String(v ?? "").toLowerCase())
        .some((v) => v.includes(q)),
    );
  }
  const summary = {
    total: machines.length,
    serviceDue: machines.filter((m) => m.badges.serviceDue).length,
    warrantyEnding: machines.filter((m) => m.badges.warrantyEnding).length,
    lowUsage: machines.filter((m) => m.badges.lowUsage).length,
  };
  if (due === "service") machines = machines.filter((m) => m.badges.serviceDue);
  if (due === "warranty") machines = machines.filter((m) => m.badges.warrantyEnding);
  if (due === "lowUsage") machines = machines.filter((m) => m.badges.lowUsage);

  res.status(200).json({ status: "success", data: { machines, summary } });
});

exports.getMachine = catchAsync(async (req, res, next) => {
  const [machine] = await loadMachines({ id: Number(req.params.id) || 0 });
  if (!machine) return next(new AppError("Machine not found.", 404));
  res.status(200).json({ status: "success", data: { machine } });
});

exports.createMachine = catchAsync(async (req, res, next) => {
  const body = req.body || {};
  const fields = pickFields(body);
  const userId = Number.parseInt(body.userId, 10);
  let orderId = body.orderId ? Number.parseInt(body.orderId, 10) : null;

  if (orderId) {
    const o = await order.findOne({ where: { id: orderId, deleted: false }, attributes: ["id", "userId"], raw: true });
    if (!o) return next(new AppError("That order was not found.", 400));
    if (Number.isFinite(userId) && userId > 0 && Number(o.userId) !== userId) {
      return next(new AppError("The order belongs to a different customer.", 400));
    }
    fields.userId = Number(o.userId);
  } else {
    orderId = null;
    if (!Number.isFinite(userId) || userId < 1) return next(new AppError("Pick the customer.", 400));
    fields.userId = userId;
  }
  const customer = await user.findOne({ where: { id: fields.userId, deleted: false }, attributes: ["id"], raw: true });
  if (!customer) return next(new AppError("That customer was not found.", 400));

  const model = await catalogModel(body.coffeeMachineId);
  if (!model && !fields.modelName) return next(new AppError("Pick a machine model.", 400));
  fields.coffeeMachineId = model ? model.id : null;
  if (model && !fields.modelName) fields.modelName = model.name;

  if (fields.installDate && !fields.warrantyEndDate && body.warrantyEndDate === undefined) {
    fields.warrantyEndDate = addMonths(fields.installDate, DEFAULT_WARRANTY_MONTHS);
  }
  if (!fields.installAddress && orderId) fields.installAddress = await orderAddressLine(orderId);
  if (fields.status === "returned" && !fields.returnedDate) fields.returnedDate = today();

  const actor = actorOf(req);
  const created = await customerMachine.create({ ...fields, orderId, updatedByName: actor.actorName });
  if (orderId) {
    await logOrderActivity({
      req,
      orderId,
      action: "machine_added",
      summary: `Machine tracked: ${created.modelName}${created.serialNumber ? ` (serial ${created.serialNumber})` : ""}`,
    });
  }
  const [machine] = await loadMachines({ id: created.id });
  res.status(201).json({ status: "success", message: "Machine saved.", data: { machine } });
});

exports.updateMachine = catchAsync(async (req, res, next) => {
  const existing = await customerMachine.findOne({ where: { id: Number(req.params.id) || 0, deleted: false } });
  if (!existing) return next(new AppError("Machine not found.", 404));
  const body = req.body || {};
  const fields = pickFields(body);
  if (body.coffeeMachineId !== undefined) {
    const model = await catalogModel(body.coffeeMachineId);
    fields.coffeeMachineId = model ? model.id : null;
    if (model && body.modelName === undefined) fields.modelName = model.name;
  }
  if (fields.modelName === null) return next(new AppError("Pick a machine model.", 400));
  // Returned without a date: keep the earlier return date, else today.
  const finalStatus = fields.status || existing.status;
  const keepsOldDate = fields.returnedDate === undefined && existing.returnedDate;
  if (finalStatus === "returned" && !fields.returnedDate && !keepsOldDate) {
    fields.returnedDate = existing.returnedDate || today();
  }
  if (fields.status === "installed" && fields.returnedDate === undefined) fields.returnedDate = null;

  await existing.update({ ...fields, updatedByName: actorOf(req).actorName });
  if (existing.orderId && (fields.status || fields.lastServiceDate)) {
    const what =
      fields.status === "returned"
        ? "returned"
        : fields.lastServiceDate
          ? `serviced on ${fields.lastServiceDate}`
          : `marked ${fields.status}`;
    await logOrderActivity({
      req,
      orderId: existing.orderId,
      action: "machine_updated",
      summary: `Machine ${existing.modelName}${existing.serialNumber ? ` (serial ${existing.serialNumber})` : ""} ${what}`,
    });
  }
  const [machine] = await loadMachines({ id: existing.id });
  res.status(200).json({ status: "success", message: "Machine updated.", data: { machine } });
});

exports.deleteMachine = catchAsync(async (req, res, next) => {
  const existing = await customerMachine.findOne({ where: { id: Number(req.params.id) || 0, deleted: false } });
  if (!existing) return next(new AppError("Machine not found.", 404));
  await existing.update({ deleted: true, updatedByName: actorOf(req).actorName });
  res.status(200).json({ status: "success", message: "Machine removed.", data: {} });
});

/**
 * Revenue by machine model (installed and returned machines): how many sold, machine sales, the
 * customers' coffee sales after the machine, and average coffee per machine per month.
 */
exports.machineModelReport = catchAsync(async (req, res) => {
  const machines = await loadMachines({});
  const byModel = new Map();
  for (const m of machines) {
    const key = m.coffeeMachineId ? `id:${m.coffeeMachineId}` : `name:${String(m.modelName).toLowerCase()}`;
    const row = byModel.get(key) || {
      model: m.modelName,
      coffeeMachineId: m.coffeeMachineId || null,
      machines: 0,
      installed: 0,
      returned: 0,
      machineSales: 0,
      coffeeSales: 0,
      totalRevenue: 0,
      coffeePerMonthSum: 0,
    };
    const r = m.revenue || {};
    row.machines += 1;
    row[m.status === "returned" ? "returned" : "installed"] += 1;
    row.machineSales += Number(r.machineSale || 0);
    row.coffeeSales += Number(r.coffeeSales || 0);
    row.totalRevenue += Number(r.totalRevenue || 0);
    row.coffeePerMonthSum += Number(r.coffeePerMonth || 0);
    byModel.set(key, row);
  }
  const models = [...byModel.values()]
    .map(({ coffeePerMonthSum, ...row }) => ({
      ...row,
      machineSales: round2(row.machineSales),
      coffeeSales: round2(row.coffeeSales),
      totalRevenue: round2(row.totalRevenue),
      avgMachineSale: round2(row.machineSales / row.machines),
      avgCoffeePerMonth: round2(coffeePerMonthSum / row.machines),
    }))
    .sort((a, b) => b.totalRevenue - a.totalRevenue);
  const totals = models.reduce(
    (t, r) => ({
      machines: t.machines + r.machines,
      machineSales: round2(t.machineSales + r.machineSales),
      coffeeSales: round2(t.coffeeSales + r.coffeeSales),
      totalRevenue: round2(t.totalRevenue + r.totalRevenue),
    }),
    { machines: 0, machineSales: 0, coffeeSales: 0, totalRevenue: 0 },
  );
  res.status(200).json({ status: "success", data: { models, totals } });
});

/** Past orders with a machine-looking line (typed by hand), to start tracking machines sold before. */
exports.machineOrderSuggestions = catchAsync(async (req, res) => {
  const rows = await sequelize.query(
    `SELECT o.id AS orderId, o.userId, o.createdAt, o.totalBill, o.paymentStatus,
            u.name AS customerName, u.email AS customerEmail, u.companyName,
            GROUP_CONCAT(DISTINCT i.productName ORDER BY i.id SEPARATOR ' | ') AS lineNames,
            (SELECT COUNT(*) FROM customerMachines cm WHERE cm.orderId = o.id AND cm.deleted = 0) AS tracked
       FROM items i
       JOIN orders o ON o.id = i.orderId AND o.deleted = 0
       LEFT JOIN users u ON u.id = o.userId
      WHERE (i.deleted = 0 OR i.deleted IS NULL) AND i.productName REGEXP :pattern
      GROUP BY o.id
      ORDER BY o.id DESC
      LIMIT 200`,
    { replacements: { pattern: MACHINE_LINE }, type: QueryTypes.SELECT },
  );
  const suggestions = rows.map((r) => ({
    orderId: r.orderId,
    userId: r.userId,
    orderDate: isoDate(r.createdAt),
    totalBill: Number(r.totalBill || 0),
    paymentStatus: r.paymentStatus,
    customer: { name: r.customerName, email: r.customerEmail, companyName: r.companyName },
    lines: r.lineNames,
    tracked: Number(r.tracked || 0),
  }));
  res.status(200).json({ status: "success", data: { suggestions } });
});

const escapeHtml = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function reminderTable(title, rows, dateLabel, dateOf) {
  if (!rows.length) return "";
  const body = rows
    .map(
      (m) => `<tr>
        <td style="padding:6px;border:1px solid #ddd">${escapeHtml(m.customer?.companyName || m.customer?.name || m.customer?.email || `Customer #${m.userId}`)}</td>
        <td style="padding:6px;border:1px solid #ddd">${escapeHtml(m.modelName)}</td>
        <td style="padding:6px;border:1px solid #ddd">${escapeHtml(m.serialNumber || "-")}</td>
        <td style="padding:6px;border:1px solid #ddd">${m.orderId ? `#${m.orderId}` : "-"}</td>
        <td style="padding:6px;border:1px solid #ddd">${escapeHtml(dateOf(m) || "-")}</td>
      </tr>`,
    )
    .join("");
  return `<h3 style="margin:18px 0 6px">${escapeHtml(title)} (${rows.length})</h3>
    <table style="border-collapse:collapse;font-size:13px">
      <tr style="background:#f5f0eb"><th style="padding:6px;border:1px solid #ddd;text-align:left">Customer</th>
      <th style="padding:6px;border:1px solid #ddd;text-align:left">Machine</th><th style="padding:6px;border:1px solid #ddd;text-align:left">Serial</th>
      <th style="padding:6px;border:1px solid #ddd;text-align:left">Order</th><th style="padding:6px;border:1px solid #ddd;text-align:left">${escapeHtml(dateLabel)}</th></tr>
      ${body}
    </table>`;
}

/**
 * Daily (scheduler / Lambda, x-job-key) or by staff: emails the admin team the machines whose service
 * is due or whose warranty ends soon. Nothing is sent when the lists are empty. `?dryRun=true` only
 * returns the lists. Recipients: Email Configuration → Recipients (lead alert list), on/off: HQ
 * "Machine service reminder".
 */
exports.sendMachineReminders = catchAsync(async (req, res, next) => {
  // jobKeyOrStaff also lets partner / supplier tokens through: this one is HQ staff (or the job key) only.
  if (req.user && !["admin", "subAdmin", "adminEmployee"].includes(req.user.entity)) {
    return next(new AppError("You do not have permission to perform this action", 403));
  }
  const machines = await loadMachines({ status: "installed" });
  const serviceDue = machines.filter((m) => m.badges.serviceDue);
  const warrantyEnding = machines.filter((m) => m.badges.warrantyEnding);
  const dryRun = String(req.query.dryRun || "") === "true";
  const isStaff = Boolean(req.user);
  let sent = false;
  let recipients = [];
  // The daily job (job key, or no key configured yet) sends at most once a day; staff can resend.
  const alreadySentToday = !isStaff && lastJobSendDate === today();

  if (!dryRun && !alreadySentToday && (serviceDue.length || warrantyEnding.length)) {
    recipients = await leadAlertRecipients();
    if (recipients.length) {
      const { sendMailPromise } = require("../../helper/transpoter");
      const html = `<div style="font-family:Arial,sans-serif;color:#333">
        <p>Coffee machines that need attention:</p>
        ${reminderTable("Service due", serviceDue, "Next service", (m) => m.nextServiceDate)}
        ${reminderTable("Warranty ending soon", warrantyEnding, "Warranty ends", (m) => m.warrantyEndDate)}
        <p style="margin-top:18px;font-size:12px;color:#777">Admin panel → Machine Subscriptions → Machines.</p>
      </div>`;
      try {
        sent = await sendIfAllowed({
        ...hqPerson(),
        emailType: "machine_service_reminder",
        recipients,
          send: () =>
            sendMailPromise({
              from: process.env.EMAIL_USERNAME,
              to: recipients,
              subject: `Coffee machines: ${serviceDue.length} service due, ${warrantyEnding.length} warranty ending`,
              html,
            }),
        });
      } catch (error) {
        console.error("[machine-reminders] email not sent:", error.message);
        sent = false;
      }
      if (sent && !isStaff) lastJobSendDate = today();
    }
  }

  const brief = (m) => ({
    id: m.id,
    modelName: m.modelName,
    serialNumber: m.serialNumber,
    orderId: m.orderId,
    nextServiceDate: m.nextServiceDate,
    warrantyEndDate: m.warrantyEndDate,
  });
  // Machine details only for staff; job callers get counts.
  res.status(200).json({
    status: "success",
    data: {
      sent,
      dryRun,
      alreadySentToday,
      recipients: recipients.length,
      serviceDue: isStaff ? serviceDue.map(brief) : serviceDue.length,
      warrantyEnding: isStaff ? warrantyEnding.map(brief) : warrantyEnding.length,
    },
  });
});

exports.__internals = { badgesFor, pickFields, addMonths };

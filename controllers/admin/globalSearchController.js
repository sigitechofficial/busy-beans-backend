/**
 * Admin panel global search: one query, results grouped by type (customers, orders, partner orders,
 * local partners, suppliers, leads, products), top few per group.
 *
 * Who sees what:
 * - admin: everything.
 * - subAdmin: only the groups their permission keys allow (`<domain>_view`). The sub-admin ACL lets
 *   this path through (see middlewares/subAdminAcl.js) because the check is done per group here.
 * - adminEmployee: customers / orders assigned to them.
 * - localPartner, partnerEmployee: their own partner's customers, orders and partner orders.
 * - supplier: customer orders assigned to them.
 * Anyone else (customers) gets nothing.
 */
const { QueryTypes } = require("sequelize");
const { sequelize } = require("../../models");
const catchAsync = require("../../utils/catchAsync");
const { hasPermissionKey, hasFeatureScope } = require("../../utils/hqOperator");

const PER_GROUP = 5;
const MIN_LENGTH = 2;

const likeOf = (q) => `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;

/** Order number in "INV002387", "#2387" or "2387". */
function orderNumberIn(q) {
  const m = String(q).match(/^(?:#|inv)?\s*0*(\d{1,10})$/i);
  return m ? Number(m[1]) : null;
}

/** Record id in "#265" or "265" (not "INV00265", which is an invoice). */
function idIn(q) {
  const m = String(q).match(/^#?\s*(\d{1,10})$/);
  return m ? Number(m[1]) : null;
}

/** Which groups the signed-in account may search, and how each is scoped. */
function accessFor(user) {
  const entity = user?.entity;
  const none = {};
  if (entity === "admin") {
    return { customers: {}, orders: {}, partnerOrders: {}, partners: {}, suppliers: {}, leads: {}, products: {} };
  }
  if (entity === "subAdmin") {
    const req = { user };
    const can = (domain) => hasPermissionKey(req, `${domain}_view`);
    const access = {};
    if (can("customer")) access.customers = {};
    const customerOrders =
      can("customer-orders") || (can("orders") && hasFeatureScope(req, "orders", "customer"));
    const partnerOrders =
      can("partner-orders") || (can("orders") && hasFeatureScope(req, "orders", "partner"));
    if (customerOrders) access.orders = {};
    if (partnerOrders) access.partnerOrders = {};
    if (can("local-partner")) access.partners = {};
    if (can("supplier")) access.suppliers = {};
    if (can("leads-dashboard")) access.leads = {};
    if (can("product")) access.products = {};
    return access;
  }
  if (entity === "adminEmployee" && user.employeeId) {
    const scope = { employeeId: Number(user.employeeId) };
    return { customers: scope, orders: scope };
  }
  if ((entity === "localPartner" || entity === "partnerEmployee") && user.localPartnerId) {
    const scope = { salesRepId: Number(user.localPartnerId) };
    return { customers: scope, orders: scope, partnerOrders: scope };
  }
  if (entity === "supplier" && user.id) {
    // Suppliers' partner-order pages depend on the order's status, so search links customer orders only.
    return { orders: { supplierId: Number(user.id) } };
  }
  return none;
}

/** " AND alias.col = :scope_col" for each scope key. */
function scopeSql(alias, scope, replacements) {
  return Object.entries(scope || {})
    .map(([col, value]) => {
      replacements[`scope_${col}`] = value;
      return ` AND ${alias}.${col} = :scope_${col}`;
    })
    .join("");
}

const SEARCHES = {
  customers: (scope, r) => `
    SELECT u.id, u.name, u.companyName, u.email, u.phoneNumber, u.status, s.srName AS partnerName
      FROM users u LEFT JOIN salesReps s ON s.id = u.salesRepId
     WHERE u.deleted = 0${scopeSql("u", scope, r)}
       AND (u.id = :num OR u.companyName LIKE :like OR u.name LIKE :like OR u.email LIKE :like
            OR u.phoneNumber LIKE :like OR u.emailToSendInvoices LIKE :like)
     ORDER BY (u.id = :num) DESC, (u.companyName LIKE :prefix OR u.name LIKE :prefix) DESC, u.id DESC
     LIMIT ${PER_GROUP}`,

  orders: (scope, r) => `
    SELECT o.id, o.invoiceNumber, o.poNumber, o.totalBill, o.paymentStatus, o.createdAt,
           u.companyName, u.name AS customerName
      FROM orders o LEFT JOIN users u ON u.id = o.userId
     WHERE o.deleted = 0${scopeSql("o", scope, r)}
       AND (o.id = :orderNum OR o.invoiceNumber LIKE :like OR o.poNumber LIKE :like
            OR u.companyName LIKE :like OR u.name LIKE :like OR u.email LIKE :like)
     ORDER BY (o.id = :orderNum) DESC, o.id DESC
     LIMIT ${PER_GROUP}`,

  partnerOrders: (scope, r) => `
    SELECT p.id, p.invoiceNumber, p.poNumber, p.totalBill, p.paymentStatus, p.createdAt, s.srName AS partnerName
      FROM partnerOrders p LEFT JOIN salesReps s ON s.id = p.salesRepId
     WHERE p.deleted = 0${scopeSql("p", scope, r)}
       AND (p.id = :orderNum OR p.invoiceNumber LIKE :like OR p.poNumber LIKE :like OR s.srName LIKE :like)
     ORDER BY (p.id = :orderNum) DESC, p.id DESC
     LIMIT ${PER_GROUP}`,

  partners: (scope, r) => `
    SELECT s.id, s.srName AS name, s.email, s.phoneNumber, s.city, s.state, s.status
      FROM salesReps s
     WHERE s.deleted = 0${scopeSql("s", scope, r)}
       AND (s.id = :num OR s.srName LIKE :like OR s.email LIKE :like OR s.phoneNumber LIKE :like OR s.territoryName LIKE :like)
     ORDER BY (s.id = :num) DESC, s.srName
     LIMIT ${PER_GROUP}`,

  suppliers: (scope, r) => `
    SELECT s.id, s.supplierName AS name, s.email, s.phoneNum AS phoneNumber, s.city, s.state, s.status
      FROM supplier s
     WHERE s.deleted = 0${scopeSql("s", scope, r)}
       AND (s.id = :num OR s.supplierName LIKE :like OR s.email LIKE :like OR s.phoneNum LIKE :like)
     ORDER BY (s.id = :num) DESC, s.supplierName
     LIMIT ${PER_GROUP}`,

  leads: (scope, r) => `
    SELECT l.id, l.company, l.contactName, l.contactEmail, l.contactPhone, l.status, l.createdAt
      FROM leads l
     WHERE 1 = 1${scopeSql("l", scope, r)}
       AND (l.id = :num OR l.company LIKE :like OR l.contactName LIKE :like OR l.contactEmail LIKE :like OR l.contactPhone LIKE :like)
     ORDER BY (l.id = :num) DESC, l.id DESC
     LIMIT ${PER_GROUP}`,

  products: (scope, r) => `
    SELECT p.id, p.name, p.sku, p.productCode, p.price, p.status
      FROM products p
     WHERE p.deleted = 0${scopeSql("p", scope, r)}
       AND (p.id = :num OR p.name LIKE :like OR p.sku LIKE :like OR p.productCode LIKE :like)
     ORDER BY (p.name LIKE :prefix) DESC, p.name
     LIMIT ${PER_GROUP}`,
};

/** GET /admin/global-search?q= */
exports.search = catchAsync(async (req, res) => {
  const q = String(req.query?.q || "").trim().slice(0, 100);
  if (q.length < MIN_LENGTH) {
    return res.status(200).json({ status: "success", data: { query: q, groups: {} } });
  }

  const access = accessFor(req.user);
  const tables = await sequelize.query(
    "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name IN ('leads','partnerOrders','products','supplier','salesReps')",
    { type: QueryTypes.SELECT },
  );
  const present = new Set(tables.map((t) => t.name || t.NAME || t.TABLE_NAME));
  const needs = { leads: "leads", partnerOrders: "partnerOrders", products: "products", suppliers: "supplier", partners: "salesReps" };

  const base = { like: likeOf(q), prefix: likeOf(q).slice(1), num: idIn(q) ?? -1, orderNum: orderNumberIn(q) ?? -1 };
  const entries = await Promise.all(
    Object.entries(access).map(async ([group, scope]) => {
      if (needs[group] && !present.has(needs[group])) return [group, []];
      const replacements = { ...base };
      const sql = SEARCHES[group](scope, replacements);
      try {
        return [group, await sequelize.query(sql, { replacements, type: QueryTypes.SELECT })];
      } catch (error) {
        console.error(`[global-search] ${group} failed:`, error.message);
        return [group, []];
      }
    }),
  );

  const groups = Object.fromEntries(entries.filter(([, rows]) => rows.length));
  res.status(200).json({ status: "success", data: { query: q, groups } });
});

exports.accessFor = accessFor;

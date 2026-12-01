/**
 * Merge a duplicate customer account (source) into the account that is kept (target).
 *
 * Moves everything that belongs to the source customer onto the target in one transaction:
 * orders (with their invoices, pay links and PDFs), addresses, billing addresses, recurring orders,
 * discounts, machine subscriptions, checkout batches, leads, machine queries and marketing
 * attribution. The source account is not removed: it is marked deleted + inactive and its sessions
 * are revoked. Past orders keep their local partner (commission history is never changed); the
 * merged account and its recurring orders go to the partner the admin picks.
 *
 * Main admin only. Every merge writes an audit row per customer plus a `customer_merge` row holding
 * the moved record ids, so a merge can be traced and undone by hand.
 *
 * QuickBooks has no merge API: the admin merges the two QuickBooks customers inside QuickBooks first
 * (when both accounts are linked to QuickBooks) and confirms that here.
 */
const { QueryTypes } = require("sequelize");
const { user, salesRep, auditLog, sequelize } = require("../../models");
const AppError = require("../../utils/appError");
const catchAsync = require("../../utils/catchAsync");
const REDIS = require("../../utils/redisHandling");
const { actorOf } = require("../../utils/orderActivity");

/** Subscription states in which Stripe bills the customer: these block a merge. */
const BILLING_SUBSCRIPTION = ["active", "trialing", "past_due", "unpaid"];

const sameQboSlot = (a, b) =>
  String(a.realmId) === String(b.realmId) &&
  (a.accountId || null) === (b.accountId || null) &&
  (a.salesRepId || null) === (b.salesRepId || null);

/** Tables whose rows simply follow the customer (userId column). */
const SIMPLE_TABLES = [
  { table: "orders", label: "orders" },
  { table: "addresses", label: "addresses" },
  { table: "billingAddresses", label: "billingAddresses" },
  { table: "orderFrequencies", label: "recurringOrders" },
  { table: "subscriptions", label: "subscriptions" },
  { table: "checkout_batches", label: "checkoutBatches" },
  { table: "leads", label: "leads" },
  { table: "machineQueries", label: "machineQueries" },
];

/** Marketing tables exist only where the marketing module ran its migrations. */
const MARKETING_TABLES = ["marketing_analytics_events", "marketing_order_attribution"];

const CONFIRM_WORD = "MERGE";

const onlyMainAdmin = (req, res, next) => {
  if (req.user?.entity !== "admin") {
    return next(new AppError("Only the main admin can merge customers.", 403));
  }
  next();
};

const ids = (rows) => rows.map((r) => r.id);

async function existingTables(names, transaction) {
  const rows = await sequelize.query(
    "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name IN (:names)",
    { replacements: { names }, type: QueryTypes.SELECT, transaction },
  );
  return new Set(rows.map((r) => r.name || r.NAME || r.TABLE_NAME));
}

async function loadCustomer(id, transaction) {
  if (!id || !/^\d+$/.test(String(id))) return null;
  return user.findOne({
    where: { id, deleted: 0 },
    attributes: ["id", "name", "email", "companyName", "phoneNumber", "status", "salesRepId", "qboCustomerId", "stripeCustomerId", "createdAt"],
    include: [{ model: salesRep, as: "salesRep", required: false, attributes: ["id", "srName"] }],
    transaction,
    lock: transaction ? transaction.LOCK.UPDATE : undefined,
  });
}

function customerCard(c) {
  return {
    id: c.id,
    name: c.name,
    email: c.email,
    companyName: c.companyName,
    phoneNumber: c.phoneNumber,
    status: c.status,
    createdAt: c.createdAt,
    partner: c.salesRep ? { id: c.salesRep.id, name: c.salesRep.srName } : null,
  };
}

const label = (c) => `#${c.id} ${c.companyName || c.name || ""}${c.email ? ` <${c.email}>` : ""}`.trim();

/** Counts, conflicts and blockers for merging source into target. */
async function analyse(source, target, transaction) {
  const count = async (sql) =>
    Number((await sequelize.query(sql, { replacements: { s: source.id }, type: QueryTypes.SELECT, transaction }))[0]?.n || 0);

  const present = await existingTables(SIMPLE_TABLES.map((t) => t.table), transaction);
  const counts = {};
  for (const t of SIMPLE_TABLES) {
    counts[t.label] = present.has(t.table) ? await count(`SELECT COUNT(*) n FROM \`${t.table}\` WHERE userId = :s`) : 0;
  }
  counts.unpaidInvoices = await count(
    "SELECT COUNT(*) n FROM orders WHERE userId = :s AND deleted = 0 AND invoiceNumber IS NOT NULL AND (paymentStatus IS NULL OR paymentStatus <> 'done')",
  );
  counts.discounts = await count("SELECT COUNT(*) n FROM userDiscounts WHERE userId = :s AND deleted = 0");

  const activeSubs = !present.has("subscriptions") ? [] : await sequelize.query(
    "SELECT id, status FROM subscriptions WHERE userId = :s AND LOWER(status) IN (:billing)",
    { replacements: { s: source.id, billing: BILLING_SUBSCRIPTION }, type: QueryTypes.SELECT, transaction },
  );

  // A QuickBooks link is per company (realmId) and per QuickBooks owner (HQ accountId or partner salesRepId).
  const maps = await sequelize.query(
    "SELECT id, userId, realmId, accountId, salesRepId, qboCustomerId FROM qboCustomerMaps WHERE userId IN (:ids) AND qboCustomerId IS NOT NULL",
    { replacements: { ids: [source.id, target.id] }, type: QueryTypes.SELECT, transaction },
  );
  const sourceMaps = maps.filter((m) => m.userId === source.id);
  const targetMaps = maps.filter((m) => m.userId === target.id);
  const clashes = sourceMaps.filter((m) => targetMaps.some((k) => sameQboSlot(m, k)));
  const bothInQuickBooks = clashes.length > 0 || Boolean(source.qboCustomerId && target.qboCustomerId);

  const blockers = [];
  if (activeSubs.length) {
    blockers.push(
      `The account being merged has ${activeSubs.length} active machine subscription(s). Cancel or move them in Stripe first.`,
    );
  }

  const warnings = [];
  const differentPartners = (source.salesRepId || null) !== (target.salesRepId || null);
  if (differentPartners) {
    warnings.push(
      "The two accounts belong to different local partners. Past orders keep their partner and commission; choose the partner for the merged account below.",
    );
  }
  if (bothInQuickBooks) {
    warnings.push(
      "Both accounts are linked to QuickBooks. Merge the two customers inside QuickBooks first (rename the duplicate to exactly the same display name as the kept customer), then confirm below.",
    );
  }
  if (source.stripeCustomerId) {
    warnings.push("Saved cards or bank accounts on the merged account stay on it in Stripe; the customer adds them again on the kept account.");
  }

  return {
    counts,
    blockers,
    warnings,
    differentPartners,
    quickBooks: {
      required: bothInQuickBooks,
      // Pairs to merge inside QuickBooks: duplicate QuickBooks customer id → kept QuickBooks customer id.
      pairs: clashes.map((m) => ({
        realmId: m.realmId,
        owner: m.salesRepId ? "partner" : "hq",
        duplicateQboCustomerId: m.qboCustomerId,
        keptQboCustomerId: targetMaps.find((k) => sameQboSlot(m, k))?.qboCustomerId,
      })),
    },
  };
}

async function loadPair(req, transaction) {
  const sourceId = req.body?.sourceId ?? req.query?.sourceId;
  const targetId = req.body?.targetId ?? req.query?.targetId;
  if (!sourceId || !targetId) throw new AppError("Choose the account to merge and the account to keep.", 400);
  if (String(sourceId) === String(targetId)) throw new AppError("Choose two different customers.", 400);
  const source = await loadCustomer(sourceId, transaction);
  const target = await loadCustomer(targetId, transaction);
  if (!source) throw new AppError("Customer to merge not found (or already deleted).", 404);
  if (!target) throw new AppError("Customer to keep not found (or already deleted).", 404);
  return { source, target };
}

/** GET /admin/customer-merge/search?q=&exclude= */
exports.search = catchAsync(async (req, res) => {
  const q = String(req.query?.q || "").trim();
  const exclude = Number(req.query?.exclude) || 0;
  if (q.length < 2) return res.status(200).json({ status: "success", data: { customers: [] } });
  const like = `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
  const rows = await sequelize.query(
    `SELECT u.id, u.name, u.email, u.companyName, u.phoneNumber, u.status, s.srName AS partnerName
       FROM users u LEFT JOIN salesReps s ON s.id = u.salesRepId
      WHERE u.deleted = 0 AND u.id <> :exclude
        AND (u.name LIKE :like OR u.email LIKE :like OR u.companyName LIKE :like OR u.phoneNumber LIKE :like OR u.id = :exact)
      ORDER BY (u.id = :exact) DESC, u.companyName, u.name LIMIT 20`,
    { replacements: { like, exclude, exact: /^\d+$/.test(q) ? Number(q) : -1 }, type: QueryTypes.SELECT },
  );
  res.status(200).json({ status: "success", data: { customers: rows } });
});

/** GET /admin/customer-merge/preview?sourceId=&targetId= */
exports.preview = catchAsync(async (req, res) => {
  const { source, target } = await loadPair(req);
  const analysis = await analyse(source, target);
  res.status(200).json({
    status: "success",
    data: {
      source: customerCard(source),
      target: customerCard(target),
      ...analysis,
      confirmWord: CONFIRM_WORD,
    },
  });
});

/** POST /admin/customer-merge { sourceId, targetId, salesRepId?, quickBooksMerged?, confirm } */
exports.merge = catchAsync(async (req, res, next) => {
  if (String(req.body?.confirm || "").trim().toUpperCase() !== CONFIRM_WORD) {
    return next(new AppError(`Type ${CONFIRM_WORD} to confirm the merge.`, 400));
  }

  const result = await sequelize.transaction(async (transaction) => {
    const { source, target } = await loadPair(req, transaction);
    const analysis = await analyse(source, target, transaction);
    if (analysis.blockers.length) throw new AppError(analysis.blockers.join(" "), 409);
    if (analysis.quickBooks.required && req.body?.quickBooksMerged !== true) {
      throw new AppError("Merge the two customers in QuickBooks first, then confirm it here.", 409);
    }

    // Partner for the merged account (and its recurring orders). Default: the kept account's partner.
    let partnerId = target.salesRepId || null;
    if (req.body && Object.prototype.hasOwnProperty.call(req.body, "salesRepId")) {
      const asked = req.body.salesRepId === null || req.body.salesRepId === "" ? null : Number(req.body.salesRepId);
      const allowed = [source.salesRepId || null, target.salesRepId || null];
      if (!allowed.includes(asked)) throw new AppError("Choose the partner of one of the two accounts.", 400);
      partnerId = asked;
    }

    const q = (sql, replacements) => sequelize.query(sql, { replacements, transaction });
    const sel = (sql, replacements) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT, transaction });
    const s = source.id;
    const t = target.id;
    const moved = {};

    const simplePresent = await existingTables(SIMPLE_TABLES.map((x) => x.table), transaction);
    for (const { table, label: key } of SIMPLE_TABLES) {
      moved[key] = [];
      if (!simplePresent.has(table)) continue;
      moved[key] = ids(await sel(`SELECT id FROM \`${table}\` WHERE userId = :s`, { s }));
      if (moved[key].length) await q(`UPDATE \`${table}\` SET userId = :t WHERE userId = :s`, { s, t });
    }

    // Recurring orders of the merged account follow the chosen partner; past orders keep theirs.
    const frequencyPartnerBefore = await sel(
      "SELECT id, salesRepId FROM orderFrequencies WHERE userId = :t AND deleted = 0 AND (salesRepId <=> :p) = 0",
      { t, p: partnerId },
    );
    if (frequencyPartnerBefore.length) {
      await q("UPDATE orderFrequencies SET salesRepId = :p WHERE id IN (:ids)", { p: partnerId, ids: ids(frequencyPartnerBefore) });
    }

    // Discounts: the kept account wins when both have one for the same category / product.
    const discounts = await sel(
      `SELECT d.id,
              EXISTS (SELECT 1 FROM userDiscounts k
                       WHERE k.userId = :t AND k.deleted = 0
                         AND (k.categoryId <=> d.categoryId) AND (k.productId <=> d.productId)) AS clash
         FROM userDiscounts d WHERE d.userId = :s AND d.deleted = 0`,
      { s, t },
    );
    const discountsMoved = discounts.filter((d) => !Number(d.clash)).map((d) => d.id);
    const discountsDropped = discounts.filter((d) => Number(d.clash)).map((d) => d.id);
    if (discountsMoved.length) await q("UPDATE userDiscounts SET userId = :t WHERE id IN (:ids)", { t, ids: discountsMoved });
    if (discountsDropped.length) await q("UPDATE userDiscounts SET deleted = 1 WHERE id IN (:ids)", { ids: discountsDropped });

    // QuickBooks customer links: keep the kept account's link per company + owner; take over the
    // merged account's link only where the kept account has none.
    const allMaps = await sel(
      "SELECT id, userId, realmId, accountId, salesRepId FROM qboCustomerMaps WHERE userId IN (:ids)",
      { ids: [s, t] },
    );
    const targetMaps = allMaps.filter((m) => m.userId === t);
    const qboMoved = [];
    const qboDropped = [];
    for (const m of allMaps.filter((x) => x.userId === s)) {
      if (targetMaps.some((k) => sameQboSlot(m, k))) qboDropped.push(m.id);
      else qboMoved.push(m.id);
    }
    if (qboMoved.length) await q("UPDATE qboCustomerMaps SET userId = :t WHERE id IN (:ids)", { t, ids: qboMoved });
    let qboDroppedRows = [];
    if (qboDropped.length) {
      qboDroppedRows = await sel("SELECT * FROM qboCustomerMaps WHERE id IN (:ids)", { ids: qboDropped });
      await q("DELETE FROM qboCustomerMaps WHERE id IN (:ids)", { ids: qboDropped });
    }

    // Push device tokens belong to the old login; the customer signs in again on the kept account.
    const deviceTokensRemoved = ids(await sel("SELECT id FROM deviceTokens WHERE userId = :s", { s }));
    if (deviceTokensRemoved.length) await q("DELETE FROM deviceTokens WHERE userId = :s", { s });

    const marketing = {};
    const present = await existingTables(MARKETING_TABLES, transaction);
    for (const table of MARKETING_TABLES) {
      if (!present.has(table)) continue;
      const [res0, meta] = await q(`UPDATE \`${table}\` SET customer_user_id = :t WHERE customer_user_id = :s`, { s, t });
      marketing[table] = res0?.affectedRows ?? meta?.affectedRows ?? 0;
    }

    // Kept account: chosen partner; QuickBooks id only if it had none.
    const targetBefore = { salesRepId: target.salesRepId || null, qboCustomerId: target.qboCustomerId || null };
    const targetUpdate = { salesRepId: partnerId };
    if (!target.qboCustomerId && source.qboCustomerId) targetUpdate.qboCustomerId = source.qboCustomerId;
    await user.update(targetUpdate, { where: { id: t }, transaction });

    // Merged account: kept for history, but closed.
    const sourceBefore = { deleted: 0, status: source.status };
    await user.update({ deleted: 1, status: false }, { where: { id: s }, transaction });

    const actor = actorOf(req);
    const summaryCounts = {
      orders: moved.orders.length,
      addresses: moved.addresses.length + moved.billingAddresses.length,
      recurringOrders: moved.recurringOrders.length,
      discounts: discountsMoved.length,
    };
    await auditLog.create(
      {
        entityType: "customer",
        entityId: t,
        action: "merged_in",
        summary: `Merged ${label(source)} into this account: ${summaryCounts.orders} orders, ${summaryCounts.addresses} addresses`.slice(0, 255),
        changes: JSON.stringify({
          "Merged account": { from: label(source), to: label(target) },
          ...(targetBefore.salesRepId !== partnerId ? { "Local partner": { from: targetBefore.salesRepId, to: partnerId } } : {}),
        }),
        ...actor,
      },
      { transaction },
    );
    await auditLog.create(
      {
        entityType: "customer",
        entityId: s,
        action: "merged",
        summary: `Merged into ${label(target)}`.slice(0, 255),
        changes: JSON.stringify({ deleted: { from: 0, to: 1 }, status: { from: Boolean(source.status), to: false } }),
        ...actor,
      },
      { transaction },
    );
    await auditLog.create(
      {
        entityType: "customer_merge",
        entityId: s,
        action: "merged",
        summary: `Customer #${s} merged into #${t}`,
        changes: JSON.stringify({
          sourceId: s,
          targetId: t,
          partnerId,
          quickBooksConfirmed: req.body?.quickBooksMerged === true,
          moved,
          frequencyPartnerBefore,
          discountsMoved,
          discountsDropped,
          qboMapsMoved: qboMoved,
          qboMapsDropped: qboDroppedRows,
          deviceTokensRemoved,
          marketing,
          targetBefore,
          sourceBefore,
        }),
        ...actor,
      },
      { transaction },
    );

    return { source, target, partnerId, moved, summaryCounts, discountsDropped: discountsDropped.length };
  });

  // Outside the transaction: the merged account can no longer use its sessions.
  try {
    await REDIS.revokeAllTokensForUser(`user${result.source.id}`);
  } catch (error) {
    console.error("[customer-merge] session revoke failed:", error.message);
  }

  res.status(200).json({
    status: "success",
    message: "Customers merged",
    data: {
      targetId: result.target.id,
      sourceId: result.source.id,
      partnerId: result.partnerId,
      moved: Object.fromEntries(Object.entries(result.moved).map(([k, v]) => [k, v.length])),
      discountsDropped: result.discountsDropped,
    },
  });
});

exports.onlyMainAdmin = onlyMainAdmin;

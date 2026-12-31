/**
 * Where Stripe Checkout sends the customer afterwards, on the website that belongs to this
 * environment (WEBSITE_PUBLIC_URL; staging must not bounce to production):
 *   paid      -> /paymentCompleted ("payment received")
 *   cancelled -> /payment (nothing charged, with a button to pay again)
 * One invoice carries its pay code, so a customer without a login can pay again too. Several
 * invoices at once need a login, so no code there.
 */
const origin = () => (process.env.WEBSITE_PUBLIC_URL || "https://www.busybeancoffee.com").replace(/\/+$/, "");

function checkoutReturnUrls({ orderIds, orderType = "customer", payToken = null }) {
  const params = new URLSearchParams();
  if (orderIds.length === 1) params.set("orderId", String(orderIds[0]));
  else params.set("orderIds", orderIds.join(","));
  if (orderType !== "customer") params.set("orderType", orderType);
  const success_url = `${origin()}/paymentCompleted?${params}`;
  if (payToken && orderIds.length === 1) params.set("t", payToken);
  params.set("status", "cancel");
  return { success_url, cancel_url: `${origin()}/payment?${params}` };
}

module.exports = { checkoutReturnUrls };

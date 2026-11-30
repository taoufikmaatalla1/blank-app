// Business rules, ported from the Python app (pilot/calc.py, pilot/pipeline.py, pilot/messages.py)
// so the agent sees exactly the same numbers and stages as the Streamlit dashboard.

const MIN_REFERRAL_FEE = 0.25;
const num = (v, d = 0) => (v === null || v === undefined || v === "" || Number.isNaN(Number(v)) ? d : Number(v));
const round2 = (x) => Math.round(x * 100) / 100;

export function marginBand(margin) {
  if (margin < 0.10) return "Too low";
  if (margin < 0.20) return "Thin";
  return "Solid";
}

export function unitEconomics(product, settings) {
  const price = num(product.sale_price);
  const fx = num(settings.usd_per_gbp, 1.27) || 1.27;
  const vatRate = settings.vat_registered === false ? 0 : num(settings.vat_rate);
  const vat = vatRate ? price - price / (1 + vatRate) : 0;
  const referral = price ? Math.max(price * num(product.referral_pct), MIN_REFERRAL_FEE) : 0;
  const fba = num(product.fba_fee);
  const cost = num(product.unit_cost_usd) / fx;
  const freight = num(product.freight_per_unit);
  const duty = cost * num(product.duty_pct);
  const landed = cost + freight + duty;
  const ads = price * num(product.ads_pct);
  const other = num(product.other_per_unit);
  const profit = price - vat - referral - fba - landed - ads - other;
  const margin = price ? profit / price : 0;
  const qty = Math.trunc(num(product.first_order_qty));
  const firstOrder = qty * landed + num(product.first_order_fixed);
  return {
    price_gbp: round2(price), vat_gbp: round2(vat), referral_fee_gbp: round2(referral), fba_fee_gbp: round2(fba),
    product_cost_gbp: round2(cost), freight_gbp: round2(freight), duty_gbp: round2(duty),
    landed_cost_gbp: round2(landed), ads_gbp: round2(ads), other_gbp: round2(other),
    profit_per_unit_gbp: round2(profit), margin_pct: round2(margin * 100),
    roi_pct: landed ? round2((profit / landed) * 100) : 0,
    break_even_acos_pct: price ? round2(((profit + ads) / price) * 100) : 0,
    first_order_cash_gbp: round2(firstOrder), verdict: marginBand(margin),
  };
}

export function researchDefaults(settings) {
  return {
    fba_fee: num(settings.default_fba_fee, 3.0),
    referral_pct: num(settings.default_referral_pct, 0.15),
    freight_per_unit: num(settings.default_freight_per_unit, 0.5),
    duty_pct: num(settings.default_duty_pct, 0.04),
    ads_pct: num(settings.default_ads_pct, 0.10),
    other_per_unit: num(settings.default_other_per_unit, 0.10),
    first_order_fixed: 30.0,
  };
}

export function quoteEconomics(product, supplier, settings) {
  const fx = num(settings.usd_per_gbp, 1.27) || 1.27;
  const moq = num(supplier.moq) || num(product.first_order_qty);
  const over = { unit_cost_usd: num(supplier.unit_price_usd), first_order_qty: moq };
  if (num(supplier.shipping_usd) && moq) over.freight_per_unit = num(supplier.shipping_usd) / moq / fx;
  return unitEconomics({ ...product, ...over }, settings);
}

export function orderTotalGbp(order, settings) {
  const fx = num(settings.usd_per_gbp, 1.27) || 1.27;
  return round2((num(order.qty) * num(order.unit_price_usd) + num(order.shipping_usd)) / fx);
}

// ---------------------------------------------------------------- journey (pilot/pipeline.py)
export const STAGES = ["Researched", "Quotes requested", "Quotes received", "Supplier selected", "Ordered",
  "Paid", "In transit", "At Amazon", "On sale"];
const NEXT_ACTION = {
  "Researched": "Contact suppliers for a price",
  "Quotes requested": "Chase suppliers and record the quotes you receive",
  "Quotes received": "Compare the quotes and pick one",
  "Supplier selected": "Create the purchase order",
  "Ordered": "Pay the order",
  "Paid": "Follow production and shipping",
  "In transit": "Prepare the shipment to Amazon (FBA)",
  "At Amazon": "Publish the listing on Amazon",
  "On sale": "Follow sales and advertising",
};
const SUPPLIER_STAGE = { "Message ready": 1, "Sent": 1, "Quote received": 2, "Sample ordered": 2, "Selected": 3 };
const ORDER_STAGE = { "Draft": 4, "Awaiting payment": 4, "Paid": 5, "In production": 5, "Shipped": 6, "At Amazon FC": 7 };

export function stage(productId, suppliers, orders, listings) {
  let level = 0;
  for (const s of suppliers) if (s.product_id === productId) level = Math.max(level, SUPPLIER_STAGE[s.status] || 0);
  for (const o of orders) if (o.product_id === productId) level = Math.max(level, ORDER_STAGE[o.status] || 0);
  for (const l of listings) if (l.product_id === productId && l.status === "Published") level = Math.max(level, 8);
  return STAGES[level];
}

export function nextAction(productId, suppliers, orders, listings) {
  const st = stage(productId, suppliers, orders, listings);
  if (st === "Researched" && !suppliers.some((s) => s.product_id === productId)) {
    return "Add suppliers (search Alibaba, then add_supplier)";
  }
  return NEXT_ACTION[st];
}

// ---------------------------------------------------------------- supplier messages (pilot/messages.py)
// Always in English: they go to Alibaba suppliers.
const TEMPLATES = {
  "Request for quotation": `Hello {contact},

I run an Amazon UK store ({store}) and I am looking for a supplier for:

  Product: {product} ({pack})
  First order: {qty} units, then regular reorders if quality is good
  Destination: United Kingdom (Amazon FBA)

Could you please send me:
  1. Unit price for {qty}, 500 and 1,000 units (EXW and FOB)
  2. MOQ and production lead time
  3. Available colours / options and custom logo or packaging cost
  4. Sample price and shipping cost to the UK
  5. Certificates you hold for the UK/EU market (UKCA/CE, EN71, RoHS...)

I prefer to pay via Alibaba Trade Assurance.

Thank you,
{signature}`,
  "Sample request": `Hello {contact},

Thank you for your quotation for {product}. Before placing an order of {qty} units,
I would like to order 1-2 samples shipped to the UK.

Please send a Trade Assurance order for the samples including express shipping,
and confirm the samples are identical to bulk production.

Best regards,
{signature}`,
  "Negotiation": `Hello {contact},

Thank you for the samples of {product}. Quality is good and I am ready to order {qty} units.

Your price is \${price}/unit. Other suppliers have quoted lower, so could you offer
\${target}/unit for this first order? I plan to reorder every 6-8 weeks if sales go well.

Please also confirm: carton dimensions and weight, and that each unit will carry the
FNSKU barcode label I provide.

Best regards,
{signature}`,
  "Order follow-up": `Hello {contact},

Could you please send me an update on order for {product} ({qty} units):
production progress, photos of finished goods, and the expected ship date?

Thank you,
{signature}`,
};
const SUBJECTS = {
  "Request for quotation": "Quotation request: {product} ({qty} units) - {store}",
  "Sample request": "Sample request: {product} - {store}",
  "Negotiation": "Order of {qty} units: {product} - price discussion",
  "Order follow-up": "Order update request: {product} ({qty} units)",
};
export const MESSAGE_KINDS = Object.keys(TEMPLATES);

export function draftMessage(kind, product, supplier, settings) {
  const price = num(supplier.unit_price_usd) || num(product.unit_cost_usd);
  const vars = {
    contact: supplier.contact || "there",
    store: settings.store_name || "",
    product: product.name || "",
    pack: product.pack || "",
    qty: Math.trunc(num(supplier.moq) || num(product.first_order_qty)),
    price: price.toFixed(2),
    target: (price * 0.9).toFixed(2),
    signature: settings.signature || settings.store_name || "",
  };
  const fill = (t) => t.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
  return { subject: fill(SUBJECTS[kind]), body: fill(TEMPLATES[kind]) };
}

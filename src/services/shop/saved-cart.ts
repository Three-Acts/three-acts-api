import { createHash, randomUUID } from "node:crypto";
import type { CartMergePreview, CartSnapshot, SavedCart, SavedCartRequest, SavedCartResponse } from "../../contracts/commerce/api-contract.js";
import { MAX_CART_LINES, MAX_CART_QUANTITY, type CartLine } from "../../contracts/commerce/models.js";
import { isPurchasable } from "../../contracts/commerce/presentation.js";
import { ApiError } from "../http.js";
import { listLiveProducts } from "./catalogue.js";
import { previewDiscount } from "./checkout.js";
import { cartChanged, savedCartStore, type CartRow } from "./saved-cart-store.js";

function invalid(): never {
  throw new ApiError(400, "validation_error", "Check your cart items and quantities.");
}

function bounded(value: unknown): value is string {
  return typeof value === "string" && Boolean(value.trim()) && value.length <= 256 && !value.includes("\0");
}

/** Canonicalize before hashing or storing. Do not persist arbitrary request fields. */
function parseSnapshot(raw: CartSnapshot): CartSnapshot {
  const cart = raw?.cart;
  if (!Array.isArray(cart?.lines) || cart.lines.length > MAX_CART_LINES ||
      !raw.lineRevisions || typeof raw.lineRevisions !== "object" || Array.isArray(raw.lineRevisions) ||
      !bounded(cart.updatedAt) || !Number.isFinite(Date.parse(cart.updatedAt)) ||
      (cart.discountCode !== undefined && !bounded(cart.discountCode))) invalid();
  const seen = new Set<string>();
  const lines: CartLine[] = cart.lines.map((line) => {
    if (!bounded(line?.slug) || line.slug !== line.slug.trim() || seen.has(line.slug) ||
        !Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > MAX_CART_QUANTITY) invalid();
    seen.add(line.slug);
    const { slug, quantity, sku, productId } = line;
    if (sku === undefined && productId === undefined) return { slug, quantity };
    if (!bounded(sku) || !bounded(productId)) invalid();
    return { slug, quantity, sku, productId };
  });
  const lineRevisions = Object.fromEntries(lines.map(({ slug }) => {
    const revision = raw.lineRevisions?.[slug];
    if (!bounded(revision)) invalid();
    return [slug, revision];
  }));
  return {
    cart: { lines, updatedAt: cart.updatedAt, ...(cart.discountCode && { discountCode: cart.discountCode.trim().toUpperCase() }) },
    lineRevisions
  };
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("base64url");
}

function receipt(guest: CartSnapshot) {
  return {
    guest: digest(guest),
    lines: guest.cart.lines.map((line) => digest([line, guest.lineRevisions[line.slug]]))
  };
}

async function review(row: CartRow, guest: CartSnapshot, marks: string[]) {
  const current = row.snapshot;
  const products = new Map((await listLiveProducts()).map((product) => [product.slug, product]));
  const previous = new Set(row.receipts.flatMap(({ lines }) => lines));
  const savedBySlug = new Map(current.cart.lines.map((line) => [line.slug, line]));
  const guestBySlug = new Map(guest.cart.lines.map((line, i) => [line.slug, { line, added: previous.has(marks[i]) }]));
  const lines: CartLine[] = [];
  const items: CartMergePreview["items"] = [];
  const currencies = new Set<string>();
  let blocked: string | undefined;

  for (const slug of new Set([...savedBySlug.keys(), ...guestBySlug.keys()])) {
    const product = products.get(slug);
    const existing = savedBySlug.get(slug);
    const incoming = guestBySlug.get(slug);
    const saved = existing?.quantity ?? 0;
    const requested = incoming?.line.quantity ?? 0;
    const quantity = saved + (incoming?.added ? 0 : requested);
    const available = product && isPurchasable(product)
      ? product.availability === "preorder" ? MAX_CART_QUANTITY : Math.floor(product.inventory) : 0;
    const combined = Math.min(quantity, available, MAX_CART_QUANTITY);
    items.push({ slug, title: product?.title ?? slug, saved, guest: requested, combined, ...(incoming?.added && { alreadyAdded: true }) });
    if (product && combined > 0) {
      const sources = [existing, incoming?.line];
      if (sources.some((line) => line?.sku && (line.sku !== product.sku || line.productId !== product.id))) {
        blocked = "A product option changed. Keep the carts separate and review the option before combining.";
      }
      currencies.add(product.currency);
      const source = sources.find((line) => line?.sku) ?? existing ?? incoming!.line;
      lines.push({ ...source, quantity: combined });
    }
  }
  if (currencies.size > 1) blocked = "These items use different currencies. Keep the carts separate.";
  if (!lines.length) blocked = "None of these items are available to combine.";
  if (lines.length > MAX_CART_LINES) blocked = `A cart can hold up to ${MAX_CART_LINES} different items. Keep the carts separate for now.`;

  let discountCode: string | undefined;
  const omittedCodes: string[] = [];
  for (const code of new Set([current.cart.discountCode, guest.cart.discountCode])) {
    if (!code || blocked) continue;
    if (!discountCode) {
      const result = await previewDiscount(code, lines);
      if (result.valid || result.destinationDependent || result.cartBlocked) {
        discountCode = code;
        continue;
      }
    }
    omittedCodes.push(code);
  }
  const id = digest([row.revision, guest, items, discountCode, omittedCodes, blocked]);
  const preview: CartMergePreview = { id, items, discountCode, omittedCodes, blocked };
  return { preview, lines };
}

export async function memberCart(customerId: string, raw?: unknown): Promise<SavedCartResponse> {
  const store = savedCartStore(customerId);
  const row = await store.read();
  const saved: SavedCart = { ...row.snapshot, revision: row.revision };
  if (raw === undefined) return { saved };
  const input = raw as SavedCartRequest;
  const revision = row.revision + 1;
  if (input?.action === "save") {
    if (input.revision !== row.revision) cartChanged();
    const snapshot = parseSnapshot(input.snapshot);
    await store.write({ revision, snapshot, receipts: row.receipts });
    return { saved: { ...snapshot, revision } };
  }
  if (input?.action !== "preview" && input?.action !== "combine") invalid();
  const guest = parseSnapshot(input.guest);
  if (!guest.cart.lines.length && !guest.cart.discountCode) invalid();
  const mark = receipt(guest);
  // An acknowledged merge may have lost its HTTP response or failed to clear local storage.
  if (row.receipts.some(({ guest }) => guest === mark.guest)) return { saved, combined: true };
  const { preview, lines } = await review(row, guest, mark.lines);
  if (input.action === "preview") return { saved, preview };
  if (preview.blocked || input.previewId !== preview.id) cartChanged();

  const snapshot: CartSnapshot = {
    cart: { lines, updatedAt: new Date().toISOString(), discountCode: preview.discountCode },
    lineRevisions: Object.fromEntries(lines.map(({ slug, quantity }) => {
      const unchanged = saved.cart.lines.some((line) => line.slug === slug && line.quantity === quantity);
      return [slug, unchanged ? saved.lineRevisions[slug] : randomUUID()];
    }))
  };
  await store.write({ revision, snapshot, receipts: [mark, ...row.receipts.slice(0, 15)] });
  return { saved: { ...snapshot, revision }, combined: true };
}

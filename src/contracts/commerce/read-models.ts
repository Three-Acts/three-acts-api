import { parseFileValue, parseImageGallery, parseImageValue, parseVideoValue, type CmsRecord } from "../cms/index.js";
import type { ImageRef, Product, ProductAvailability, ProductCategory } from "./models.js";
import { isSellingPrice } from "./presentation.js";

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function numberValue(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function boolValue(value: unknown): boolean {
  return value === true;
}

function enumValue<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  const text = stringValue(value);
  return (allowed as readonly string[]).includes(text) ? (text as T) : fallback;
}

function toImageRef(value: { src: string; alt?: string; width?: number; height?: number } | null): ImageRef | undefined {
  if (!value || !value.src) {
    return undefined;
  }
  const ref: ImageRef = { src: value.src, alt: value.alt ?? "" };
  if (value.width !== undefined) ref.width = value.width;
  if (value.height !== undefined) ref.height = value.height;
  return ref;
}

const availabilityValues: readonly ProductAvailability[] = ["in_stock", "low_stock", "out_of_stock", "preorder", "discontinued"];
export function toProduct(record: CmsRecord, defaultCurrency = "USD"): Product {
  const v = record.values;
  const images = parseImageGallery(v.images)
    .map((image) => toImageRef(image))
    .filter((image): image is ImageRef => image !== undefined);
  const video = parseVideoValue(v.productVideo);
  const spec = parseFileValue(v.specSheet);
  const compareAtPrice = numberValue(v.compareAtPrice);
  const tags = stringValue(v.tags)
    .split(",")
    .map((tag) => tag.trim())
    .filter((tag) => tag.length > 0);

  const product: Product = {
    id: record.id,
    slug: stringValue(v.slug),
    sku: stringValue(v.sku),
    title: stringValue(v.title),
    categorySlug: stringValue(v.category),
    price: numberValue(v.price),
    currency: stringValue(v.currency) || defaultCurrency,
    inventory: numberValue(v.inventory),
    availability: enumValue(v.availability, availabilityValues, "out_of_stock"),
    shortDescription: stringValue(v.shortDescription),
    description: stringValue(v.description),
    images,
    weightGrams: numberValue(v.weightGrams),
    tags,
    featured: boolValue(v.featured)
  };
  // The numeric fallback is for display. Never treat a missing price as a free offer.
  if (!isSellingPrice(v.price) && product.availability !== "discontinued") product.availability = "out_of_stock";
  if (compareAtPrice > 0) {
    product.compareAtPrice = compareAtPrice;
  }
  if (video) {
    product.video = { src: video.src, contentType: video.contentType ?? "" };
  }
  if (spec) {
    product.specSheet = { src: spec.src, fileName: spec.fileName ?? "" };
  }
  return product;
}

export function toProductCategory(record: CmsRecord): ProductCategory {
  const v = record.values;
  const image = toImageRef(parseImageValue(v.image));
  const category: ProductCategory = {
    id: record.id,
    slug: stringValue(v.slug),
    name: stringValue(v.name),
    description: stringValue(v.description),
    sortOrder: numberValue(v.sortOrder)
  };
  if (image) {
    category.image = image;
  }
  return category;
}

import { invalid } from "./errors.js";

export const SLUG_MAX = 48;
export const NAME_MAX = 80;
const slugFormat = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
// Deliberately loose: one @, something on each side, a dot in the domain.
const emailFormat = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const domainFormat = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
/** Reserved for the single-site legacy mode and never usable as a client workspace. */
export const RESERVED_WORKSPACE_KEYS = new Set(["default"]);
/** A workspace's own pages sit beside its sites (`/workspaces/:address/members`), so no site may take these addresses. */
export const RESERVED_SITE_SLUGS = new Set(["members", "settings"]);

export function isSlug(value: unknown): value is string {
  return typeof value === "string" && value.length <= SLUG_MAX && slugFormat.test(value);
}

/** "Cedar House & Co." -> "cedar-house-co". Empty when nothing usable remains. */
export function slugify(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, SLUG_MAX)
    .replace(/-+$/g, "");
}

export function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

export function isEmail(value: string): boolean {
  return emailFormat.test(value) && value.length <= 254;
}

export function emailDomain(email: string): string {
  return email.slice(email.lastIndexOf("@") + 1);
}

// Line breaks and other controls, then the marks and overrides that reorder text.
const lineControls = / *(?:[\p{Cc}\u2028\u2029] *)+/gu;
const directionMarks = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

export function requireName(field: string, value: unknown, label: string): string {
  // Names reach email subjects. Tidy rather than refuse, so a stored name can still be saved.
  const name = typeof value === "string"
    ? value.replace(directionMarks, "").replace(lineControls, " ").trim()
    : "";
  if (!name) throw invalid(field, `Enter a ${label}.`, "required");
  if (name.length > NAME_MAX) throw invalid(field, `Use ${NAME_MAX} characters or fewer.`);
  return name;
}

export function requireSlug(field: string, value: unknown): string {
  const slug = typeof value === "string" ? value.trim() : "";
  if (!slug) throw invalid(field, "Enter an address.", "required");
  if (!isSlug(slug)) {
    throw invalid(field, `Use lowercase letters, numbers and single hyphens, up to ${SLUG_MAX} characters.`);
  }
  return slug;
}

export function requireEmail(field: string, value: unknown): string {
  const email = typeof value === "string" ? normalizeEmail(value) : "";
  if (!email) throw invalid(field, "Enter an email address.", "required");
  if (!isEmail(email)) throw invalid(field, "Enter a full email address, like name@studio.com.");
  return email;
}

export function normalizeDomains(field: string, values: unknown): string[] {
  if (!Array.isArray(values)) throw invalid(field, "Enter domains like studio.com.");
  const domains = new Set<string>();
  for (const value of values) {
    const domain = typeof value === "string" ? value.trim().toLowerCase().replace(/^@/, "") : "";
    if (!domainFormat.test(domain)) throw invalid(field, `“${String(value)}” isn’t a domain. Enter domains like studio.com.`);
    domains.add(domain);
  }
  return [...domains];
}

/**
 * A public website origin: `https://host[:port]` with nothing after it.
 * Loopback `http://` is accepted only when `allowLocalHttp` is set (local development).
 */
export function requireWebsiteOrigin(field: string, value: unknown, allowLocalHttp: boolean): string | undefined {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw || raw === "https://") return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw invalid(field, "Enter a full address that starts with https://.");
  }
  const loopback = url.hostname === "localhost" || url.hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(url.hostname);
  const allowed = url.protocol === "https:" || (allowLocalHttp && url.protocol === "http:" && loopback);
  if (!allowed || url.username || url.password) throw invalid(field, "Enter a full address that starts with https://.");
  if ((url.pathname !== "/" && url.pathname !== "") || url.search || url.hash) {
    throw invalid(field, "Enter the site’s address without a path, like https://www.example.com.");
  }
  return url.origin;
}

export const LOGO_URL_MAX = 2048;

/** A logo the CMS uploaded: an https address or a path on the API. Never `javascript:` or `data:`. */
export function requireLogoUrl(value: unknown): string {
  if (typeof value !== "string" || value.length > LOGO_URL_MAX || !(/^https:\/\/[^\s]+$/.test(value) || /^\/(?!\/)[^\s]*$/.test(value))) {
    throw invalid("logoUrl", "Upload a PNG or SVG logo.");
  }
  return value;
}

export const LOGO_MAX_BYTES = 1024 * 1024;
export const LOGO_MIN_SIZE = 128;
export type LogoType = "image/png" | "image/svg+xml";
const LOGO_RULE = "Use a square PNG or SVG at least 128 px wide.";

function svgSize(text: string): { width: number; height: number } | undefined {
  const tag = /<svg\b[^>]*>/i.exec(text)?.[0];
  if (!tag) return undefined;
  const attribute = (name: string) => new RegExp(`\\s${name}\\s*=\\s*["']([^"']*)["']`, "i").exec(tag)?.[1];
  const viewBox = attribute("viewBox")?.trim().split(/[\s,]+/).map(Number);
  if (viewBox?.length === 4 && viewBox.every(Number.isFinite)) return { width: viewBox[2], height: viewBox[3] };
  const width = Number.parseFloat(attribute("width") ?? "");
  const height = Number.parseFloat(attribute("height") ?? "");
  return Number.isFinite(width) && Number.isFinite(height) ? { width, height } : undefined;
}

/**
 * Checks an uploaded workspace logo: a square PNG at least 128 px wide, or a
 * square SVG with no scripts. Throws a 422 on the `logo` field otherwise. The
 * CMS runs the same check before uploading, so most files fail before they
 * leave the browser.
 */
export function checkLogo(contentType: string, bytes: Uint8Array): LogoType {
  const rejected = () => invalid("logo", LOGO_RULE, "logo_rejected");
  if (!bytes.length || bytes.length > LOGO_MAX_BYTES) throw invalid("logo", "Use a logo file under 1 MB.", "logo_rejected");
  if (contentType === "image/png") {
    const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (bytes.length < 24 || signature.some((byte, index) => bytes[index] !== byte)) throw rejected();
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const width = view.getUint32(16);
    const height = view.getUint32(20);
    if (width !== height || width < LOGO_MIN_SIZE) throw rejected();
    return contentType;
  }
  if (contentType === "image/svg+xml") {
    // Only UTF-8 is checked. A browser would also run a UTF-16 file, which reads here as NULs or bad bytes.
    let text = "";
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      // Left empty, and refused below.
    }
    if (!text || text.includes("\0")) throw invalid("logo", "Save the SVG as UTF-8, then upload it again.", "logo_rejected");
    // Logos only ever show in <img>, but the file is still served as-is: keep active content out.
    // A namespace prefix (`<x:script`) or a DTD declaration can bring a script in too.
    // Older Illustrator exports declare harmless entities, so the refusal names them.
    if (/<!(?:ENTITY|ATTLIST)\b/i.test(text)) throw invalid("logo", "Export the SVG without scripts or DTD entities, then upload it again.", "logo_rejected");
    if (/<(?:[^\s<>/]+:)?(?:script|foreignObject|iframe|object|embed)\b|\son[a-z]+\s*=|javascript:/i.test(text)) throw rejected();
    const size = svgSize(text);
    if (!size || size.width <= 0 || Math.abs(size.width - size.height) > size.width * 0.01) throw rejected();
    return contentType;
  }
  throw rejected();
}

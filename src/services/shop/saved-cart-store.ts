import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { CartSnapshot } from "../../contracts/commerce/api-contract.js";
import { resolveSiteDataDir } from "../cms/resolve-store.js";
import { ApiError } from "../http.js";
import { getServiceClient } from "../supabase.js";
import { isHosted, siteKey } from "../workspaces.js";

export type CartRow = {
  revision: number;
  snapshot: CartSnapshot;
  receipts: { guest: string; lines: string[] }[];
};

const empty = (): CartRow => ({
  revision: 0, receipts: [],
  snapshot: { cart: { lines: [], updatedAt: new Date(0).toISOString() }, lineRevisions: {} }
});

export function cartChanged(): never {
  throw new ApiError(409, "cart_changed", "Your cart changed. Review the latest items.");
}

function unavailable(): never {
  throw new ApiError(503, "cart_unavailable", "We couldn't reach your saved cart. Please try again.");
}

const writes = new Map<string, Promise<void>>();

/** One process per local file store. Hosted sites require the site's database. */
function fileStore(customerId: string) {
  if (isHosted()) unavailable();
  const directory = path.join(resolveSiteDataDir(), "saved-carts");
  const filename = path.join(directory, createHash("sha256").update(customerId).digest("hex") + ".json");
  async function read(): Promise<CartRow> {
    try {
      return JSON.parse(await readFile(filename, "utf8")) as CartRow;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return empty();
      throw error;
    }
  }
  async function write(next: CartRow) {
    const pending = (writes.get(filename) ?? Promise.resolve()).then(async () => {
      if ((await read()).revision !== next.revision - 1) cartChanged();
      await mkdir(directory, { recursive: true });
      await writeFile(filename + ".tmp", JSON.stringify(next), { mode: 0o600 });
      await rename(filename + ".tmp", filename);
    });
    const tail = pending.catch(() => {});
    writes.set(filename, tail);
    try {
      await pending;
    } finally {
      if (writes.get(filename) === tail) writes.delete(filename);
    }
  }
  return { read, write };
}

export function savedCartStore(customerId: string) {
  const client = getServiceClient();
  if (!client) return fileStore(customerId);
  const owner = { site: siteKey(), customer_id: customerId };
  return {
    async read(): Promise<CartRow> {
      const { data, error } = await client.from("shop_saved_carts")
        .select("revision,snapshot,receipts").match(owner).maybeSingle<CartRow>();
      if (error) unavailable();
      return data ?? empty();
    },
    async write(next: CartRow) {
      const table = client.from("shop_saved_carts");
      const query = next.revision === 1
        ? table.insert({ ...owner, ...next })
        : table.update(next).match(owner).eq("revision", next.revision - 1);
      const { data, error } = await query.select("revision").maybeSingle();
      if (error?.code === "23505") cartChanged();
      if (error) unavailable();
      if (!data) cartChanged();
    }
  };
}

import type { AuthUser } from "../../domains/auth/index.js";
import { customerDataReview, reviewCustomer, reviewEmail, type CustomerReviewQuery } from "../../domains/cms-schema/index.js";
import { getIdentityStore } from "../auth/identity-store.js";
import { mayViewCollection } from "../auth/operations.js";
import { listRecords } from "../cms/service.js";
import { siteCollectionRegistry } from "../cms/site-registry.js";
import { isCollectionEnabled } from "../features.js";
import { shopperOrders } from "../shop/orders.js";

/** The People route has already required a site operator at the shop owner. */
export async function reviewCustomerData(query: CustomerReviewQuery, actor: AuthUser) {
  const email = reviewEmail(query);
  const customer = reviewCustomer(query, (await listRecords("customers", { search: email })).records);
  const available = (collection: string) => isCollectionEnabled(collection) && mayViewCollection(collection, actor);
  const [submissions, orders, identities] = await Promise.all([
    available("form-submissions") ? listRecords("form-submissions", { search: email }) : null,
    available("orders") ? shopperOrders({ email, customerId: customer.id }) : null,
    getIdentityStore().list()
  ]);
  return customerDataReview(
    customer,
    identities.map(({ id, customerId, email, disabledAt }) => ({ id, customerId, email, disabled: Boolean(disabledAt) })),
    submissions?.records ?? null,
    orders,
    submissions ? siteCollectionRegistry().find(({ id }) => id === "form-submissions") : undefined
  );
}

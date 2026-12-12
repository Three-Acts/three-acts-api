# Simulated checkout

Local fixtures and explicitly configured demo previews can accept simulated orders. Use a separate database and the migrations through `20261212175500_simulated_checkout.sql` for a database-backed preview. Keep the [provider restrictions](finance.md) in place. Simulation never contacts a payment provider.

## Retry an interrupted order

Keep checkout open and select **Retry the same order**. Web reuses the original request and key even when the last unit is now sold out. The populated form retains the details in memory. Tab storage holds a request digest, key and cart line revisions. Closing the tab can lose that key. If the tab closed or the details changed, check the order history or ask the store to check before placing another order.

The SDK accepts `commerce.checkout(input, { idempotencyKey })`. Generate one UUIDv4 for an intentional purchase. The SDK sends `Idempotency-Key: simulated:<uuid>`. Keep the key unchanged for the same shopper and request through any uncertain response. Rotate it on success or when changing the request. A headerless legacy call creates a new order every time. A hosted key cannot start a simulation.

A confirmed order can still need a cart update. Keep the order number and retry the cart update separately. A changed or re-added item stays in the cart for review.

## Cancel a pending order

An EFT demo holds tracked stock and promotion use without sending any payment instructions. Save the pending order as **Cancelled** in Source to release the hold. Repeating this action cannot release it twice. Place a replacement order to reserve those units again. A paid order or an older fixture with no recorded hold does not return stock on cancellation.

Database previews commit each order or release in one transaction. Use one local API process for memory and file fixtures. They serialize competing orders and undo failed operations within that process. The file fixture does not offer database crash recovery across collection files.

## Activate a prior contact

Guests can register for a new profile. Their previous guest receipts stay separate. For a pre-existing contact without a login, the sign-up page directs the shopper to Contact. Check the right site in People. If necessary, use the supported People import with that contact’s existing email to create a pending invitation. Send **Invite** to the address on record. The recipient uses the site-bound, single-use link to set a password. Existing logins should use sign-in or the site's password recovery process instead. Never send an activation link to a different address supplied in an enquiry.

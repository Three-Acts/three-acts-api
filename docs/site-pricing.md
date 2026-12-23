# Site pricing and promotions

Agency and workspace admins can save these values in Source ([site settings](site-settings.md)). Saved pricing replaces the environment value described here.

A website can use a single currency and its own rates by setting a site-prefixed `SHOP_PRICING` JSON value on the API. With the setting omitted, the original digital shop defaults apply. The API rejects incomplete policies and carts containing a different currency. The website's [payment provider](finance.md) must accept the currency too.

For example, a shop using a zero tax rate and flat delivery fees could set this value.

```dotenv
WORKSPACE_EXAMPLE__SITE_SHOP_SHOP_PRICING={"currency":"ZAR","vatRate":0,"pricesIncludeVat":false,"shipping":{"domesticCountry":"ZA","domestic":50,"international":150,"freeOverInclVat":1000}}
```

Set `freeOverInclVat` to `null` when no order total makes delivery free. `0` makes delivery free on every order. Use the merchant's approved values. Prices, minimums and delivery fees use major currency units with two decimal places. The API accepts a single domestic VAT rate as a fraction with up to four decimal places. International delivery uses zero VAT in this model. A store that needs other tax rules requires a corresponding server-side implementation.

The API selects the delivery fee from the shipping country. The store cannot offer pickup when it charges delivery fees or enables `shipping.delivery`. Use the SDK quote with the customer's actual destination before checkout.

Set `shipping.delivery` to `true` in the site policy for a delivery-only shop. Web asks for the recipient and offers a separate billing address. Send the recipient in `shipping`, then use `shipping.country` for discount validation and pricing. Delivery orders require a `billing` block with the same address fields without `method`, even when the addresses match. Both are shown on the authorised order and in Source. A blank account profile can be filled from billing only. For a digital shop, leave the flag off and omit `billing`. The existing `shipping` block then holds billing. A new purchase submitted in the wrong mode receives `409 fulfillment_changed`. Refresh the destination settings and ask the buyer to confirm the appropriate address before trying again. An exact replay keeps the original instructions.

## Fixed-amount discounts and VAT

A fixed-amount code comes off the subtotal **before VAT**. On a shop whose prices include VAT, the shopper saves the amount plus its VAT.

For example, a shop with 15% VAT and VAT-inclusive prices sells an item for R575, which is R500 before VAT. A code with an amount of 100 leaves R400 before VAT, so the shopper pays R460. The order shows a discount of R100, and the price is R115 lower. To take R115 off what the shopper pays, enter 100. To take R100 off, enter 86.96. VAT is charged on domestic orders only, so on an international order the amount comes off as entered.

## Estimates and confirmation

`GET /api/shop/quote` exposes only `defaultCountry` and `delivery`. The first estimate uses the shopper's selected country, their saved country, or the site's default, in that order. The default is `shipping.domesticCountry` (US on the unconfigured digital sample). Set `shipping.defaultCountry` to another uppercase two-letter code to override it, or to `null` to defer estimates until the shopper supplies a country. Web uses the same supported countries for Profile, Cart and Checkout. Adapt the sample list and FAQ together when changing a site's coverage. The list is a website choice. The API validates the two-letter format only.

Use `POST /api/shop/quote` to calculate the current breakdown. Pass `acceptedQuote` in the checkout body with the response's `revision`, `currency` and `totalMinor` calculated as `Math.round(quote.breakdown.total * 100)`. Line prices and breakdown fields remain major units. A new checkout compares the accepted values with the recalculated prices before reservation or simulated order creation. A retry of an existing attempt resumes its original terms. Older clients that omit `acceptedQuote` still submit at current prices without a price-change check.

On HTTP 409 `quote_changed`, show `error.details.quote` with the previous total and changed unit prices. Remove the code if `error.details.discountRemoved` is true. Wait for confirmation and submit the new acceptance with a new attempt key. Never automatically retry an updated amount.

Pass the same `country` and `shippingMethod` to discount validation and the quote. Omitting them defaults the preview to domestic delivery. If preview returns `valid: false` with `destinationDependent: true`, leave the code off the order and recheck after the destination changes. Preview, quote, mock checkout and hosted checkout preparation share the same cart rules. A promotion must reach its minimum on the displayed pre-discount subtotal and reduce the final price by at least one cent. This includes free-shipping codes. Preview and quotes never reserve usage. The hosted reservation checks the promotion settings and available redemptions again in the database.

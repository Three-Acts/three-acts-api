# Site pricing and promotions

A website can use a single currency and its own rates by setting a site-prefixed `SHOP_PRICING` JSON value on the API. With the setting omitted, the original digital shop defaults apply. The API rejects incomplete policies and carts containing a different currency. A payment adapter must also support the configured currency.

For example, a shop using a zero tax rate and flat delivery fees could set this value.

```dotenv
WORKSPACE_EXAMPLE__SITE_SHOP_SHOP_PRICING={"currency":"ZAR","vatRate":0,"pricesIncludeVat":false,"shipping":{"domesticCountry":"ZA","domestic":50,"international":150,"freeOverInclVat":1000}}
```

Use the merchant's approved values. Prices, minimums and delivery fees use major currency units with two decimal places. The API accepts a single domestic VAT rate as a fraction with up to four decimal places. International delivery uses zero VAT in this model. A store that needs other tax rules requires a corresponding server-side implementation.

The API selects the delivery fee from the shipping country. Collection is unavailable when delivery fees are configured. Use the SDK quote with the customer's actual destination before checkout. The stock Web template still starts with US billing defaults.

Pass the same `country` and `shippingMethod` to discount validation and the quote. Omitting them defaults the preview to domestic delivery. If preview returns `valid: false` with `destinationDependent: true`, leave the code off the order and recheck after the destination changes. Preview, quote, mock checkout and hosted checkout preparation share the same cart rules. A promotion must reach its minimum on the displayed pre-discount subtotal and reduce the final price by at least one cent. This includes free-shipping codes. Preview and quotes never reserve usage. The hosted reservation checks the promotion settings and available redemptions again in the database.

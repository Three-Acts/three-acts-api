# Site settings saved in Source

Source can hold a site's prices and its email sender, so the site doesn't need its own environment variables for them. A saved section replaces the environment's values for that section. The two are never mixed.

Source stores no keys. A payment provider and its keys belong to the [website](finance.md). Email always goes through the agency's account.

| Section | Who can change it | Environment values it replaces |
| --- | --- | --- |
| `shop` | Anyone who manages the workspace's sites | `SHOP_PRICING` |
| `email` | Agency owners and admins | `EMAIL_FROM`, for this site's own emails |

## API

`GET` and `PATCH /api/cms/agency/workspaces/<key>/sites/<site>/config`

```json
{
  "version": 4,
  "shop": { "currency": "ZAR", "vatRate": 0.15, "pricesIncludeVat": true, "shipping": {} },
  "email": { "from": "Shop <orders@example.com>", "replyTo": "help@example.com" },
  "source": { "shop": "stored", "email": "stored" }
}
```

`shop` and `email` hold the values in use, or `null`. `source` is `stored`, `environment` or `none`. Someone who isn't an agency admin gets `version`, `shop` and `source.shop` only.

A change sends `expectedVersion` and `shop`, `email` or both. Each section is replaced as a whole. `null` clears it, and the environment's values apply again. See [site pricing](site-pricing.md) for the `shop` fields.

| Code | Meaning |
| --- | --- |
| `403 forbidden` | You can't manage this site, or you sent `email` without being an agency admin. |
| `409 config_changed` | Someone else saved first. Load the settings again. |
| `422 invalid` | A value isn't valid, or a name isn't supported. |

## Email

A saved sender is used for emails from that site, such as form replies and shopper account links. `from` is an address, or a name with an address. `replyTo` is optional.

Emails go out with the agency's `RESEND_API_KEY`, so verify the sender's domain in the agency's Resend account first. Otherwise Resend refuses them. Set `EMAIL_PROVIDER=resend` on the API too.

A site without a saved sender uses the agency's. Invitations and editor emails always do.

# Site membership pilot

Use a disposable local API and test accounts. This pilot is disabled on hosted APIs. The lesson and exercise sheet are plain text. The public summary and sign-in links live at `/training` in Three Acts Web.

## Set up one site

1. Register a local workspace and site with authentication enabled. For the `cedar/portal` example, set `WORKSPACE_CEDAR__SITE_PORTAL_PLATFORM_FEATURES=auth`. Keep the API's normal sign-in and workspace settings.
2. Set `WORKSPACE_CEDAR__SITE_PORTAL_TRAINING_PILOT_FILE` to the absolute path of a private JSON file outside the website and its content directories. Use the site's immutable workspace key and site slug. The example below starts with no grants.
3. Point Web's `API_ORIGIN` at the local API and set `PUBLIC_WORKSPACE=cedar`, `PUBLIC_SITE=portal` and `TRAINING_PILOT=cedar/portal`. Use mock public content for the local example. The pilot route is omitted for other sites, drafts, staging, Vercel builds and production releases.

```json
{
  "site": "cedar/portal",
  "grants": {},
  "lesson": "Write down the exact words you heard. Choose one observation and describe its effect on the listener. Invite your partner to suggest one change they could practise next.",
  "guide": "Ask your partner to repeat the opening line. Record their next step here."
}
```

## Change access with a session open

Sign in as a test customer. Use the verified account's `customerId` as the grant key. Replace `grants` with a mapping such as `{"sample-customer-id":"member"}`, substituting the fixture's actual ID. Write a new file beside the original and rename it over the original so readers see a complete version.

* A member can read the lesson.
* A mentor can read the lesson and download the sheet.
* Remove the key to revoke both. The next read checks the current file, even when the account comes from a shared project shop. Order history, licences and editor roles grant no access.

Try the same identity on a sibling site with its own file. Each file must identify its own site. A mismatched or malformed file fails closed. Neither the customer ID nor the role is a request parameter.

The SDK's scoped website client exposes `training.read("lesson")` and `training.read("guide")`. Each returns just the authorised text. Both API routes are private and uncached. Revocation blocks future reads. It cannot recall a copy already downloaded or erase a lesson already visible before the next access check.

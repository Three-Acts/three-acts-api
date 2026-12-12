# Shared editorial sources

A project can nominate one website as the source of published collections. Set the shared content variable in the API using the immutable workspace and project keys, uppercased with hyphens converted to underscores.

```dotenv
WORKSPACE_CEDAR_HOUSE__PROJECT_RETAIL_SHARED_CONTENT={"sourceSite":"shop","collections":["articles","authors"]}
```

The reader and source must belong to that registered project. Both must enable any feature required by the collection. The public project records response carries `sourceSite` and `mediaFields` outside the individual record values. These fields come from the API's project configuration and schema. Only published records enter the response. Shopper sessions, private files and credentials stay within their existing access rules.

The SDK's `listProjectRecords` preserves this information on the original records for build-time use. `projectMediaSource(record, src)` returns the approved reader and source identity for a URL captured in a designated media field. Apply the website's configured delivery origin and object namespace checks before rendering an image. Web implements this in `projectMediaUrl` and the `Image` component.

The revision check for every other project member reads the designated source's publication revision in its own site scope. Track these consumers when configuring deploy hooks. Rebuild them after publishing shared content or changing the binding. The automatic file collector retains queued objects while any dependent lacks a verified live marker for the current source revision. After all readers rebuild, a subsequent verified source deployment check can collect them. A dependent without a deployment configured will keep the files queued. A configured source cannot be retired while the binding names it. The retirement guard returns `409 project_content_bound`. Migrate shared records and assets, update the binding, and verify all readers before removal.

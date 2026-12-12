# Shared editorial sources

A project can nominate one website as the source of published collections. Set the shared content variable in the API using the immutable workspace and project keys, uppercased with hyphens converted to underscores.

```dotenv
WORKSPACE_CEDAR_HOUSE__PROJECT_RETAIL_SHARED_CONTENT={"sourceSite":"shop","collections":["articles","authors"]}
```

The reader and source must belong to that registered project. Both must enable any feature required by the collection. The public project records response carries `sourceSite` and `mediaFields` outside the individual record values. These fields come from the API's project configuration and schema. Only published records enter the response. Shopper sessions, private files and credentials stay within their existing access rules.

For shared media, keep the original record from `listProjectRecords` until rendering. Pass it to `resolveMediaUrl(value, { origin, workspace, site }, record)` from `@three-acts/sdk/content`. Use the reader’s delivery configuration. The SDK checks the captured media, reader identity, delivery origin and source namespace. Web uses this resolver in `projectMediaUrl` and the `Image` component.

The revision check for every other project member reads the designated source's publication revision in its own site scope. Track these consumers when configuring deploy hooks. Rebuild them after publishing shared content or changing the binding. The automatic file collector retains queued objects while any dependent lacks a verified live marker for the current source revision. After all readers rebuild, a subsequent verified source deployment check can collect them. A dependent without a deployment configured will keep the files queued. A configured source cannot be retired while the binding names it. The retirement guard returns `409 project_content_bound`. Migrate shared records and assets, update the binding, and verify all readers before removal.

## Optional shared journal

To replace the journal on selected websites, include all three collections and list each reader’s registered site slug once. Both the source and every selected reader must belong to this project. Deploy the updated SDK and Web template before opting in.

```dotenv
WORKSPACE_CEDAR_HOUSE__PROJECT_RETAIL_SHARED_CONTENT={"sourceSite":"shop","collections":["articles","authors","article-categories"],"journalReaders":["journal"]}
```

In Source, workspace administrators can open **Sharing** beside the project name. The map shows which published collections each website can read. **Uses this journal** identifies websites configured to display it automatically. Unlisted project members keep local journals and retain their existing permission to explicitly request shared published collections. The selection changes rendering and rebuilds. It does not grant access to another project or to private customer data.

Each reader needs a verified production destination and its own deploy hook. After a journal publication or live withdrawal, the API requests a production rebuild on each selected reader. Requests arriving within 200 ms in one API process share the pending request. Changes after dispatch trigger another build.

Update Source before enabling the pilot. If the rebuild request fails during publication, unpublishing or deletion, Source saves the edit and shows a warning with links to **Publishing** on the affected sites. The previous version may still be public. Verify each site and choose **Rebuild site** with **Production** if necessary. Do not repeat the original edit. A successful request still needs a verified deployment.

Custom CMS clients can request `?journalDelivery=1` on PUT and DELETE record and POST status. A failed rebuild after a successful write returns `{ committed, journalRebuildFailures }` as the response data. The ordinary result is in `committed`. Other writes and older clients retain the original response shape.

Rebuild after changing the binding. To restore local content, remove the reader from `journalReaders` and rebuild that site before removing it from the project. A verified build checks the journal selection as well as both revisions. Existing staging, mock and draft previews remain site-local.

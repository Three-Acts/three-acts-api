# Try a scheduled release locally

This opt-in exercise publishes to the disposable memory CMS and builds a downloadable JSON snapshot. It never deploys a website. It runs one release at a time in a single API process. Closing Source leaves the timer running. Restarting the API clears the schedule, content and build. Keep the computer awake and the API running. If the process pauses, the timer runs when it resumes, which may be late.

## Set up a disposable copy

Use a clean local environment with no agency, workspaces, hosting projects, deployment hooks or staging credentials. In the API checkout, use Node 24 and a dedicated test editor. Set `CMS_EDITORS` to the test editor's email and password in the existing `email:password` format and `AUTH_SECRET` to a fresh random signing secret. Start the API with those values exported.

```sh
THREE_ACTS_SKIP_LOCAL_ENV=1 HOST=127.0.0.1 PORT=5175 \
  CMS_LOCAL_SCHEDULE=1 CMS_DATA_BACKEND=memory CMS_AUTH_MODE=env npm run dev
```

Run Source with `VITE_CMS_BACKEND=rest` and `API_ORIGIN=http://127.0.0.1:5175`. Sign in as the test editor and open the main site. The pilot has no anonymous, publish-token, hosted, file-store or mock mode. Leave `CMS_LOCAL_SCHEDULE` unset for standard publishing.

## Compare the two paths

1. Queue a saved change. Open **Publish → Review queue**. Resolve any unfinished saves or settings first. Check the staged titles, redirects and revision. **Download staged JSON** lets you inspect the exact local snapshot before approval.
2. Choose a future date at **09:00** and **Johannesburg (UTC+2)**. Select **Schedule release**. UTC is also supported. The article’s displayed date stays unchanged.
3. Queue another article. At 09:00 the API promotes only the approved records. Check the release status, then **Download JSON** to inspect the result. The later article stays queued.
4. Repeat and choose **Cancel release** to keep the queue intact. Alternatively **Publish manually** shows the current queue and names the schedule it replaces. Confirming publishes the entire reviewed queue immediately. This path updates local content without building a scheduled JSON artifact.

A changed reviewed item, a changed public snapshot or redirect graph, or loss of the approving editor’s authority stops the schedule. Review and stage the queue again. Source checks pending status while open and shows a failure notification even with the panel closed. Reopen **Publish** to see the latest result. When promotion succeeds and the JSON build fails, **Retry JSON build** uses the frozen promoted revision. Staging another release replaces the previous result.

The in-process timer, status and local JSON verification are for this pilot only. For a hosted website follow [verified static publication](verified-publishing.md).

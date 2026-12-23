# Automatic database updates

When a change is merged to `main`, the **Database updates** check runs the files in `schema/shared` that the shared Supabase database doesn't have yet. Vercel then releases the new API. If a file fails, it is undone and the new API isn't released.

## Set up once

1. **Connection.** In Supabase, open the project the API uses (`AGENCY_SUPABASE_URL` has its address) and select **Connect**. Copy the **Session pooler** connection string and put the database password in it. In this repository's GitHub settings, under **Secrets and variables → Actions**, save it as `SUPABASE_DB_URL`. GitHub can't usually reach the direct connection.
2. **Order.** In the API's Vercel project, open **Settings → Build and Deployment → Deployment Checks**, select **Add Checks**, then **GitHub**, and choose **Database updates**. Without this, Vercel releases the new API while the database is still being updated.

`public.agency_documents` must exist first. See [Install once](shared-source.md#install-once).

## Change the database

Add a file to `schema/shared` with the next number, such as `009_short_name.sql`. Start it with `begin;`, end it with `commit;`, and open a pull request as usual.

- The check on the pull request lists what the merge will run. It only reads the database.
- Never change or rename a file that already ran. Add another one that corrects it. The check refuses the change.
- Don't put `commit`, `rollback` or another `begin` statement inside a file. The check refuses it. Function bodies, `$$` or `begin atomic`, are fine.
- `007_shop_template.sql` is the exception. It is [generated](shared-source.md#updating-shops), and runs again whenever it changes.
- The API that is live keeps running until the new one replaces it, so a file must work with both. Add a column first, and remove the old one in a later release.
- Files run without a backup. Take one before a file that deletes or rewrites saved content.

The database remembers each file in `source_updates.files`. Files that somebody ran by hand before are recognised and recorded.

## When the check fails

| Message | What to do |
| --- | --- |
| `SUPABASE_DB_URL` is missing, incomplete or has a placeholder | Save the secret again, then select **Re-run failed jobs**. |
| The database could not be read | Check the password, and that it is the Session pooler string. |
| This isn't the API's database | The string belongs to another Supabase project. Nothing was changed. |
| A file failed and was undone | Correct that file in a new pull request. It never ran, so it can still change. |
| A newer commit is on `main` | Nothing. That commit's run brings the database up to date. |
| A file did not run to the end | Remove psql commands such as `\q` or `\set` from the file in a new pull request. |
| A file is the same as one that already ran | Give the file its old name back. |
| A file was already run by another update | Nothing. Only one run applies each file. |

This repository is public, and so are its logs. They show file names and error messages, never the connection or saved content.

Sites with their own database aren't part of this. Their files are in `schema/migrations`.

Test the script with `bash integration/database-updates.sh`. It needs a local PostgreSQL installation.

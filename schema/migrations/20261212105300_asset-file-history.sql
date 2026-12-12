-- Newest first, JSON-encoded prior URLs and display names. Existing records have no known history.
alter table "media_library" add column if not exists "previous_files" text;

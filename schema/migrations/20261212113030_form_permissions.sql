-- Do not infer a consent purpose from a historical checkbox. A missing
-- answer is unconfirmed. Unread queues start with new submissions only.
alter table "form_submissions" add column if not exists "form_revision" text;
alter table "form_submissions" add column if not exists "reply_consent" text;
alter table "form_submissions" add column if not exists "marketing_consent" text;
alter table "form_submissions" add column if not exists "unread" text;

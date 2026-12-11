-- Configured forms use the existing private submissions collection.
-- Apply this migration to each site database before enabling its PLATFORM_FORMS.
begin;
alter table "form_submissions" add column if not exists "custom_fields" text;
alter table "form_submissions" drop constraint if exists "form_submissions_form_check";
alter table "form_submissions" add constraint "form_submissions_form_check" check ("form" is null or "form" = '' or "form" in ('contact', 'newsletter', 'inquiry') or (length("form") <= 48 and "form" ~ '^custom-[a-z][a-z0-9]*(-[a-z0-9]+)*$'));
commit;

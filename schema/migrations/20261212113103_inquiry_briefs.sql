-- The private payload stays on the same row as its receipt. Never expose it as a CMS field.
begin;
alter table form_submissions add column if not exists brief_name text;
alter table form_submissions add column if not exists brief_data text;
alter table form_submissions drop constraint if exists form_submissions_brief_check;
alter table form_submissions add constraint form_submissions_brief_check check (
  (brief_data is null and coalesce(brief_name, '') = '')
  or (form is not distinct from 'inquiry' and coalesce(brief_name, '') <> ''
      and brief_data is not null and octet_length(brief_data) between 1 and 699052)
);
commit;

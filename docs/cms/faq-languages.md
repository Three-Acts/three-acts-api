# Website language and FAQ translations

In **Settings → General**, set Locale to a supported language tag such as
`en_ZA` or `zh-Hant-TW`. The Web starter uses the canonical tag for page
language and for dates and prices. Dates follow UTC. The formatter never
converts money. A blank or unreadable legacy setting uses the site's Web
template default.

## Try the FAQ pilot

Deploy the API schema migration `20261212120500_faq_languages.sql` before
using these fields. Update Web and Source together with their matching SDK
and authoring packages. A site with no additional FAQ languages continues
to use one FAQ page.

1. Enter `fr, de` under **Additional FAQ languages**. Save and queue the
   settings. Choose an existing published FAQ as the original.
2. Duplicate the original, edit the question and answer and select the
   **Original question** by title. Set **Translation language** to `fr`.
   A translation inherits its original's position and topic on the website.
3. Save and open website preview. The selected working copy opens on
   `/faq` in the isolated renderer. Queue this translation. Save a German
   translation separately as a draft.
4. Review the queue, publish and check the resulting website build.
   `/faq/fr` and the language links should appear. German remains absent
   until its first eligible translation goes live.

## Fallback and withdrawal

Each translated page shows the requested language for each question and
falls back directly to the site-language original. For example, when a French
answer is missing on an English site, the visitor sees the English original
with a language label even if a German translation exists. The order of
additional languages controls the language switcher only. The default FAQ,
home and product pages use originals.
Only published snapshots participate. An edit to a published translation
keeps its previous wording live until publication or withdrawal.

An original must be live for its translations to appear. Missing, ambiguous
or incomplete translations cannot create a route. If the last translation
in a language is withdrawn, rebuild to remove its page and links. Clearing
the additional language list, publishing and rebuilding turns the pilot off
while keeping the records. This pilot translates FAQ content only. The
website's navigation, topic headings and other interface copy remain in
the site's template language.

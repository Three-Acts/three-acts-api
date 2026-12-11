import type { PublishStatus } from "../types.js";
import { seedRecord, daysAgo, type SeedCollections } from "./types.js";
const object = (id: string, values: Record<string, string | number | boolean>) => JSON.stringify({ id, values });
const media = (src: string, fileName: string, contentType: string) => JSON.stringify({ src, fileName, contentType, size: 1840000 });
const picsum = (seed: string, width: number, height: number) => `https://picsum.photos/seed/${seed}/${width}/${height}`;
const image = (seed: string, fileName: string, width: number, height: number, alt: string, size?: number) =>
  ({ src: picsum(seed, width, height), fileName, width, height, alt, ...(size === undefined ? {} : { size }) });
const page = (id: string, href: string) => JSON.stringify({ type: "page", href, destinationId: id });

/**
 * The every-field record (Figma Site CMS › 13): one example of each field the
 * editor offers, then seven lighter examples so the list has something to sort.
 */
function composerExamples() {
  const examples = [
    seedRecord({ id: "example-cedar-house-launch", createdAt: "2026-08-01T09:00:00.000Z", modifiedAt: "2026-08-06T11:00:00.000Z", values: {
      title: "Cedar House launch",
      slug: "cedar-house-launch",
      summary: "A two-location specialty coffee roastery moves its shop, subscriptions and wholesale orders onto one site.",
      body: "Cedar House roasts in Leeds and sells from two cafés. Their shop, subscriptions and wholesale orders lived in three different tools.\n\nWe moved everything onto one site with a single checkout, so regulars can switch a subscription or reorder beans in a couple of taps.\n\nSix weeks after launch, online orders were up 38% and wholesale requests now arrive as structured forms instead of emails.",
      tags: "coffee, e-commerce, subscriptions",
      format: "case-study",
      duration: 6,
      publishedAt: "2026-09-03T11:00:00.000Z",
      // What the body computes to, so the first edit doesn't change it.
      readingTime: 1,
      featured: true,
      importedFrom: "Webflow · Mar 12, 2026",
      client: "client-cedar-house",
      services: JSON.stringify(["service-strategy", "service-development"]),
      website: JSON.stringify({ type: "url", href: "https://cedarhouse.coffee" }),
      callToAction: page("contact", "/contact"),
      coverImage: JSON.stringify(image("cedar-house-shopfront", "cedar-house-shopfront.jpg", 2400, 1600, "The Cedar House shopfront on a sunny morning")),
      gallery: JSON.stringify([
        image("cedar-house-roastery-floor", "roastery-floor.jpg", 1600, 1200, "Sacks of green coffee by the roaster", 240_000),
        image("cedar-house-cupping", "cupping-table.jpg", 1600, 1200, "Cups lined up for a cupping session", 212_000),
        image("cedar-house-counter", "cafe-counter.jpg", 1600, 1200, "The espresso bar at the Headingley café", 228_000),
        image("cedar-house-subscriptions", "subscription-boxes.jpg", 1600, 1200, "Subscription boxes packed for posting", 197_000)
      ]),
      launchFilm: JSON.stringify({ src: "https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4", fileName: "cedar-house-launch.mp4", contentType: "video/mp4", size: 48_200_000 }),
      pressKit: JSON.stringify({ src: "/demo/cedar-house-press-kit.pdf", fileName: "cedar-house-press-kit.pdf", contentType: "application/pdf", size: 761 }),
      logo: "/demo/cedar-house-logo.svg",
      testimonial: object("example-testimonial-maya", {
        name: "Maya Okafor",
        role: "Founder, Cedar House Coffee",
        quote: "They got our shop, subscriptions and wholesale onto one site in six weeks.",
        rating: 5,
        featured: true,
        profile: JSON.stringify({ type: "url", href: "https://cedarhouse.coffee/maya" })
      }),
      results: JSON.stringify([
        object("example-result-orders", { label: "Online orders", value: 38, context: "Up from 1,200 to 1,660 orders a month after launch", verified: true }),
        object("example-result-wholesale", { label: "Wholesale requests", value: 12, context: "A month, through the new trade form", verified: false })
      ]),
      schemaMarkup: JSON.stringify({ "@context": "https://schema.org", "@type": "CreativeWork", name: "Cedar House launch", author: "Three Acts" }, null, 2)
    } })
  ];
  const lighter: [string, string, string, number, PublishStatus][] = [
    ["northside-bakery-rebrand", "Northside Bakery rebrand", "A neighbourhood bakery gets a name, a menu board and a site it can update before the morning rush.", 33, "published"],
    ["fieldwork-studio-site", "Fieldwork Studio site", "An architecture practice shows its projects as drawings first, photographs second.", 38, "published"],
    ["harbour-and-co-menu", "Harbour & Co. menu", "A seafood restaurant moves its daily menu out of PDFs and onto the page.", 44, "draft"],
    ["atlas-cycles-shop", "Atlas Cycles shop", "A bike workshop takes servicing bookings and sells refurbished frames online.", 50, "published"],
    ["linden-dental-refresh", "Linden Dental refresh", "A dental practice rewrites every treatment page in plain language.", 57, "queued_to_publish"],
    ["moss-and-stone-portfolio", "Moss & Stone portfolio", "A landscape studio's portfolio, organised by season rather than by project.", 64, "published"],
    ["orchard-lane-journal", "Orchard Lane journal", "A farm shop starts a journal about what is in season this week.", 71, "not_published"]
  ];
  for (const [slug, title, summary, age, publishStatus] of lighter) {
    examples.push(seedRecord({ id: `example-${slug}`, createdAt: daysAgo(age), publishStatus, values: {
      title,
      slug,
      summary,
      format: "case-study",
      publishedAt: daysAgo(age - 2),
      featured: false,
      client: "client-open-table",
      services: JSON.stringify(["service-strategy"]),
      coverImage: JSON.stringify(image(slug, `${slug}.jpg`, 2400, 1600, title)),
      gallery: "[]",
      launchFilm: JSON.stringify({ src: "https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4", fileName: `${slug}.mp4`, contentType: "video/mp4", size: 18_400_000 }),
      results: "[]",
      testimonial: ""
    } }));
  }
  return examples;
}

export const studioSeed: SeedCollections = {
  clients: [
    seedRecord({ id: "client-cedar-house", createdAt: daysAgo(120), values: { name: "Cedar House Guest Lodge", website: "https://example.com/cedar-house" } }),
    seedRecord({ id: "client-open-table", createdAt: daysAgo(90), values: { name: "Open Table Community Kitchen", website: "https://example.com/open-table" } })
  ],
  services: [
    seedRecord({ id: "service-strategy", createdAt: daysAgo(150), values: { name: "Content strategy", description: "Interviews, information architecture and a publishing plan the team can maintain." } }),
    seedRecord({ id: "service-development", createdAt: daysAgo(150), values: { name: "Website design and development", description: "Accessible responsive sites with a CMS shaped around the editorial team." } }),
    seedRecord({ id: "service-film", createdAt: daysAgo(150), values: { name: "Brand film", description: "Short documentary films that show the people behind the service." } })
  ],
  "case-studies": [seedRecord({ id: "project-cedar-house", createdAt: daysAgo(60), values: {
    title: "A calmer booking journey for Cedar House", slug: "cedar-house-booking", client: "client-cedar-house",
    services: JSON.stringify(["service-strategy", "service-development", "service-film"]),
    story: "## A welcome before arrival\n\nCedar House's team answered the same room and accessibility questions every day. We rebuilt the site around the decisions guests need to make.\n\n## What changed\n\n- Room details now include step-free access information.\n- The booking link stays visible on small screens.\n- Staff can update seasonal offers without a developer.\n\n> Guests arrive knowing what to expect.\n\nThe team reviewed **every room description** before launch. [Read the guest guide](https://example.com/cedar-house/guide).",
    cover: JSON.stringify({ src: "https://picsum.photos/seed/cedar-house-courtyard/1600/1000", fileName: "cedar-house-courtyard.jpg", alt: "Morning light in the Cedar House courtyard" }),
    films: JSON.stringify([media("https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4", "garden-welcome.mp4", "video/mp4"), media("https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.webm", "garden-detail.webm", "video/webm")]),
    downloads: JSON.stringify([JSON.stringify({ src: "/demo/cedar-house-press-kit.txt", fileName: "cedar-house-press-kit.txt", contentType: "text/plain", size: 646 })]),
    launchedAt: "2026-08-14T08:00:00.000Z", duration: 8, featured: true, sector: "hospitality", website: "https://example.com/cedar-house",
    testimonial: object("testimonial-nandi", { name: "Nandi Jacobs", role: "Lodge manager", quote: "The new site answers guests' practical questions before they call. Our team can finally keep it current.", featured: true, company: "https://example.com/cedar-house" }),
    results: JSON.stringify([object("result-enquiries", { label: "Fewer repetitive enquiries", value: 32, detail: "Compared with the eight weeks before launch; based on the reception log." }), object("result-bookings", { label: "More direct booking clicks", value: 18, detail: "First month after launch compared with the previous month." })])
  } }), seedRecord({ id: "project-open-table", createdAt: daysAgo(30), values: {
    title: "Helping neighbours find Open Table", slug: "open-table-community", client: "client-open-table", services: JSON.stringify(["service-strategy", "service-development"]),
    story: "## A kitchen open to everyone\n\nOpen Table needed reliable opening times, directions and a clear way to volunteer. The new site puts today's service information first.\n\n## Editorial handover\n\nKitchen coordinators update the menu each morning. Volunteers maintain the donation guide from the same CMS.",
    films: "[]", downloads: "[]", launchedAt: "2026-08-28T08:00:00.000Z", duration: 5, featured: false, sector: "community", website: "https://example.com/open-table", results: "[]", testimonial: ""
  } })],
  "composer-examples": composerExamples()
};

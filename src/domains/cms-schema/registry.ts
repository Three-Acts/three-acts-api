import { studioCollections } from "./studio.js";
import type { CmsCollection, SelectOption } from "./types.js";

/**
 * The CMS collection registry: the single source of truth for every table the
 * CMS, API and schema tooling know about (see schema/README.md).
 *
 * The registry models a realistic small brand site: an editorial blog
 * (articles, authors, categories), marketing content (FAQs, testimonials), a
 * storefront (products, categories, reviews, orders, customers, discount
 * codes), inbound form submissions and the site settings screens.
 *
 * Cross-collection references retain their string/slug storage contract.
 * Text fields can supply reference metadata so the editor offers named
 * choices instead of requiring editors to remember slugs. Sidebar groups
 * follow registry order: Content, Studio, Shop, Site.
 */

const currencyOptions: SelectOption[] = [
  { label: "ZAR (R)", value: "ZAR" },
  { label: "USD ($)", value: "USD" },
  { label: "EUR (€)", value: "EUR" },
  { label: "GBP (£)", value: "GBP" }
];

const ratingOptions: SelectOption[] = [
  { label: "5 — Excellent", value: "5" },
  { label: "4 — Good", value: "4" },
  { label: "3 — Average", value: "3" },
  { label: "2 — Poor", value: "2" },
  { label: "1 — Terrible", value: "1" }
];

export const collectionRegistry: CmsCollection[] = [
  // --- Content ---------------------------------------------------------------
  {
    id: "articles",
    label: "Articles",
    tableName: "articles",
    group: "Content",
    titleField: "title",
    description: "Blog articles rendered on the public site at /blog/:slug. Only published records reach the site.",
    fields: [
      { key: "title", label: "Title", type: "text", required: true },
      { key: "slug", label: "Slug", type: "slug", required: true, urlPrefix: "threeacts.dev/blog/" },
      { key: "previousSlugs", label: "Previous addresses", type: "text", format: "json" },
      { key: "excerpt", label: "Excerpt", type: "textarea", required: true, helpText: "One or two sentences shown in listings and as the fallback meta description." },
      { key: "body", label: "Body", type: "textarea", format: "rich-text", size: "long", required: true, helpText: "The article itself. Use the toolbar for headings, emphasis, links, lists and quotes." },
      { key: "coverImage", label: "Cover image", type: "image", bucket: "cms-assets", accept: "image/*", required: true, helpText: "Every article needs a cover: it is the card image in listings and the social preview." },
      { key: "author", label: "Author", type: "text", required: true, reference: { collectionId: "authors", valueField: "slug" }, helpText: "Choose the author shown in the article byline." },
      { key: "category", label: "Category", type: "text", reference: { collectionId: "article-categories", valueField: "slug" }, helpText: "Choose the category used in the blog navigation." },
      { key: "tags", label: "Tags", type: "text", format: "tags", helpText: "Press Enter or comma to add a tag, e.g. styling, care, sustainability." },
      { key: "publishedAt", label: "Published at", type: "datetime", required: true, helpText: "Shown as the article date; drives ordering and the sitemap lastmod." },
      { key: "readingTime", label: "Reading time (min)", type: "number", computed: { kind: "reading-time", from: "body" }, helpText: "Calculated from the body when the article is saved." },
      { key: "featured", label: "Featured", type: "boolean", helpText: "Pin to the top of the blog index and the homepage." },
      { key: "seoTitle", label: "SEO title", type: "text", helpText: "Inserted into the site title template. Empty falls back to the title." },
      { key: "seoDescription", label: "SEO description", type: "textarea", helpText: "Meta description. Empty falls back to the excerpt." }
    ],
    listColumns: [
      { key: "title", label: "Name", width: "minmax(240px, 1.6fr)" },
      { key: "publishStatus", label: "Status", valueType: "status", width: "200px" },
      { key: "author", label: "Author", width: "140px" },
      { key: "category", label: "Category", width: "130px" },
      { key: "featured", label: "Featured", valueType: "boolean", width: "100px" },
      { key: "publishedAt", label: "Published", valueType: "datetime", width: "170px" },
      { key: "modifiedAt", label: "Modified", valueType: "datetime", width: "170px" }
    ]
  },
  {
    id: "authors",
    label: "Authors",
    tableName: "authors",
    group: "Content",
    titleField: "name",
    description: "Article bylines and author profile pages at /authors/:slug. Articles reference authors by slug.",
    fields: [
      { key: "name", label: "Name", type: "text", required: true },
      { key: "slug", label: "Slug", type: "slug", required: true, urlPrefix: "threeacts.dev/authors/" },
      { key: "role", label: "Role", type: "text", helpText: "Job title shown under the byline, e.g. Senior Editor." },
      { key: "bio", label: "Bio", type: "textarea", required: true, helpText: "Short biography for the author page and article footers." },
      { key: "avatar", label: "Avatar", type: "image", bucket: "cms-assets", accept: "image/*" },
      { key: "email", label: "Email", type: "text", unique: true, helpText: "Contact address; not shown on the site." },
      { key: "websiteUrl", label: "Website", type: "text", helpText: "Absolute URL, e.g. https://amarastone.com." },
      { key: "xHandle", label: "X (Twitter) handle", type: "text", helpText: "Without the URL, e.g. @amarastone." },
      { key: "instagramHandle", label: "Instagram handle", type: "text", helpText: "Without the URL, e.g. @amarastone." },
      { key: "linkedinUrl", label: "LinkedIn URL", type: "text", helpText: "Absolute profile URL." }
    ],
    listColumns: [
      { key: "name", label: "Name", width: "minmax(200px, 1.3fr)" },
      { key: "role", label: "Role", width: "minmax(160px, 1fr)" },
      { key: "publishStatus", label: "Status", valueType: "status", width: "200px" },
      { key: "modifiedAt", label: "Modified", valueType: "datetime", width: "170px" }
    ]
  },
  {
    id: "article-categories",
    label: "Article categories",
    tableName: "article_categories",
    group: "Content",
    titleField: "name",
    description: "Blog categories with listing pages at /blog/category/:slug. Articles reference them by slug.",
    fields: [
      { key: "name", label: "Name", type: "text", required: true },
      { key: "slug", label: "Slug", type: "slug", required: true, urlPrefix: "threeacts.dev/blog/category/" },
      { key: "description", label: "Description", type: "textarea", helpText: "Intro copy for the category page and its meta description." },
      { key: "sortOrder", label: "Sort order", type: "number", helpText: "Lower numbers appear first in the blog navigation." }
    ],
    listColumns: [
      { key: "name", label: "Name", width: "minmax(200px, 1.4fr)" },
      { key: "slug", label: "Slug", width: "minmax(160px, 1fr)" },
      { key: "sortOrder", label: "Order", valueType: "number", width: "90px" },
      { key: "publishStatus", label: "Status", valueType: "status", width: "200px" },
      { key: "modifiedAt", label: "Modified", valueType: "datetime", width: "170px" }
    ]
  },
  {
    id: "faqs",
    label: "FAQs",
    tableName: "faqs",
    group: "Content",
    titleField: "question",
    description: "Frequently asked questions shown on /faq and product pages, grouped by topic.",
    fields: [
      { key: "question", label: "Question", type: "text", required: true },
      { key: "answer", label: "Answer", type: "textarea", format: "rich-text", required: true },
      {
        key: "topic",
        label: "Topic",
        type: "select",
        required: true,
        options: [
          { label: "General", value: "general" },
          { label: "Orders & payment", value: "orders" },
          { label: "Delivery & access", value: "shipping" },
          { label: "Refunds", value: "returns" },
          { label: "Products & licensing", value: "products" },
          { label: "Account", value: "account" }
        ]
      },
      { key: "sortOrder", label: "Sort order", type: "number", helpText: "Order within the topic; lower numbers appear first." },
      {
        key: "translationOf", label: "Original question", type: "reference", collectionId: "faqs",
        editorSection: "Translation (optional)",
        helpText: "Leave both fields empty for an original. A translation uses the original’s topic and order."
      },
      {
        key: "language", label: "Translation language", type: "text", format: "locale",
        editorSection: "Translation (optional)",
        helpText: "Use a language from Settings → General, such as fr. Save to preview, then publish this question separately."
      }
    ],
    listColumns: [
      { key: "question", label: "Question", width: "minmax(280px, 2fr)" },
      { key: "topic", label: "Topic", width: "150px" },
      { key: "sortOrder", label: "Order", valueType: "number", width: "90px" },
      { key: "publishStatus", label: "Status", valueType: "status", width: "200px" },
      { key: "modifiedAt", label: "Modified", valueType: "datetime", width: "170px" }
    ]
  },
  {
    id: "testimonials",
    label: "Testimonials",
    tableName: "testimonials",
    group: "Content",
    titleField: "customerName",
    description: "Customer quotes for the homepage and landing pages. Featured testimonials rotate in the hero.",
    fields: [
      { key: "customerName", label: "Customer name", type: "text", required: true },
      { key: "quote", label: "Quote", type: "textarea", required: true },
      { key: "customerTitle", label: "Title / location", type: "text", helpText: "Shown under the name, e.g. Interior designer, Cape Town." },
      { key: "company", label: "Company", type: "text" },
      { key: "avatar", label: "Photo", type: "image", bucket: "cms-assets", accept: "image/*" },
      { key: "rating", label: "Rating", type: "select", options: ratingOptions },
      { key: "product", label: "Product", type: "text", reference: { collectionId: "products", valueField: "slug" }, helpText: "Optional: show the quote on this product's page." },
      { key: "featured", label: "Featured", type: "boolean" },
      { key: "sortOrder", label: "Sort order", type: "number" }
    ],
    listColumns: [
      { key: "customerName", label: "Name", width: "minmax(180px, 1.1fr)" },
      { key: "quote", label: "Quote", width: "minmax(260px, 2fr)" },
      { key: "rating", label: "Rating", width: "120px" },
      { key: "featured", label: "Featured", valueType: "boolean", width: "100px" },
      { key: "publishStatus", label: "Status", valueType: "status", width: "200px" }
    ]
  },

  // --- Shop ------------------------------------------------------------------
  ...studioCollections,
  {
    id: "products",
    label: "Products",
    tableName: "products",
    group: "Shop",
    titleField: "title",
    description: "Storefront products at /shop/:slug with pricing, stock and media. Only published products are listed in the shop.",
    fields: [
      { key: "title", label: "Title", type: "text", required: true },
      { key: "slug", label: "Slug", type: "slug", required: true, urlPrefix: "threeacts.dev/shop/" },
      { key: "sku", label: "SKU", type: "text", required: true, unique: true, helpText: "Stock-keeping unit, unique across the catalogue, e.g. TA-MUG-001." },
      { key: "category", label: "Category", type: "text", required: true, reference: { collectionId: "product-categories", valueField: "slug" }, helpText: "Choose the category used in the shop navigation." },
      { key: "price", label: "Price", type: "number", required: true, commerce: "selling-price", helpText: "Selling price in the product currency, up to two decimal places." },
      { key: "compareAtPrice", label: "Compare-at price", type: "number", helpText: "Original price shown struck through when on sale. Leave 0 or empty when not on sale." },
      { key: "currency", label: "Currency", type: "select", required: true, options: currencyOptions },
      { key: "inventory", label: "Inventory", type: "number", commerce: "inventory", helpText: "Enter whole units. Saving fewer units limits sales immediately. Extra units go on sale when published." },
      {
        key: "availability",
        label: "Availability",
        type: "select",
        required: true,
        options: [
          { label: "In stock", value: "in_stock" },
          { label: "Low stock", value: "low_stock" },
          { label: "Out of stock", value: "out_of_stock" },
          { label: "Pre-order", value: "preorder" },
          { label: "Discontinued", value: "discontinued" }
        ]
      },
      { key: "shortDescription", label: "Short description", type: "textarea", required: true, helpText: "One or two sentences for product cards and the meta description." },
      { key: "description", label: "Description", type: "textarea", format: "rich-text", size: "long", helpText: "Full product description: materials, dimensions, care." },
      {
        key: "images",
        label: "Images",
        type: "image-gallery",
        bucket: "cms-assets",
        accept: "image/*",
        minItems: 1,
        maxItems: 8,
        helpText: "The first image is the product thumbnail."
      },
      { key: "productVideo", label: "Product video", type: "video", bucket: "cms-assets", accept: "video/*" },
      { key: "specSheet", label: "Spec sheet", type: "file", bucket: "cms-documents", accept: ".pdf,.doc,.docx", helpText: "Downloadable care guide or specification (PDF)." },
      { key: "weightGrams", label: "Weight (g)", type: "number", helpText: "Shipping weight in grams." },
      { key: "tags", label: "Tags", type: "text", helpText: "Comma-separated, e.g. handmade, gift, bestseller." },
      { key: "featured", label: "Featured", type: "boolean", helpText: "Show in the homepage and shop highlights." }
    ],
    listColumns: [
      { key: "title", label: "Name", width: "minmax(220px, 1.5fr)" },
      { key: "sku", label: "SKU", width: "130px" },
      { key: "category", label: "Category", width: "140px" },
      { key: "price", label: "Price", valueType: "currency", currencyField: "currency", width: "110px" },
      { key: "inventory", label: "Stock", valueType: "number", width: "90px" },
      { key: "availability", label: "Availability", width: "130px" },
      { key: "publishStatus", label: "Status", valueType: "status", width: "200px" },
      { key: "modifiedAt", label: "Modified", valueType: "datetime", width: "170px" }
    ]
  },
  {
    id: "product-categories",
    label: "Product categories",
    tableName: "product_categories",
    group: "Shop",
    titleField: "name",
    description: "Shop categories with listing pages at /shop/category/:slug. Products reference them by slug.",
    fields: [
      { key: "name", label: "Name", type: "text", required: true },
      { key: "slug", label: "Slug", type: "slug", required: true, urlPrefix: "threeacts.dev/shop/category/" },
      { key: "description", label: "Description", type: "textarea", helpText: "Intro copy for the category page and its meta description." },
      { key: "image", label: "Image", type: "image", bucket: "cms-assets", accept: "image/*" },
      { key: "sortOrder", label: "Sort order", type: "number", helpText: "Lower numbers appear first in the shop navigation." }
    ],
    listColumns: [
      { key: "name", label: "Name", width: "minmax(200px, 1.4fr)" },
      { key: "slug", label: "Slug", width: "minmax(160px, 1fr)" },
      { key: "sortOrder", label: "Order", valueType: "number", width: "90px" },
      { key: "publishStatus", label: "Status", valueType: "status", width: "200px" }
    ]
  },
  {
    id: "product-reviews",
    label: "Product reviews",
    tableName: "product_reviews",
    // Customer-submitted; moderated with the "approved" flag rather than a publish workflow.
    // An editor-added review reads apart from ones the site's review flow submits.
    createDefaults: { source: "manual" },
    mode: "data",
    group: "Shop",
    titleField: "title",
    description: "Customer reviews of products. Only approved reviews are shown on product pages.",
    fields: [
      { key: "title", label: "Title", type: "text", required: true },
      { key: "product", label: "Product", type: "text", required: true, reference: { collectionId: "products", valueField: "slug" }, helpText: "The product this review is about." },
      { key: "customerName", label: "Customer name", type: "text", required: true, helpText: "Display name, e.g. Nadia J." },
      { key: "customerEmail", label: "Customer email", type: "text", helpText: "The address the reviewer ordered with, if they have an order. Not shown on the site." },
      { key: "rating", label: "Rating", type: "select", required: true, options: ratingOptions },
      { key: "body", label: "Review", type: "textarea" },
      { key: "verifiedPurchase", label: "Verified purchase", type: "boolean" },
      { key: "approved", label: "Approved", type: "boolean", helpText: "Only approved reviews appear on the product page." },
      {
        key: "source",
        label: "Source",
        type: "select",
        options: [
          { label: "Submitted on site", value: "site" },
          { label: "Added by staff", value: "manual" }
        ]
      },
      { key: "submittedAt", label: "Submitted at", type: "datetime" }
    ],
    listColumns: [
      { key: "title", label: "Title", width: "minmax(200px, 1.4fr)" },
      { key: "product", label: "Product", width: "minmax(160px, 1fr)" },
      { key: "customerName", label: "Customer", width: "140px" },
      { key: "rating", label: "Rating", width: "120px" },
      { key: "approved", label: "Approved", valueType: "boolean", width: "100px" },
      { key: "submittedAt", label: "Submitted", valueType: "datetime", width: "170px" }
    ]
  },
  {
    id: "orders",
    label: "Orders",
    tableName: "orders",
    // Created by checkout; staff update status, tracking and notes — no publish workflow.
    sourceDescription: "Orders are created when a shopper checks out on the site.",
    mode: "data",
    recordSource: "site",
    group: "Shop",
    titleField: "orderNumber",
    description: "Storefront orders with fulfilment and payment status, totals and shipping destination.",
    fields: [
      { key: "orderNumber", label: "Order number", type: "text", required: true, unique: true, readOnly: true, helpText: "e.g. TA-10421." },
      { key: "customerEmail", label: "Customer email", type: "text", required: true, readOnly: true, helpText: "The address the order was placed with." },
      { key: "shopCustomerId", label: "Verified customer ID", type: "readonly", storageType: "uuid" },
      { key: "shopOwnershipRequired", label: "Requires verified customer", type: "boolean", readOnly: true },
      { key: "paymentAttemptId", label: "Verified payment attempt", type: "readonly", storageType: "uuid" },
      { key: "customerName", label: "Customer name", type: "text" },
      {
        key: "status",
        label: "Order status",
        type: "select",
        required: true,
        options: [
          { label: "Pending", value: "pending" },
          { label: "Paid", value: "paid" },
          { label: "Fulfilled", value: "fulfilled" },
          { label: "Shipped", value: "shipped" },
          { label: "Refunded", value: "refunded" },
          { label: "Cancelled", value: "cancelled" }
        ]
      },
      {
        key: "paymentStatus",
        label: "Payment status",
        type: "select",
        required: true,
        options: [
          { label: "Awaiting payment", value: "awaiting" },
          { label: "Authorized", value: "authorized" },
          { label: "Paid", value: "paid" },
          { label: "Partially refunded", value: "partially_refunded" },
          { label: "Refunded", value: "refunded" },
          { label: "Failed", value: "failed" }
        ]
      },
      {
        key: "paymentMethod",
        label: "Payment method",
        type: "select",
        readOnly: true,
        options: [
          { label: "Card", value: "card" },
          { label: "Instant EFT", value: "eft" },
          { label: "PayPal", value: "paypal" },
          { label: "Apple Pay", value: "apple_pay" },
          { label: "Gift card", value: "gift_card" }
        ]
      },
      { key: "itemCount", label: "Items", type: "number", readOnly: true, helpText: "Total units across all line items." },
      {
        key: "items",
        label: "Line items",
        type: "textarea",
        format: "json",
        readOnly: true,
        helpText: "What was ordered, as recorded at checkout."
      },
      { key: "subtotal", label: "Subtotal", type: "number", required: true, readOnly: true },
      { key: "discountTotal", label: "Discount", type: "number", readOnly: true },
      { key: "discountCode", label: "Discount code", type: "text", readOnly: true, helpText: "The code used at checkout, if there was one." },
      { key: "taxTotal", label: "Tax", type: "number", readOnly: true },
      { key: "shippingTotal", label: "Shipping", type: "number", readOnly: true },
      { key: "total", label: "Total", type: "number", required: true, readOnly: true, helpText: "Subtotal, less the discount, plus tax and shipping." },
      { key: "refundedTotal", label: "Amount refunded", type: "number", readOnly: true, helpText: "Refunds the payment provider has confirmed." },
      { key: "testPayment", label: "Test payment", type: "boolean", readOnly: true, helpText: "Paid in the provider’s test mode. No money was taken, and sales totals leave it out." },
      { key: "currency", label: "Currency", type: "select", required: true, readOnly: true, options: currencyOptions },
      { key: "placedAt", label: "Placed at", type: "datetime", required: true, readOnly: true },
      { key: "shippingCity", label: "Shipping city", type: "text" },
      { key: "shippingCountry", label: "Shipping country", type: "text", helpText: "ISO country code, e.g. ZA." },
      { key: "trackingNumber", label: "Tracking number", type: "text" },
      { key: "notes", label: "Internal notes", type: "textarea" },
      { key: "shippingName", label: "Shipping name", type: "text" },
      { key: "shippingAddress", label: "Shipping address", type: "textarea" },
      { key: "shippingPostalCode", label: "Shipping postal code", type: "text" },
      { key: "billingName", label: "Billing name", type: "text", readOnly: true },
      { key: "billingAddress", label: "Billing address", type: "textarea", readOnly: true },
      { key: "billingCity", label: "Billing city", type: "text", readOnly: true },
      { key: "billingPostalCode", label: "Billing postal code", type: "text", readOnly: true },
      { key: "billingCountry", label: "Billing country", type: "text", readOnly: true },
      { key: "customerPhone", label: "Customer phone", type: "text" }
    ],
    listColumns: [
      { key: "orderNumber", label: "Order", width: "120px" },
      { key: "customerEmail", label: "Customer", width: "minmax(220px, 1.4fr)" },
      {
        key: "status",
        label: "Status",
        valueType: "badge",
        tones: { pending: "pending", paid: "attention", fulfilled: "success", shipped: "success", refunded: "neutral", cancelled: "neutral" },
        width: "130px"
      },
      {
        key: "paymentStatus",
        label: "Payment",
        valueType: "badge",
        tones: { awaiting: "pending", authorized: "pending", paid: "success", partially_refunded: "attention", refunded: "neutral", failed: "danger" },
        width: "170px"
      },
      { key: "total", label: "Total", valueType: "currency", currencyField: "currency", width: "120px" },
      { key: "placedAt", label: "Placed", valueType: "datetime", width: "170px" }
    ]
  },
  {
    id: "customers",
    label: "Customers",
    tableName: "customers",
    // Shopper accounts synced from checkout — editable, no publish workflow.
    sourceDescription: "Customers appear when they sign up or check out on the site.",
    mode: "data",
    recordSource: "site",
    group: "Shop",
    titleField: "name",
    description: "Shopper accounts with contact details, marketing consent and order totals.",
    fields: [
      { key: "name", label: "Name", type: "text", required: true },
      { key: "email", label: "Email", type: "text", required: true, unique: true, readOnly: true },
      { key: "phone", label: "Phone", type: "text", helpText: "International format, e.g. +27 82 555 0142." },
      { key: "address", label: "Address", type: "textarea" },
      { key: "city", label: "City", type: "text" },
      { key: "postalCode", label: "Postal code", type: "text" },
      { key: "country", label: "Country", type: "text", helpText: "ISO country code, e.g. ZA." },
      { key: "marketingOptIn", label: "Marketing opt-in", type: "boolean", helpText: "Consented to marketing email." },
      { key: "totalOrders", label: "Total orders", type: "number", readOnly: true },
      { key: "lifetimeValue", label: "Lifetime value", type: "number", readOnly: true, helpText: "Sum of paid order totals, in the shop currency." },
      { key: "firstOrderAt", label: "First order at", type: "datetime", readOnly: true },
      { key: "lastOrderAt", label: "Last order at", type: "datetime", readOnly: true },
      { key: "notes", label: "Internal notes", type: "textarea" }
    ],
    listColumns: [
      { key: "name", label: "Name", width: "minmax(180px, 1.1fr)" },
      { key: "email", label: "Email", width: "minmax(220px, 1.4fr)" },
      { key: "country", label: "Country", width: "110px" },
      { key: "totalOrders", label: "Orders", valueType: "number", width: "90px" },
      { key: "lifetimeValue", label: "Lifetime value", valueType: "currency", width: "150px" },
      { key: "marketingOptIn", label: "Opt-in", valueType: "boolean", width: "90px" },
      { key: "lastOrderAt", label: "Last order", valueType: "datetime", width: "170px" }
    ]
  },
  {
    id: "discount-codes",
    label: "Discount codes",
    tableName: "discount_codes",
    // Operational config — editable, but no publish workflow.
    mode: "data",
    group: "Shop",
    titleField: "code",
    description: "Checkout discount codes with value, limits and an active window.",
    fields: [
      { key: "code", label: "Code", type: "text", required: true, unique: true, commerce: "discount-code", helpText: "Saved in uppercase without spaces at either end. Shoppers can use any case." },
      { key: "description", label: "Description", type: "text", helpText: "Internal note on the campaign this code belongs to." },
      {
        key: "discountType",
        label: "Discount type",
        type: "select",
        required: true,
        options: [
          { label: "Percentage", value: "percentage" },
          { label: "Fixed amount", value: "fixed_amount" },
          { label: "Free shipping", value: "free_shipping" }
        ]
      },
      { key: "amount", label: "Amount", type: "number", helpText: "Percent off for percentage codes, 0 for free shipping. A fixed amount comes off the subtotal before VAT." },
      { key: "minimumSubtotal", label: "Minimum subtotal", type: "number", helpText: "Cart subtotal required before the code applies. 0 for none." },
      { key: "usageLimit", label: "Usage limit", type: "number", helpText: "Total redemptions allowed. 0 for unlimited." },
      { key: "timesUsed", label: "Times used", type: "number" },
      { key: "startsAt", label: "Starts at", type: "datetime" },
      { key: "endsAt", label: "Ends at", type: "datetime", helpText: "Empty means the code never expires." },
      { key: "active", label: "Active", type: "boolean" }
    ],
    listColumns: [
      { key: "code", label: "Code", width: "minmax(160px, 1fr)" },
      { key: "discountType", label: "Type", width: "130px" },
      { key: "amount", label: "Amount", valueType: "discount-amount", width: "90px" },
      { key: "timesUsed", label: "Used", valueType: "usage", limitField: "usageLimit", width: "90px" },
      { key: "status", label: "Status", valueType: "discount-status", width: "120px" },
      { key: "endsAt", label: "Ends", valueType: "datetime", width: "150px", emptyLabel: "No end date", dateOnly: true }
    ]
  },

  // --- Site ------------------------------------------------------------------
  {
    id: "form-submissions",
    label: "Form Submissions",
    tableName: "form_submissions",
    // Submissions are created by the site, not editors — view, export, delete only.
    sourceDescription: "Submissions arrive from the site's forms.",
    mode: "readonly",
    // …but a backup can be imported into a form (Forms › Import).
    importable: true,
    group: "Site",
    titleField: "submittedBy",
    description: "Inbound contact, newsletter and inquiry form submissions from the site, with lead score, consent and attachments.",
    fields: [
      { key: "submittedBy", label: "Submitted by", type: "text", required: true },
      { key: "email", label: "Email", type: "text", required: true },
      { key: "message", label: "Message", type: "textarea" },
      {
        key: "form",
        label: "Form",
        type: "select",
        required: true,
        options: [
          { label: "Contact", value: "contact" },
          { label: "Newsletter", value: "newsletter" },
          { label: "Inquiry", value: "inquiry" }
        ]
      },
      { key: "company", label: "Company", type: "text", helpText: "Optional — filled by inquiry forms." },
      { key: "phone", label: "Phone", type: "text" },
      { key: "score", label: "Score", type: "number" },
      { key: "consent", label: "Legacy checkbox (purpose unconfirmed)", type: "boolean" },
      { key: "formRevision", label: "Form revision", type: "text" },
      { key: "replyConsent", label: "May store details to reply", type: "text" },
      { key: "marketingConsent", label: "Marketing consent", type: "text" },
      { key: "unread", label: "Unread", type: "readonly" },
      { key: "attachment", label: "Attachment", type: "asset", bucket: "cms-documents", accept: ".pdf,.png,.jpg,.jpeg" },
      { key: "briefName", label: "Private PDF", type: "readonly" },
      { key: "customFields", label: "Configured answers", type: "readonly" },
      { key: "submittedAt", label: "Submitted at", type: "datetime" },
      { key: "submissionId", label: "Submission ID", type: "readonly" }
    ],
    listColumns: [
      { key: "submittedBy", label: "Name", width: "minmax(180px, 1.2fr)" },
      { key: "email", label: "Email", width: "minmax(220px, 1.3fr)" },
      { key: "form", label: "Form", width: "120px" },
      { key: "score", label: "Score", valueType: "number", width: "80px" },
      { key: "createdAt", label: "Created", valueType: "datetime", width: "170px" }
    ]
  },
  {
    id: "media-library",
    label: "Media Library",
    tableName: "media_library",
    // Asset metadata — editable, but assets themselves have no publish workflow.
    mode: "data",
    group: "Site",
    settingsView: "media",
    titleField: "assetName",
    description: "Asset metadata for images, documents, licenses, and sensitive media.",
    fields: [
      { key: "assetName", label: "Asset name", type: "text", required: true },
      { key: "altText", label: "Alt text", type: "textarea" },
      {
        key: "license",
        label: "License",
        type: "select",
        options: [
          { label: "Owned", value: "owned" },
          { label: "Licensed", value: "licensed" },
          { label: "Creative Commons", value: "creative_commons" },
          { label: "Unknown", value: "unknown" }
        ]
      },
      { key: "width", label: "Width", type: "number" },
      { key: "height", label: "Height", type: "number" },
      { key: "sensitive", label: "Sensitive", type: "boolean" },
      { key: "file", label: "File", type: "asset", bucket: "cms-assets", accept: "image/*,video/*,application/pdf,text/csv,.pdf,.csv" },
      { key: "fileType", label: "File type", type: "text", helpText: "The file's media type, set on upload (image/jpeg, video/mp4…)." },
      { key: "fileSize", label: "File size", type: "number", helpText: "Bytes, set on upload." },
      { key: "previousFiles", label: "Previous files", type: "textarea", readOnly: true },
      { key: "uploadedAt", label: "Uploaded at", type: "datetime" },
      { key: "assetId", label: "Asset ID", type: "readonly" }
    ],
    listColumns: [
      { key: "assetName", label: "Name", width: "minmax(220px, 1.5fr)" },
      { key: "license", label: "License", width: "150px" },
      { key: "width", label: "Width", width: "90px" },
      { key: "height", label: "Height", width: "90px" },
      { key: "sensitive", label: "Sensitive", valueType: "boolean", width: "100px" },
      { key: "uploadedAt", label: "Uploaded", valueType: "datetime", width: "170px" }
    ]
  },
  {
    id: "redirect-rules",
    label: "Redirects",
    tableName: "redirect_rules",
    // Operational config — editable, but no publish workflow.
    createDefaults: { statusCode: "301" },
    mode: "data",
    group: "Site",
    titleField: "sourcePath",
    settingsView: "redirects",
    description: "Redirects with status codes, hit counts, and review notes.",
    fields: [
      { key: "sourcePath", label: "Source path", type: "slug", required: true },
      { key: "targetUrl", label: "Target URL", type: "text", required: true },
      { key: "notes", label: "Notes", type: "textarea" },
      {
        key: "statusCode",
        label: "Status code",
        type: "select",
        required: true,
        options: [
          { label: "301 Permanent", value: "301" },
          { label: "302 Temporary", value: "302" },
          { label: "307 Temporary", value: "307" },
          { label: "308 Permanent", value: "308" }
        ]
      },
      { key: "hits", label: "Hits", type: "number" },
      { key: "permanent", label: "Permanent", type: "boolean", computed: { kind: "permanent-redirect", from: "statusCode" }, helpText: "Follows the status code: 301 and 308 are permanent." },
      { key: "evidence", label: "Evidence", type: "asset", bucket: "cms-documents", accept: ".csv,.pdf,.png" },
      { key: "lastHitAt", label: "Last hit at", type: "datetime" },
      { key: "ruleId", label: "Rule ID", type: "readonly" }
    ],
    listColumns: [
      { key: "sourcePath", label: "Source", valueType: "path", width: "minmax(210px, 1.2fr)" },
      { key: "targetUrl", label: "Target", width: "minmax(260px, 1.6fr)" },
      // The code's label already says permanent or temporary, so there is no separate Permanent column.
      { key: "statusCode", label: "Code", width: "150px" },
      { key: "hits", label: "Hits", valueType: "number", width: "90px" },
      { key: "modifiedAt", label: "Modified", valueType: "datetime", width: "170px" }
    ]
  },
  {
    id: "site-settings",
    label: "Site settings",
    tableName: "site_settings",
    group: "Site",
    titleField: "siteName",
    // Exactly one record: sitewide defaults every page falls back to.
    singleton: true,
    settingsView: "site",
    createDefaults: { allowIndexing: true, allowStagingIndexing: false },
    description: "Sitewide SEO defaults, social metadata, and indexing. Only the published record reaches the site.",
    fields: [
      { key: "siteName", label: "Site name", type: "text", required: true },
      { key: "titleTemplate", label: "Title template", type: "text", helpText: "Use %s for the page title, e.g. %s | Three Acts." },
      {
        key: "defaultMetaDescription",
        label: "Default meta description",
        type: "textarea",
        helpText: "Used when a page has no meta description of its own."
      },
      {
        key: "defaultOgImage",
        label: "Default open graph image",
        type: "image",
        bucket: "cms-assets",
        accept: "image/*",
        altText: false,
        helpText: "Shared-link preview used when a page has no open graph image of its own."
      },
      {
        key: "favicon",
        label: "Favicon",
        type: "image",
        bucket: "cms-assets",
        accept: "image/png,image/svg+xml,image/x-icon",
        altText: false,
        helpText: "Shown in browser tabs and bookmarks. Click it to replace; a square image of 512 × 512 px or more works best."
      },
      {
        key: "analyticsProvider",
        label: "Provider",
        type: "select",
        options: [
          { label: "None", value: "none" },
          { label: "Plausible", value: "plausible" },
          { label: "Google Analytics 4", value: "ga4" },
          { label: "Fathom", value: "fathom" }
        ],
        helpText: "Where page views are sent. None turns tracking off."
      },
      { key: "analyticsId", label: "Site ID", type: "text", helpText: "The ID the provider gives this site." },
      { key: "analyticsPaused", label: "Pause analytics", type: "boolean", helpText: "Stop tracking after publishing. Keep the provider and ID for later." },
      { key: "analyticsConsent", label: "Open consent preferences on first visit", type: "boolean", helpText: "Show the footer choices expanded until a visitor decides. Tracking always requires permission. Visitors can withdraw it in the footer." },
      { key: "twitterHandle", label: "Twitter handle", type: "text", helpText: "e.g. @threeacts" },
      {
        key: "locale", label: "Locale", type: "text", format: "locale",
        helpText: "Sets the website language and how dates and prices appear. Use en_ZA or zh-Hant-TW. The currency stays the same."
      },
      {
        key: "faqLanguages", label: "Additional FAQ languages", type: "text", format: "locale-list",
        helpText: "Optional. List language codes in display order, such as fr, de. A language appears after its first published translation. Missing answers show the original with its language. Topic headings stay in the website’s language."
      },
      {
        key: "allowIndexing",
        label: "Allow search engine indexing",
        type: "boolean",
        helpText: "Turn off to add noindex to every page and omit the sitemap and llms.txt. Crawlers can still read the noindex instruction."
      },
      {
        key: "allowStagingIndexing",
        label: "Allow search engines to index the staging site",
        type: "boolean",
        helpText: "Off by default, so only the live site appears in search results. Preview builds are never indexed."
      },
      { key: "blockAiSearch", label: "Block AI search crawlers", type: "boolean", helpText: "Ask ChatGPT Search and Claude Search to skip this site in robots.txt. Other search engines keep their own settings." },
      { key: "blockAiTraining", label: "Block AI training crawlers", type: "boolean", helpText: "Disallow GPTBot, ClaudeBot and Google-Extended in robots.txt. Google-Extended also controls some Gemini uses." },
      { key: "hideLlmsTxt", label: "Disable llms.txt", type: "boolean", helpText: "Omit the public guide to indexable pages. This file helps AI tools discover content and does not enforce crawler access." },
      {
        key: "schemaMarkup",
        label: "Sitewide schema markup",
        type: "textarea",
        format: "json-ld",
        helpText: "JSON-LD object or array of objects (e.g. Organization, WebSite) merged into every page's structured data."
      }
    ],
    listColumns: [
      { key: "siteName", label: "Name", width: "minmax(220px, 1.5fr)" },
      { key: "publishStatus", label: "Status", valueType: "status", width: "200px" },
      { key: "modifiedAt", label: "Modified", valueType: "datetime", width: "170px" }
    ]
  },
  {
    id: "page-settings",
    label: "Page settings",
    tableName: "page_settings",
    group: "Site",
    titleField: "pageName",
    settingsView: "pages",
    description: "Search and sharing settings for static website routes. Empty meta fields use the website’s route defaults.",
    fields: [
      { key: "pageName", label: "Page name", type: "text", required: true },
      {
        key: "pagePath",
        label: "Page path",
        type: "text",
        required: true,
        unique: true,
        helpText: "Route path of the static page, e.g. /about."
      },
      {
        key: "metaTitle",
        label: "Meta title",
        type: "text",
        helpText: "Inserted into the site title template. Empty uses the search title, then this route’s default title."
      },
      {
        key: "metaDescription",
        label: "Meta description",
        type: "textarea",
        helpText: "Empty uses the search description, then this route’s default description."
      },
      {
        key: "canonicalUrl",
        label: "Canonical URL",
        type: "text",
        helpText: "Absolute URL or path. Empty uses the page path."
      },
      {
        key: "noindex",
        label: "Hide this page from search engines",
        type: "boolean",
        helpText: "Off by default. Also leaves the page out of the sitemap. Visitors can still open it."
      },
      { key: "ogTitle", label: "Open graph title", type: "text", helpText: "Empty falls back to the meta title." },
      {
        key: "ogDescription",
        label: "Open graph description",
        type: "textarea",
        helpText: "Empty falls back to the meta description."
      },
      {
        key: "ogImage",
        label: "Open graph image",
        type: "image",
        bucket: "cms-assets",
        accept: "image/*",
        altText: false,
        helpText: "Empty falls back to the search image, then the site's default open graph image."
      },
      { key: "searchTitle", label: "Search title", type: "text", helpText: "Used when the meta title is empty." },
      {
        key: "searchDescription",
        label: "Search description",
        type: "textarea",
        helpText: "Used when the meta description is empty."
      },
      {
        key: "searchImage",
        label: "Search image",
        type: "image",
        bucket: "cms-assets",
        accept: "image/*",
        altText: false,
        helpText: "Used when the open graph image is empty, before the site's default image."
      },
      {
        key: "schemaMarkup",
        label: "Schema markup",
        type: "textarea",
        format: "json-ld",
        helpText: "JSON-LD object or array of objects merged with the sitewide schema markup on this page."
      }
    ],
    listColumns: [
      { key: "pageName", label: "Name", width: "minmax(200px, 1.3fr)" },
      { key: "pagePath", label: "Path", width: "minmax(160px, 1fr)" },
      { key: "publishStatus", label: "Status", valueType: "status", width: "200px" },
      { key: "modifiedAt", label: "Modified", valueType: "datetime", width: "170px" }
    ]
  }
];

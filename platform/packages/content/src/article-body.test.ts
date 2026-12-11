import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { seedCollections } from "@three-acts/cms-schema/seed";
import {
  bodyToPlainText,
  buildInline,
  flattenInline,
  isExternalHref,
  isSafeHref,
  normalizeArticleBody,
  parseArticleBody,
  serializeArticleBody,
  type ArticleBodyBlock,
  type ArticleInline,
  type ArticleTextRun
} from "./article-body.ts";

// --- The previous format, kept verbatim as the golden reference --------------------

type OldBlock = { type: "h2"; text: string } | { type: "ul"; items: string[] } | { type: "p"; lines: string[] };
type OldToken = { type: "text"; text: string } | { type: "link"; text: string; href: string; external: boolean };

function oldParseArticleBody(body: string): OldBlock[] {
  const blocks: OldBlock[] = [];
  let paragraph: string[] = [];
  let list: string[] = [];

  const flushParagraph = () => {
    if (paragraph.length) {
      blocks.push({ type: "p", lines: paragraph });
      paragraph = [];
    }
  };
  const flushList = () => {
    if (list.length) {
      blocks.push({ type: "ul", items: list });
      list = [];
    }
  };

  for (const raw of body.split("\n")) {
    const line = raw.trim();
    if (!line) {
      flushParagraph();
      flushList();
    } else if (line.startsWith("## ")) {
      flushParagraph();
      flushList();
      blocks.push({ type: "h2", text: line.slice(3).trim() });
    } else if (line.startsWith("- ")) {
      flushParagraph();
      list.push(line.slice(2).trim());
    } else {
      flushList();
      paragraph.push(line);
    }
  }
  flushParagraph();
  flushList();
  return blocks;
}

function oldTokenizeArticleLinks(text: string): OldToken[] {
  const pattern = /(https?:\/\/[^\s)]+)|(\/(?:shop|blog)\/[a-zA-Z0-9\-/_]+)/g;
  const tokens: OldToken[] = [];
  let lastIndex = 0;

  for (const match of text.matchAll(pattern)) {
    const index = match.index;
    if (index > lastIndex) tokens.push({ type: "text", text: text.slice(lastIndex, index) });
    const href = match[0];
    tokens.push({ type: "link", text: href, href, external: href.startsWith("http") });
    lastIndex = index + href.length;
  }
  if (lastIndex < text.length) tokens.push({ type: "text", text: text.slice(lastIndex) });
  return tokens;
}

// --- Comparable renderings -------------------------------------------------------

type Segment = { kind: "text"; text: string } | { kind: "link"; text: string; href: string };
type Rendered = { type: string; lines: Segment[][] };

function mergeSegments(segments: Segment[]): Segment[] {
  const merged: Segment[] = [];
  for (const segment of segments) {
    const last = merged[merged.length - 1];
    if (segment.kind === "text" && last?.kind === "text") merged[merged.length - 1] = { kind: "text", text: last.text + segment.text };
    else if (segment.kind === "text" && !segment.text) continue;
    else merged.push(segment);
  }
  return merged;
}

/** The old renderer, with the one allowed difference applied: links inside backtick spans stay text (they become code). */
function renderOld(body: string): Rendered[] {
  const line = (text: string): Segment[] => {
    let insideBackticks = false;
    const segments: Segment[] = [];
    for (const token of oldTokenizeArticleLinks(text)) {
      if (token.type === "link" && !insideBackticks) {
        segments.push({ kind: "link", text: token.text, href: token.href });
        continue;
      }
      segments.push({ kind: "text", text: token.text });
      if ((token.text.match(/`/g) ?? []).length % 2 === 1) insideBackticks = !insideBackticks;
    }
    return mergeSegments(segments);
  };
  return oldParseArticleBody(body).map((block) => {
    if (block.type === "h2") return { type: "h2", lines: [line(block.text)] };
    if (block.type === "ul") return { type: "ul", lines: block.items.map(line) };
    return { type: "p", lines: block.lines.map(line) };
  });
}

/** The new renderer's structure. Code renders between backticks; any other formatting fails the comparison. */
function renderNew(body: string): Rendered[] {
  const inline = (nodes: ArticleInline[]): Segment[][] => {
    const lines: Segment[][] = [[]];
    const walk = (items: ArticleInline[], href?: string) => {
      for (const node of items) {
        const current = lines[lines.length - 1];
        if (node.type === "br") lines.push([]);
        else if (node.type === "text") current.push(href ? { kind: "link", text: node.text, href } : { kind: "text", text: node.text });
        else if (node.type === "code") current.push({ kind: "text", text: `\`${node.text}\`` });
        else if (node.type === "link") walk(node.children, node.href);
        else current.push({ kind: "text", text: `<${node.type}>` });
      }
    };
    walk(nodes);
    return lines.map(mergeSegments);
  };
  return parseArticleBody(body).map((block) => {
    if (block.type === "ul" || block.type === "ol") return { type: block.type, lines: block.items.flatMap(inline) };
    if (block.type === "quote") return { type: "quote", lines: block.paragraphs.flatMap(inline) };
    return { type: block.type, lines: inline(block.children) };
  });
}

const textContent = (rendered: Rendered[]) => rendered.map((block) => block.lines.map((line) => line.map((segment) => segment.text).join("")).join("\n")).join("\n\n");

const RICH_TEXT_SEEDS = [
  ["articles", "body"],
  ["faqs", "answer"],
  ["products", "description"]
] as const;

function seedValues(collection: string, field: string): string[] {
  const records = (seedCollections as Record<string, Array<{ values: Record<string, unknown> }>>)[collection];
  return records.map((record) => record.values[field]).filter((value): value is string => typeof value === "string");
}

// --- Deterministic generators ----------------------------------------------------

function random(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return state / 0x7fffffff;
  };
}

const STRING_TOKENS = ["*", "*", "**", "`", "``", "[", "]", "(", ")", "\\", " ", " ", "a", "b", "#", "## ", "### ", "- ", "> ", ">", "1. ", ".", "\n", "\n\n", "_", "/", "h", "https://x.y", "/shop/a", "/blog/b-c", ":", "https:", "](", "](/x)", "](javascript:x)", "](https://q.r)", "<script>", "\t", "é", "😀"];
const RUN_TEXTS = ["a", "b c", " ", "  x ", "*", "`", "``", "[", "]", "\\", "/shop/x", "https://x.y", "https:", "##", "- ", "1. ", "> ", ")", "_", "word", "two words", " lead", "trail ", "<script>", "é😀"];
const RUN_HREFS = ["/shop/x", "https://x.y", "mailto:a@b.c", "/a(b)", "/blog/q", "javascript:x", "https://x.y/a b"];

function randomBlocks(next: () => number): ArticleBodyBlock[] {
  const pick = <T,>(items: readonly T[]) => items[Math.floor(next() * items.length)];
  const randomInline = () => {
    const runs: ArticleTextRun[] = [];
    const count = 1 + Math.floor(next() * 8);
    for (let index = 0; index < count; index += 1) {
      if (next() < 0.1) {
        runs.push({ type: "br" });
        continue;
      }
      runs.push({
        type: "text",
        text: pick(RUN_TEXTS),
        marks: {
          ...(next() < 0.4 ? { strong: true as const } : {}),
          ...(next() < 0.4 ? { em: true as const } : {}),
          ...(next() < 0.2 ? { code: true as const } : {}),
          ...(next() < 0.25 ? { href: pick(RUN_HREFS) } : {})
        }
      });
    }
    return buildInline(runs);
  };

  return Array.from({ length: 1 + Math.floor(next() * 3) }, (): ArticleBodyBlock => {
    const kind = pick(["p", "h2", "h3", "ul", "ol", "quote"] as const);
    if (kind === "ul" || kind === "ol") return { type: kind, items: [randomInline(), randomInline()] };
    if (kind === "quote") return { type: "quote", paragraphs: [randomInline(), randomInline()] };
    return { type: kind, children: randomInline() };
  });
}

const text = (value: string): ArticleInline => ({ type: "text", text: value });
const paragraph = (...children: ArticleInline[]): ArticleBodyBlock => ({ type: "p", children });

// --- Tests -----------------------------------------------------------------------

describe("article body format: blocks", () => {
  it("keeps the original blocks: paragraphs with hard breaks, h2 and bulleted lists", () => {
    assert.deepEqual(parseArticleBody("First line\nsecond line\n\n## Brewing\n- Grind\n- Pour\n\nEnjoy."), [
      { type: "p", children: [text("First line"), { type: "br" }, text("second line")] },
      { type: "h2", children: [text("Brewing")] },
      { type: "ul", items: [[text("Grind")], [text("Pour")]] },
      paragraph(text("Enjoy."))
    ]);
    assert.deepEqual(parseArticleBody("\n\n"), []);
    assert.deepEqual(parseArticleBody(""), []);
  });

  it("adds h3, numbered lists and quotes with paragraphs", () => {
    assert.deepEqual(parseArticleBody("### Method\n1. Weigh\n12. Grind\n\n> First line\n> second\n>\n> Next paragraph"), [
      { type: "h3", children: [text("Method")] },
      { type: "ol", items: [[text("Weigh")], [text("Grind")]] },
      { type: "quote", paragraphs: [[text("First line"), { type: "br" }, text("second")], [text("Next paragraph")]] }
    ]);
  });

  it("ends a list or quote at the first ordinary line, as before", () => {
    assert.deepEqual(parseArticleBody("- a\nb\n> c\nd"), [
      { type: "ul", items: [[text("a")]] },
      paragraph(text("b")),
      { type: "quote", paragraphs: [[text("c")]] },
      paragraph(text("d"))
    ]);
  });

  it("treats a hard break as first class and round-trips it exactly", () => {
    const body = "Line one\nLine two\nLine three";
    assert.equal(serializeArticleBody(parseArticleBody(body)), body);
  });

  it("keeps unsupported Markdown and HTML literal", () => {
    assert.deepEqual(parseArticleBody("<script>alert(1)</script>\n# title\n#### deep\n* star item\n1) paren\n>no space"), [
      paragraph(
        text("<script>alert(1)</script>"),
        { type: "br" },
        text("# title"),
        { type: "br" },
        text("#### deep"),
        { type: "br" },
        text("* star item"),
        { type: "br" },
        text("1) paren"),
        { type: "br" },
        text(">no space")
      )
    ]);
  });
});

describe("article body format: inline", () => {
  it("parses nestable strong, emphasis, code and links", () => {
    assert.deepEqual(parseArticleBody("**bold *both* bold** and *em* a**b**c `x*y` [**go**](/shop/kit)"), [
      paragraph(
        { type: "strong", children: [text("bold "), { type: "em", children: [text("both")] }, text(" bold")] },
        text(" and "),
        { type: "em", children: [text("em")] },
        text(" a"),
        { type: "strong", children: [text("b")] },
        text("c "),
        { type: "code", text: "x*y" },
        text(" "),
        { type: "link", href: "/shop/kit", children: [{ type: "strong", children: [text("go")] }] }
      )
    ]);
  });

  it("keeps underscores literal, so identifiers never turn italic", () => {
    const body = "Status is queued_to_publish or not_published, _not_ italic.";
    assert.deepEqual(parseArticleBody(body), [paragraph(text(body))]);
    assert.equal(serializeArticleBody(parseArticleBody(body)), body);
  });

  it("keeps a lone asterisk literal", () => {
    assert.deepEqual(parseArticleBody("no client:* directive, 5 * 3"), [paragraph(text("no client:* directive, 5 * 3"))]);
  });

  it("supports longer code fences for code containing backticks", () => {
    assert.deepEqual(parseArticleBody("``a`b`` and ` `` `"), [paragraph({ type: "code", text: "a`b" }, text(" and "), { type: "code", text: "``" })]);
    const blocks = [paragraph({ type: "code", text: "`tick`" })];
    assert.deepEqual(parseArticleBody(serializeArticleBody(blocks)), blocks);
  });

  it("keeps the bare autolinks and writes links whose text is the href back as bare URLs", () => {
    const body = "See /shop/coffee and https://example.com/a_b (javascript:alert(1)).";
    assert.deepEqual(parseArticleBody(body), [
      paragraph(
        text("See "),
        { type: "link", href: "/shop/coffee", children: [text("/shop/coffee")] },
        text(" and "),
        { type: "link", href: "https://example.com/a_b", children: [text("https://example.com/a_b")] },
        text(" (javascript:alert(1)).")
      )
    ]);
    assert.equal(serializeArticleBody(parseArticleBody(body)), body);
    assert.equal(serializeArticleBody([paragraph({ type: "link", href: "https://x.com", children: [text("https://x.com")] })]), "https://x.com");
  });

  it("uses the bracket form when a bare URL would swallow what follows", () => {
    const blocks = [paragraph({ type: "link", href: "https://x.com", children: [text("https://x.com")] }, text("!"))];
    assert.equal(serializeArticleBody(blocks), "[https://x.com](https://x.com)!");
    assert.deepEqual(parseArticleBody(serializeArticleBody(blocks)), blocks);
  });

  it("parses backslash escapes for every syntax character", () => {
    assert.deepEqual(parseArticleBody("\\*a\\* \\`b\\` \\[c\\](d) \\\\ \\## C:\\Users"), [paragraph(text("*a* `b` [c](d) \\ ## C:\\Users"))]);
  });
});

describe("article body format: escaping", () => {
  const roundTrip = (value: string) => {
    const blocks = [paragraph(text(value))];
    const stored = serializeArticleBody(blocks);
    assert.deepEqual(parseArticleBody(stored), blocks, `${JSON.stringify(value)} stored as ${JSON.stringify(stored)}`);
    return stored;
  };

  it("escapes asterisks, backticks and brackets so text never becomes syntax", () => {
    assert.equal(roundTrip("*not em* and **not strong**"), "\\*not em\\* and \\*\\*not strong\\*\\*");
    assert.equal(roundTrip("a `tick` and [x](/y)"), "a \\`tick\\` and \\[x\\](/y)");
  });

  it("leaves underscores and HTML alone — they are never syntax", () => {
    assert.equal(roundTrip("queued_to_publish __init__"), "queued_to_publish __init__");
    assert.equal(roundTrip("<script>alert(1)</script>"), "<script>alert(1)</script>");
  });

  it("escapes block markers at the start of a paragraph line", () => {
    assert.equal(roundTrip("## not a heading"), "\\## not a heading");
    assert.equal(roundTrip("### not a heading"), "\\### not a heading");
    assert.equal(roundTrip("- not a list"), "\\- not a list");
    assert.equal(roundTrip("1. not a list"), "1\\. not a list");
    assert.equal(roundTrip("> not a quote"), "\\> not a quote");
    assert.equal(roundTrip(">"), "\\>");
    const lines = [paragraph(text("intro"), { type: "br" }, text("- dash"), { type: "br" }, text("## hash"))];
    assert.deepEqual(parseArticleBody(serializeArticleBody(lines)), lines);
  });

  it("escapes plain URLs and shop paths that are not links", () => {
    assert.equal(roundTrip("https://example.com"), "https\\://example.com");
    assert.equal(roundTrip("/shop/kit"), "\\/shop/kit");
  });

  it("escapes backslashes only where they would escape something", () => {
    assert.equal(roundTrip("C:\\Users\\x"), "C:\\Users\\x");
    assert.equal(roundTrip("end\\"), "end\\\\");
    assert.equal(roundTrip("a\\*"), "a\\\\\\*");
  });

  it("never emits HTML: every character of a stored body is the text or Markdown syntax", () => {
    const blocks = [paragraph(text("<img src=x onerror=alert(1)>"), { type: "strong", children: [text("<b>")] })];
    const stored = serializeArticleBody(blocks);
    assert.equal(stored, "<img src=x onerror=alert(1)>**<b>**");
    assert.deepEqual(parseArticleBody(stored), blocks);
  });
});

describe("article body format: link safety", () => {
  it("allows only http, https, mailto and single-slash site paths", () => {
    for (const href of ["https://example.com", "http://example.com/a?b=c#d", "HTTPS://EXAMPLE.COM", "mailto:hello@example.com", "/shop/kit", "/", "/blog/a(b)"]) {
      assert.equal(isSafeHref(href), true, href);
    }
    for (const href of [
      "javascript:alert(1)",
      "JavaScript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "//evil.example",
      "/\\evil.example",
      "java\tscript:alert(1)",
      " https://example.com",
      "https://example.com/a b",
      "java\u0000script:alert(1)",
      "https://exa\u200bmple.com",
      "\u202ehttps://example.com",
      "relative/path",
      "#anchor",
      "?q=1",
      "ftp://example.com",
      "https://",
      "mailto:",
      ""
    ]) {
      assert.equal(isSafeHref(href), false, JSON.stringify(href));
    }
  });

  it("renders unsafe links as their plain text, at parse and at serialize", () => {
    assert.deepEqual(parseArticleBody("[click](javascript:alert(1)) [x](//evil.example) [y](data:text/html,hi)"), [paragraph(text("click x y"))]);
    assert.equal(serializeArticleBody([paragraph({ type: "link", href: "javascript:alert(1)", children: [text("click")] })]), "click");
  });

  it("marks only absolute web links as external", () => {
    assert.equal(isExternalHref("https://example.com"), true);
    assert.equal(isExternalHref("/shop/kit"), false);
    assert.equal(isExternalHref("mailto:a@b.c"), false);
  });
});

describe("article body format: canonical round trip", () => {
  it("is idempotent and stable for random syntax-heavy strings", () => {
    const next = random(20261106);
    const pick = () => STRING_TOKENS[Math.floor(next() * STRING_TOKENS.length)];
    for (let index = 0; index < 4000; index += 1) {
      const body = Array.from({ length: 1 + Math.floor(next() * 14) }, pick).join("");
      const parsed = parseArticleBody(body);
      const stored = serializeArticleBody(parsed);
      assert.deepEqual(parseArticleBody(stored), parsed, `parse(serialize(parse(${JSON.stringify(body)})))`);
      assert.equal(serializeArticleBody(parseArticleBody(stored)), stored, `serialize is idempotent for ${JSON.stringify(body)}`);
    }
  });

  it("reads back exactly the canonical form of any AST (what the editor produces)", () => {
    const next = random(7);
    for (let index = 0; index < 4000; index += 1) {
      const blocks = randomBlocks(next);
      const stored = serializeArticleBody(blocks);
      assert.deepEqual(parseArticleBody(stored), normalizeArticleBody(blocks), `stored as ${JSON.stringify(stored)}`);
    }
  });

  it("only normalizes what is documented: whitespace formatting, empty nodes, breaks in headings", () => {
    const blocks: ArticleBodyBlock[] = [
      { type: "h2", children: [text("A"), { type: "br" }, text("B")] },
      paragraph({ type: "strong", children: [text("bold ")] }, text("plain")),
      { type: "ul", items: [[], [text(" item ")]] },
      paragraph()
    ];
    assert.deepEqual(normalizeArticleBody(blocks), [
      { type: "h2", children: [text("A B")] },
      paragraph({ type: "strong", children: [text("bold")] }, text(" plain")),
      { type: "ul", items: [[text("item")]] }
    ]);
    assert.equal(serializeArticleBody(blocks), "## A B\n\n**bold** plain\n\n- item");
  });

  it("flattens and rebuilds inline content without loss", () => {
    const inline = parseArticleBody("**a *b* [c `d`](/shop/e)** f")[0];
    assert.equal(inline.type, "p");
    if (inline.type === "p") assert.deepEqual(buildInline(flattenInline(inline.children)), inline.children);
  });
});

describe("article body format: golden corpus", () => {
  for (const [collection, field] of RICH_TEXT_SEEDS) {
    it(`renders every seeded ${collection}.${field} like the previous format (backtick spans become code)`, () => {
      const values = seedValues(collection, field);
      assert.ok(values.length > 0, `no seed values for ${collection}.${field}`);
      for (const value of values) {
        const oldRendering = renderOld(value);
        const newRendering = renderNew(value);
        assert.deepEqual(newRendering, oldRendering, value.slice(0, 80));
        assert.equal(textContent(newRendering), textContent(oldRendering));
        // Opening a seed in the editor and saving it unchanged must keep its meaning.
        assert.deepEqual(parseArticleBody(serializeArticleBody(parseArticleBody(value))), parseArticleBody(value));
      }
    });
  }

  it("exercises the code allowance on real seed content", () => {
    const withCode = RICH_TEXT_SEEDS.flatMap(([collection, field]) => seedValues(collection, field)).filter((value) => parseArticleBody(value).some((block) => JSON.stringify(block).includes('"type":"code"')));
    assert.ok(withCode.length > 0);
  });
});

describe("article body format: plain text", () => {
  it("strips formatting and keeps line structure for plain-text consumers", () => {
    assert.equal(bodyToPlainText("## Title\n\n**Bold** and [a link](/shop/x) with `code`\nnext line\n\n- one\n- two\n\n> quoted"), "Title\n\nBold and a link with code\nnext line\n\none\ntwo\n\nquoted");
    assert.equal(bodyToPlainText(""), "");
    assert.equal(bodyToPlainText("[x](javascript:alert(1)) <b>"), "x <b>");
  });
});

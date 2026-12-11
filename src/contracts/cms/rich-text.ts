/**
 * The stored format of `format: "rich-text"` Collection Fields: a small,
 * documented Markdown subset with no HTML. It lives in the schema package
 * because it is part of the field contract — the API (reading time), the CMS
 * editor and the public site (`@three-acts/content` re-exports it) all read
 * the same parser.
 */
/**
 * The long-form body format shared by the public site (`Prose`), the CMS
 * preview and the CMS rich-text editor: a small, safe Markdown subset.
 * `parseArticleBody` turns stored text into an AST; `serializeArticleBody`
 * turns an AST back into canonical stored text.
 *
 * Blocks. Every line is trimmed; a blank line ends the current block.
 * - `## ` heading level 2, `### ` heading level 3 (one line each).
 * - `- ` bulleted and `1. ` (any number) numbered list items; consecutive
 *   item lines form one list. Items are single-line.
 * - `> ` quote lines; consecutive quote lines form one quote, and a bare `>`
 *   line separates paragraphs inside it.
 * - Anything else is a paragraph. A single newline inside a paragraph (or a
 *   quote paragraph) is a hard line break.
 *
 * Inline (within one line; nestable):
 * - `**strong**` and `*emphasis*` — asterisks only. `_` is always literal,
 *   so identifiers like `queued_to_publish` never turn italic.
 * - `` `code` `` — contents are literal. A longer backtick fence (` `` ` ``)
 *   holds code that contains a backtick.
 * - `[text](href)`, plus bare `http(s)://…` URLs and `/shop/…`, `/blog/…`
 *   paths, which link themselves.
 * - A backslash before any ASCII punctuation character makes it literal.
 *
 * Safety. HTML is never interpreted: `<script>` is text. A link renders only
 * when `isSafeHref` accepts its href (http, https, mailto, or a site path
 * starting with a single `/`); any other link renders as its plain text.
 *
 * Canonical form. Formatting on whitespace is not significant (a bold space
 * looks like any other space), and a link whose text equals its href is
 * written as a bare URL when that reads back identically. Serialization is
 * verified against the parser line by line, so `parse(serialize(ast))`
 * always equals the canonical form of `ast`.
 */

// --- AST -----------------------------------------------------------------------

export type ArticleInline =
  | { type: "text"; text: string }
  | { type: "strong"; children: ArticleInline[] }
  | { type: "em"; children: ArticleInline[] }
  | { type: "code"; text: string }
  | { type: "link"; href: string; children: ArticleInline[] }
  | { type: "br" };

export type ArticleBodyBlock =
  | { type: "h2"; children: ArticleInline[] }
  | { type: "h3"; children: ArticleInline[] }
  | { type: "p"; children: ArticleInline[] }
  | { type: "ul"; items: ArticleInline[][] }
  | { type: "ol"; items: ArticleInline[][] }
  | { type: "quote"; paragraphs: ArticleInline[][] };

/** Formatting carried by a run of text — the flat shape editors work in. */
export type ArticleMarks = { strong?: true; em?: true; code?: true; href?: string };

/** Flat inline content: text with a set of marks, or a hard line break. */
export type ArticleTextRun = { type: "text"; text: string; marks: ArticleMarks } | { type: "br" };

// --- Character classes and link safety -----------------------------------------

const PUNCTUATION = /^[!-/:-@[-`{-~]$/;
const WHITESPACE = /^\s$/u;

function isPunctuation(char: string | undefined): boolean {
  return char !== undefined && PUNCTUATION.test(char);
}

function isWhitespace(char: string | undefined): boolean {
  return char !== undefined && WHITESPACE.test(char);
}

/** C0/C1 controls, soft hyphen, zero-width, line/paragraph separators and bidi controls (code point ranges). */
const INVISIBLE_RANGES: ReadonlyArray<readonly [number, number]> = [[0x00, 0x1f], [0x7f, 0x9f], [0xad, 0xad], [0x200b, 0x200f], [0x2028, 0x202f], [0x2060, 0x206f], [0xfeff, 0xfeff]];

function hasUnsafeHrefCharacter(href: string): boolean {
  for (const char of href) {
    const code = char.codePointAt(0) ?? 0;
    if (char === "\\" || isWhitespace(char) || INVISIBLE_RANGES.some(([from, to]) => code >= from && code <= to)) {
      return true;
    }
  }
  return false;
}

/**
 * Link allowlist used at paste, at set-link and by every renderer:
 * `http:`, `https:`, `mailto:`, or a site-relative path starting with a
 * single `/`. Everything else — `javascript:`, `data:`, `vbscript:`,
 * protocol-relative `//`, relative paths, and any whitespace or control
 * character obfuscation — is rejected.
 */
export function isSafeHref(href: string): boolean {
  if (typeof href !== "string" || href.length === 0 || hasUnsafeHrefCharacter(href)) {
    return false;
  }

  if (href.startsWith("/")) {
    return !href.startsWith("//");
  }

  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(href)?.[1]?.toLowerCase();

  if (scheme === "mailto") {
    return href.length > "mailto:".length;
  }

  if (scheme === "http" || scheme === "https") {
    try {
      const url = new URL(href);
      return (url.protocol === "http:" || url.protocol === "https:") && url.hostname.length > 0;
    } catch {
      return false;
    }
  }

  return false;
}

/** Absolute web links open in a new tab; site paths and `mailto:` do not. */
export function isExternalHref(href: string): boolean {
  return /^https?:/i.test(href);
}

// --- Inline parsing --------------------------------------------------------------

const URL_AUTOLINK = /https?:\/\/[^\s)]+/y;
const PATH_AUTOLINK = /\/(?:shop|blog)\/[a-zA-Z0-9\-/_]+/y;

/** The bare URL or site path starting at `index`, exactly as the original journal format autolinked it. */
function matchAutolink(source: string, index: number): string | null {
  const pattern = source[index] === "h" ? URL_AUTOLINK : source[index] === "/" ? PATH_AUTOLINK : null;

  if (!pattern) {
    return null;
  }

  pattern.lastIndex = index;
  return pattern.exec(source)?.[0] ?? null;
}

function runLength(source: string, index: number, char: string): number {
  let end = index;
  while (source[end] === char) end += 1;
  return end - index;
}

/** A code span opened by the backtick run at `index`, closed by the next run of exactly the same length. */
function readCodeSpan(source: string, index: number): { text: string; end: number } | null {
  const fence = runLength(source, index, "`");
  let cursor = index + fence;

  while (cursor < source.length) {
    if (source[cursor] !== "`") {
      cursor += 1;
      continue;
    }

    const length = runLength(source, cursor, "`");
    if (length === fence) {
      let text = source.slice(index + fence, cursor);
      if (text.length >= 2 && text.startsWith(" ") && text.endsWith(" ") && /[^ ]/.test(text)) {
        text = text.slice(1, -1);
      }
      return { text, end: cursor + length };
    }
    cursor += length;
  }

  return null;
}

/** `[text](href)` starting at `index`. Text may not contain an unescaped `[`; href has no whitespace. */
function readLink(source: string, index: number): { text: string; href: string; end: number } | null {
  let cursor = index + 1;

  while (cursor < source.length) {
    const char = source[cursor];
    if (char === "\\" && isPunctuation(source[cursor + 1])) {
      cursor += 2;
    } else if (char === "`") {
      cursor = readCodeSpan(source, cursor)?.end ?? cursor + runLength(source, cursor, "`");
    } else if (char === "[") {
      return null;
    } else if (char === "]") {
      break;
    } else {
      cursor += 1;
    }
  }

  if (source[cursor] !== "]" || source[cursor + 1] !== "(") {
    return null;
  }

  const text = source.slice(index + 1, cursor);
  let href = "";
  let depth = 0;
  cursor += 2;

  while (cursor < source.length) {
    const char = source[cursor];
    if (char === "\\" && isPunctuation(source[cursor + 1])) {
      href += source[cursor + 1];
      cursor += 2;
      continue;
    }
    if (isWhitespace(char)) {
      return null;
    }
    if (char === "(") {
      depth += 1;
    } else if (char === ")") {
      if (depth === 0) break;
      depth -= 1;
    }
    href += char;
    cursor += 1;
  }

  if (source[cursor] !== ")" || !text || !href) {
    return null;
  }

  return { text, href, end: cursor + 1 };
}

type DelimiterKind = "strong" | "em" | "both";
type Frame = { kind: DelimiterKind | "root"; children: ArticleInline[] };

const DELIMITER: Record<DelimiterKind, string> = { strong: "**", em: "*", both: "***" };
const DELIMITER_LENGTH: Record<DelimiterKind, number> = { strong: 2, em: 1, both: 3 };

/**
 * How a run of `count` asterisks changes the open-delimiter stack. Closing
 * comes first and only ever closes the innermost frame (a "both" frame can be
 * closed partly: `*` ends its emphasis, `**` its strong); what is left opens
 * a new frame when the run can open. Shared by the parser and the serializer
 * so they can never disagree about what a run means.
 */
function interpretRun(stack: DelimiterKind[], count: number, canClose: boolean, canOpen: boolean): { closes: Array<DelimiterKind | "both-em" | "both-strong">; opens: DelimiterKind | null; literal: number; literalBefore: number } {
  let remaining = count;
  const closes: Array<DelimiterKind | "both-em" | "both-strong"> = [];

  if (canClose) {
    while (remaining > 0 && stack.length > 0) {
      const top = stack[stack.length - 1];
      if (top === "both") {
        if (remaining >= 3) {
          stack.pop();
          closes.push("both");
          remaining -= 3;
        } else if (remaining === 2) {
          stack[stack.length - 1] = "em";
          closes.push("both-strong");
          remaining = 0;
        } else {
          stack[stack.length - 1] = "strong";
          closes.push("both-em");
          remaining = 0;
        }
        continue;
      }
      if (remaining < DELIMITER_LENGTH[top]) break;
      stack.pop();
      closes.push(top);
      remaining -= DELIMITER_LENGTH[top];
    }
  }

  let opens: DelimiterKind | null = null;
  let literalBefore = 0;
  if (canOpen && remaining > 0) {
    literalBefore = Math.max(0, remaining - 3);
    const opening = remaining - literalBefore;
    opens = opening === 3 ? "both" : opening === 2 ? "strong" : "em";
    stack.push(opens);
    remaining = 0;
  }

  return { closes, opens, literal: remaining, literalBefore };
}

function appendText(children: ArticleInline[], text: string) {
  const last = children[children.length - 1];
  if (last?.type === "text") {
    children[children.length - 1] = { type: "text", text: last.text + text };
  } else {
    children.push({ type: "text", text });
  }
}

/** Parses one line (or one link's text) into a raw, not yet canonical, inline tree. */
function parseInlineTree(source: string, allowLinks: boolean): ArticleInline[] {
  const frames: Frame[] = [{ kind: "root", children: [] }];
  const top = () => frames[frames.length - 1];
  let index = 0;

  while (index < source.length) {
    const char = source[index];

    if (char === "\\" && isPunctuation(source[index + 1])) {
      appendText(top().children, source[index + 1]);
      index += 2;
      continue;
    }

    if (char === "`") {
      const span = readCodeSpan(source, index);
      if (span) {
        top().children.push({ type: "code", text: span.text });
        index = span.end;
      } else {
        const length = runLength(source, index, "`");
        appendText(top().children, "`".repeat(length));
        index += length;
      }
      continue;
    }

    if (char === "*") {
      const length = runLength(source, index, "*");
      const canClose = index > 0 && !isWhitespace(source[index - 1]);
      const canOpen = index + length < source.length && !isWhitespace(source[index + length]);
      const stack = frames.slice(1).map((frame) => frame.kind as DelimiterKind);
      const result = interpretRun(stack, length, canClose, canOpen);

      for (const close of result.closes) {
        const frame = top();
        if (close === "both-em") {
          frame.children = [{ type: "em", children: frame.children }];
          frame.kind = "strong";
        } else if (close === "both-strong") {
          frame.children = [{ type: "strong", children: frame.children }];
          frame.kind = "em";
        } else {
          frames.pop();
          const node: ArticleInline = close === "both"
            ? { type: "strong", children: [{ type: "em", children: frame.children }] }
            : { type: close, children: frame.children };
          top().children.push(node);
        }
      }
      if (result.literalBefore) appendText(top().children, "*".repeat(result.literalBefore));
      if (result.opens) frames.push({ kind: result.opens, children: [] });
      if (result.literal) appendText(top().children, "*".repeat(result.literal));
      index += length;
      continue;
    }

    if (allowLinks && char === "[") {
      const link = readLink(source, index);
      const children = link ? parseInlineTree(link.text, false) : [];
      if (link && children.length) {
        if (isSafeHref(link.href)) {
          top().children.push({ type: "link", href: link.href, children });
        } else {
          top().children.push(...children);
        }
        index = link.end;
        continue;
      }
    }

    if (allowLinks) {
      const autolink = matchAutolink(source, index);
      if (autolink) {
        if (isSafeHref(autolink)) {
          top().children.push({ type: "link", href: autolink, children: [{ type: "text", text: autolink }] });
        } else {
          appendText(top().children, autolink);
        }
        index += autolink.length;
        continue;
      }
    }

    appendText(top().children, char);
    index += 1;
  }

  // Delimiters that never closed are just asterisks.
  while (frames.length > 1) {
    const frame = frames.pop() as Frame;
    appendText(top().children, DELIMITER[frame.kind as DelimiterKind]);
    top().children.push(...frame.children);
  }

  return frames[0].children;
}

// --- Runs: the canonical flat form ----------------------------------------------

function makeMarks(marks: ArticleMarks): ArticleMarks {
  const result: ArticleMarks = {};
  if (marks.strong) result.strong = true;
  if (marks.em) result.em = true;
  if (marks.code) result.code = true;
  if (marks.href !== undefined) result.href = marks.href;
  return result;
}

function sameMarks(a: ArticleMarks, b: ArticleMarks): boolean {
  return Boolean(a.strong) === Boolean(b.strong) && Boolean(a.em) === Boolean(b.em) && Boolean(a.code) === Boolean(b.code) && a.href === b.href;
}

/** Flattens an inline tree into runs. Links with unsafe hrefs lose their link. */
export function flattenInline(nodes: readonly ArticleInline[], marks: ArticleMarks = {}): ArticleTextRun[] {
  const runs: ArticleTextRun[] = [];

  for (const node of nodes) {
    if (node.type === "br") {
      runs.push({ type: "br" });
    } else if (node.type === "text") {
      runs.push({ type: "text", text: node.text, marks: makeMarks(marks) });
    } else if (node.type === "code") {
      runs.push({ type: "text", text: node.text, marks: makeMarks({ ...marks, code: true }) });
    } else if (node.type === "strong" || node.type === "em") {
      runs.push(...flattenInline(node.children, { ...marks, [node.type]: true }));
    } else if (node.type === "link") {
      runs.push(...flattenInline(node.children, isSafeHref(node.href) ? { ...marks, href: node.href } : marks));
    }
  }

  return runs;
}

/**
 * Canonical runs: newlines inside text become spaces, whitespace outside code
 * carries no strong/emphasis (it is not significant), empty runs are
 * dropped and neighbours with the same marks are merged.
 */
export function normalizeRuns(runs: readonly ArticleTextRun[]): ArticleTextRun[] {
  const split: ArticleTextRun[] = [];

  for (const run of runs) {
    if (run.type === "br") {
      split.push(run);
      continue;
    }

    const marks = makeMarks(run.marks);
    if (marks.href !== undefined && !isSafeHref(marks.href)) delete marks.href;
    const text = run.text.replace(/[\r\n]/g, " ");

    if (marks.code || (!marks.strong && !marks.em)) {
      split.push({ type: "text", text, marks });
      continue;
    }

    for (const part of text.split(/(\s+)/u)) {
      if (!part) continue;
      split.push({ type: "text", text: part, marks: /^\s+$/u.test(part) ? makeMarks({ ...marks, strong: undefined, em: undefined }) : marks });
    }
  }

  const merged: ArticleTextRun[] = [];
  for (const run of split) {
    if (run.type === "text" && !run.text) continue;
    const last = merged[merged.length - 1];
    if (run.type === "text" && last?.type === "text" && sameMarks(last.marks, run.marks)) {
      merged[merged.length - 1] = { type: "text", text: last.text + run.text, marks: last.marks };
    } else {
      merged.push(run);
    }
  }
  return merged;
}

const isPlainWhitespaceRun = (run: ArticleTextRun | undefined) =>
  run?.type === "text" && !run.marks.code && run.marks.href === undefined && /^\s+$/u.test(run.text);

/**
 * Builds the canonical tree from runs: links outermost, then strong, then
 * emphasis, then code. Whitespace between two runs that share a mark is
 * folded into that mark so `**a b**` renders as one `<strong>`.
 */
export function buildInline(runs: readonly ArticleTextRun[]): ArticleInline[] {
  return buildLevel(runs, 0);
}

const LEVELS = ["href", "strong", "em"] as const;

function buildLevel(runs: readonly ArticleTextRun[], level: number): ArticleInline[] {
  if (level === LEVELS.length) {
    const nodes: ArticleInline[] = [];
    for (const run of runs) {
      if (run.type === "br") nodes.push({ type: "br" });
      else if (run.marks.code) nodes.push({ type: "code", text: run.text });
      else appendText(nodes, run.text);
    }
    return nodes;
  }

  const key = LEVELS[level];
  const has = (run: ArticleTextRun | undefined) => run?.type === "text" && (key === "href" ? run.marks.href !== undefined : Boolean(run.marks[key]));
  const nodes: ArticleInline[] = [];
  let index = 0;

  while (index < runs.length) {
    const run = runs[index];
    if (!has(run)) {
      let end = index + 1;
      while (end < runs.length && !has(runs[end])) end += 1;
      nodes.push(...buildLevel(runs.slice(index, end), level + 1));
      index = end;
      continue;
    }

    const href = key === "href" && run.type === "text" ? run.marks.href : undefined;
    const group: ArticleTextRun[] = [];
    let end = index;
    while (end < runs.length) {
      const candidate = runs[end];
      if (has(candidate) && (key !== "href" || (candidate.type === "text" && candidate.marks.href === href))) {
        group.push(candidate);
        end += 1;
        continue;
      }
      // Fold whitespace that sits between two runs of the same mark.
      if (key !== "href" && isPlainWhitespaceRun(candidate) && has(runs[end + 1])) {
        group.push(candidate);
        end += 1;
        continue;
      }
      break;
    }

    const inner = group.map((item) => (item.type === "text" ? { ...item, marks: makeMarks({ ...item.marks, [key]: undefined }) } : item));
    const children = buildLevel(inner, level + 1);
    nodes.push(key === "href" ? { type: "link", href: href as string, children } : { type: key, children });
    index = end;
  }

  return nodes;
}

/** Trims leading/trailing plain whitespace from one line's runs (lines are trimmed when parsed). */
function trimLineRuns(runs: ArticleTextRun[]): ArticleTextRun[] {
  const result = [...runs];
  const isPlain = (run: ArticleTextRun | undefined) => run?.type === "text" && !run.marks.code && run.marks.href === undefined;

  while (isPlain(result[0])) {
    const run = result[0] as Extract<ArticleTextRun, { type: "text" }>;
    const text = run.text.replace(/^\s+/u, "");
    if (text) {
      result[0] = { ...run, text };
      break;
    }
    result.shift();
  }

  while (isPlain(result[result.length - 1])) {
    const run = result[result.length - 1] as Extract<ArticleTextRun, { type: "text" }>;
    const text = run.text.replace(/\s+$/u, "");
    if (text) {
      result[result.length - 1] = { ...run, text };
      break;
    }
    result.pop();
  }

  return result;
}

/** Splits content into canonical, trimmed, non-empty lines (hard breaks separate lines). */
function toLines(nodes: readonly ArticleInline[], allowBreaks: boolean): ArticleTextRun[][] {
  const runs = normalizeRuns(flattenInline(nodes).map((run) => (run.type === "br" && !allowBreaks ? { type: "text", text: " ", marks: {} } : run)));
  const lines: ArticleTextRun[][] = [[]];

  for (const run of runs) {
    if (run.type === "br") lines.push([]);
    else lines[lines.length - 1].push(run);
  }

  return lines.map((line) => trimLineRuns(normalizeRuns(line))).filter((line) => line.length > 0);
}

function linesToInline(lines: ArticleTextRun[][]): ArticleInline[] {
  const runs: ArticleTextRun[] = [];
  lines.forEach((line, index) => {
    if (index > 0) runs.push({ type: "br" });
    runs.push(...line);
  });
  return buildInline(runs);
}

function parseLine(line: string): ArticleTextRun[] {
  return trimLineRuns(normalizeRuns(flattenInline(parseInlineTree(line, true))));
}

// --- Block parsing ---------------------------------------------------------------

const ORDERED_ITEM = /^\d{1,9}\. /;

export function parseArticleBody(body: string): ArticleBodyBlock[] {
  const blocks: ArticleBodyBlock[] = [];
  let paragraph: ArticleTextRun[][] = [];
  let list: { type: "ul" | "ol"; items: ArticleInline[][] } | null = null;
  let quote: ArticleTextRun[][][] | null = null;

  const flushParagraph = () => {
    const lines = paragraph.filter((line) => line.length > 0);
    if (lines.length) blocks.push({ type: "p", children: linesToInline(lines) });
    paragraph = [];
  };
  const flushList = () => {
    if (list?.items.length) blocks.push(list);
    list = null;
  };
  const flushQuote = () => {
    const paragraphs = (quote ?? []).map((lines) => lines.filter((line) => line.length > 0)).filter((lines) => lines.length > 0);
    if (paragraphs.length) blocks.push({ type: "quote", paragraphs: paragraphs.map(linesToInline) });
    quote = null;
  };
  const flushAll = () => {
    flushParagraph();
    flushList();
    flushQuote();
  };
  const pushListItem = (type: "ul" | "ol", text: string) => {
    flushParagraph();
    flushQuote();
    if (list?.type !== type) flushList();
    list ??= { type, items: [] };
    const runs = parseLine(text);
    if (runs.length) list.items.push(buildInline(runs));
  };

  for (const raw of (typeof body === "string" ? body : "").split("\n")) {
    const line = raw.trim();

    if (!line) {
      flushAll();
    } else if (line.startsWith("### ") || line.startsWith("## ")) {
      flushAll();
      const level = line.startsWith("### ") ? "h3" : "h2";
      const runs = parseLine(line.slice(level === "h3" ? 4 : 3).trim());
      if (runs.length) blocks.push({ type: level, children: buildInline(runs) });
    } else if (line.startsWith("- ")) {
      pushListItem("ul", line.slice(2).trim());
    } else if (ORDERED_ITEM.test(line)) {
      pushListItem("ol", line.replace(ORDERED_ITEM, "").trim());
    } else if (line === ">" || line.startsWith("> ")) {
      flushParagraph();
      flushList();
      quote ??= [[]];
      if (line === ">") quote.push([]);
      else quote[quote.length - 1].push(parseLine(line.slice(2).trim()));
    } else {
      flushList();
      flushQuote();
      paragraph.push(parseLine(line));
    }
  }

  flushAll();
  return blocks;
}

// --- Serialization -----------------------------------------------------------------

type Atom =
  | { kind: "char"; char: string; space: boolean; marks: Set<"strong" | "em"> }
  | { kind: "code"; text: string; marks: Set<"strong" | "em"> }
  | { kind: "link"; href: string; runs: ArticleTextRun[]; marks: Set<"strong" | "em"> };

type Piece = { kind: "text"; text: string } | { kind: "syntax"; text: string } | { kind: "link"; href: string; bracket: string; bare: boolean };

function emphasisOf(marks: ArticleMarks): Set<"strong" | "em"> {
  const set = new Set<"strong" | "em">();
  if (marks.strong) set.add("strong");
  if (marks.em) set.add("em");
  return set;
}

function toAtoms(runs: readonly ArticleTextRun[], allowLinks: boolean): Atom[] {
  const atoms: Atom[] = [];
  let index = 0;

  while (index < runs.length) {
    const run = runs[index];
    if (run.type !== "text") {
      index += 1;
      continue;
    }

    if (allowLinks && run.marks.href !== undefined) {
      const href = run.marks.href;
      const group: ArticleTextRun[] = [];
      while (index < runs.length) {
        const candidate = runs[index];
        if (candidate.type !== "text" || candidate.marks.href !== href) break;
        group.push(candidate);
        index += 1;
      }
      // Strong/emphasis shared by every non-space part of the link wraps the whole link.
      const significant = group.filter((item) => item.type === "text" && (item.marks.code || /\S/u.test(item.text)));
      const shared = new Set<"strong" | "em">();
      for (const mark of ["strong", "em"] as const) {
        if (significant.length && significant.every((item) => item.type === "text" && item.marks[mark])) shared.add(mark);
      }
      const inner = group.map((item) => (item.type === "text"
        ? { ...item, marks: makeMarks({ ...item.marks, href: undefined, strong: shared.has("strong") ? undefined : item.marks.strong, em: shared.has("em") ? undefined : item.marks.em }) }
        : item));
      atoms.push({ kind: "link", href, runs: normalizeRuns(inner), marks: shared });
      continue;
    }

    if (run.marks.code) {
      atoms.push({ kind: "code", text: run.text, marks: emphasisOf(run.marks) });
    } else {
      for (const char of run.text) {
        atoms.push({ kind: "char", char, space: isWhitespace(char), marks: emphasisOf(run.marks) });
      }
    }
    index += 1;
  }

  return atoms;
}

const isSpaceAtom = (atom: Atom | undefined) => atom?.kind === "char" && atom.space;

function setsEqual(a: Set<string>, b: Set<string>): boolean {
  return a.size === b.size && [...a].every((item) => b.has(item));
}

function stackMarks(stack: DelimiterKind[]): Set<"strong" | "em"> {
  const set = new Set<"strong" | "em">();
  for (const frame of stack) {
    if (frame === "both" || frame === "strong") set.add("strong");
    if (frame === "both" || frame === "em") set.add("em");
  }
  return set;
}

function closersFor(stack: DelimiterKind[], keep: Set<"strong" | "em">): { text: string; remaining: DelimiterKind[] } {
  const remaining = [...stack];
  let text = "";

  while (remaining.length) {
    const below = stackMarks(remaining.slice(0, -1));
    const top = remaining[remaining.length - 1];
    if ([...stackMarks(remaining)].every((mark) => keep.has(mark))) break;
    if (top === "both" && [...below].every((mark) => keep.has(mark)) && (keep.has("strong") || keep.has("em"))) {
      // Close only the half of a "both" frame that ends here.
      text += keep.has("strong") ? "*" : "**";
      remaining[remaining.length - 1] = keep.has("strong") ? "strong" : "em";
      break;
    }
    text += DELIMITER[top];
    remaining.pop();
  }

  return { text, remaining };
}

function openersFor(marks: Set<"strong" | "em">): string {
  return marks.size === 2 ? "***" : marks.has("strong") ? "**" : marks.has("em") ? "*" : "";
}

/**
 * Delimiters for the boundary between two atoms, chosen so the shared
 * `interpretRun` reads them back as exactly `target`. Returns null when no
 * single run can (the caller then falls back to the conservative emission).
 */
function transition(stack: DelimiterKind[], target: Set<"strong" | "em">, canClose: boolean, canOpen: boolean): { text: string; stack: DelimiterKind[] } | null {
  if (setsEqual(stackMarks(stack), target)) {
    return { text: "", stack };
  }

  const attempt = (text: string) => {
    if (!text) return null;
    const simulated = [...stack];
    const result = interpretRun(simulated, text.length, canClose, canOpen);
    return result.literal === 0 && result.literalBefore === 0 && setsEqual(stackMarks(simulated), target) ? { text, stack: simulated } : null;
  };

  const { text: closers, remaining } = closersFor(stack, target);
  const opening = new Set([...target].filter((mark) => !stackMarks(remaining).has(mark)));
  const minimal = attempt(closers + openersFor(opening));
  if (minimal) return minimal;

  // Close everything and reopen the target in one run.
  const all = stack.slice().reverse().map((frame) => DELIMITER[frame]).join("");
  return attempt(all + openersFor(target));
}

/** Emits one context (a line, or a link's text) as pieces. `bridge` lets whitespace keep its neighbours' formatting. */
function emitContext(atoms: Atom[], bridge: boolean, allowBare: boolean): Piece[] | null {
  // Whitespace formatting is free: bridge to the formatting both sides share, or none.
  const desired = atoms.map((atom, index) => {
    if (!isSpaceAtom(atom)) return atom.marks;
    if (!bridge) return new Set<"strong" | "em">();
    let left = index - 1;
    while (left >= 0 && isSpaceAtom(atoms[left])) left -= 1;
    let right = index + 1;
    while (right < atoms.length && isSpaceAtom(atoms[right])) right += 1;
    const before = left >= 0 ? atoms[left].marks : new Set<"strong" | "em">();
    const after = right < atoms.length ? atoms[right].marks : new Set<"strong" | "em">();
    return new Set([...before].filter((mark) => after.has(mark)));
  });

  const pieces: Piece[] = [];
  let stack: DelimiterKind[] = [];

  for (let index = 0; index <= atoms.length; index += 1) {
    const previous = atoms[index - 1];
    const next = atoms[index];
    const target = next ? desired[index] : new Set<"strong" | "em">();
    const step = transition(stack, target, previous !== undefined && !isSpaceAtom(previous), next !== undefined && !isSpaceAtom(next));
    if (!step) return null;
    if (step.text) pieces.push({ kind: "syntax", text: step.text });
    stack = step.stack;

    if (!next) break;
    if (next.kind === "char") {
      const last = pieces[pieces.length - 1];
      if (last?.kind === "text") last.text += next.char;
      else pieces.push({ kind: "text", text: next.char });
    } else if (next.kind === "code") {
      pieces.push({ kind: "syntax", text: codeSpan(next.text) });
    } else {
      const inner = serializeContext(next.runs, false);
      const only = next.runs[0];
      const bare = allowBare && next.runs.length === 1 && only.type === "text" && !only.marks.code && !only.marks.strong && !only.marks.em && only.text === next.href && matchAutolink(next.href, 0) === next.href;
      pieces.push({ kind: "link", href: next.href, bracket: `[${inner}](${escapeHref(next.href)})`, bare });
    }
  }

  return stack.length ? null : pieces;
}

function codeSpan(text: string): string {
  const runs = new Set((text.match(/`+/g) ?? []).map((run) => run.length));
  let fence = 1;
  while (runs.has(fence)) fence += 1;
  const pad = text.startsWith("`") || text.endsWith("`") || (text.startsWith(" ") && text.endsWith(" ") && /[^ ]/.test(text));
  const ticks = "`".repeat(fence);
  return pad ? `${ticks} ${text} ${ticks}` : `${ticks}${text}${ticks}`;
}

function escapeHref(href: string): string {
  return href.replace(/[\\()]/g, (char) => `\\${char}`);
}

/**
 * Escapes plain text so it can never read as syntax, given the first
 * character that follows it. Outside link text, plain URLs and shop/blog
 * paths are escaped too so they do not autolink.
 */
function escapeText(text: string, following: string | undefined, autolinks: boolean): string {
  let result = "";
  let next = following;

  for (let index = text.length - 1; index >= 0; index -= 1) {
    const char = text[index];
    let out = char;
    if (char === "*" || char === "`" || char === "[" || char === "]") {
      out = `\\${char}`;
    } else if (char === "\\") {
      out = isPunctuation(next) || next === undefined ? "\\\\" : "\\";
    } else if (autolinks && char === "/" && /^(?:shop|blog)/.test(text.slice(index + 1))) {
      // A path that is not a link must not autolink.
      out = "\\/";
    } else if (autolinks && char === ":" && /https?$/.test(text.slice(0, index))) {
      // Neither may a URL.
      out = "\\:";
    }
    result = out + result;
    next = out[0];
  }

  return result;
}

/** Joins pieces right to left so each escape and bare-link decision sees the character that follows it. */
function joinPieces(pieces: Piece[], autolinks: boolean): string {
  let output = "";

  for (let index = pieces.length - 1; index >= 0; index -= 1) {
    const piece = pieces[index];
    const following = output[0];
    if (piece.kind === "syntax") {
      output = piece.text + output;
    } else if (piece.kind === "text") {
      output = escapeText(piece.text, following, autolinks) + output;
    } else {
      const isUrl = piece.href.startsWith("h");
      const safeAfter = following === undefined || (isUrl ? isWhitespace(following) || following === ")" : !/[a-zA-Z0-9\-/_]/.test(following));
      output = (piece.bare && safeAfter ? piece.href : piece.bracket) + output;
    }
  }

  return output;
}

/** Serializes one line (or link text) of canonical runs, verified against the parser. */
function serializeContext(runs: ArticleTextRun[], allowLinks: boolean): string {
  const expected = allowLinks ? trimLineRuns(normalizeRuns(runs)) : normalizeRuns(runs);
  const atoms = toAtoms(expected, allowLinks);
  const reparse = (text: string) => {
    const parsed = normalizeRuns(flattenInline(parseInlineTree(text, allowLinks)));
    return allowLinks ? trimLineRuns(parsed) : parsed;
  };

  // Nicest first (formatting bridged over spaces, bare URLs), then the
  // conservative emission that always reads back.
  let fallback = "";
  for (const [bridge, allowBare] of [[true, true], [false, true], [false, false]] as const) {
    const pieces = emitContext(atoms, bridge, allowBare);
    if (!pieces) continue;
    const text = joinPieces(pieces, allowLinks);
    fallback ||= text;
    if (runsEqual(reparse(text), expected)) return text;
  }
  return fallback;
}

function runsEqual(a: ArticleTextRun[], b: ArticleTextRun[]): boolean {
  return a.length === b.length && a.every((run, index) => {
    const other = b[index];
    if (run.type === "br" || other.type === "br") return run.type === other.type;
    return run.text === other.text && sameMarks(run.marks, other.marks);
  });
}

/** A paragraph line must not start like a block (`## `, `- `, `1. `, `> `). */
function escapeBlockStart(line: string): string {
  if (line.startsWith("## ") || line.startsWith("### ") || line.startsWith("- ") || line === ">" || line.startsWith("> ")) {
    return `\\${line}`;
  }
  const ordered = /^(\d+)\. /.exec(line);
  return ordered ? `${ordered[1]}\\${line.slice(ordered[1].length)}` : line;
}

/**
 * The canonical form of `blocks` — exactly what `parseArticleBody` returns
 * for `serializeArticleBody(blocks)`: empty blocks, items and lines are
 * dropped, hard breaks inside headings and list items become spaces, lines
 * are trimmed, and whitespace carries no strong/emphasis.
 */
export function normalizeArticleBody(blocks: readonly ArticleBodyBlock[]): ArticleBodyBlock[] {
  const result: ArticleBodyBlock[] = [];

  for (const block of blocks) {
    if (block.type === "h2" || block.type === "h3") {
      const [line] = toLines(block.children, false);
      if (line) result.push({ type: block.type, children: buildInline(line) });
    } else if (block.type === "p") {
      const lines = toLines(block.children, true);
      if (lines.length) result.push({ type: "p", children: linesToInline(lines) });
    } else if (block.type === "ul" || block.type === "ol") {
      const items = block.items.map((item) => toLines(item, false)[0]).filter((line): line is ArticleTextRun[] => Boolean(line));
      if (items.length) result.push({ type: block.type, items: items.map((line) => buildInline(line)) });
    } else if (block.type === "quote") {
      const paragraphs = block.paragraphs.map((paragraph) => toLines(paragraph, true)).filter((lines) => lines.length > 0);
      if (paragraphs.length) result.push({ type: "quote", paragraphs: paragraphs.map(linesToInline) });
    }
  }

  return result;
}

/**
 * Canonical stored text for `blocks`. Empty blocks, items and lines are
 * dropped; hard breaks inside headings and list items become spaces.
 */
export function serializeArticleBody(blocks: readonly ArticleBodyBlock[]): string {
  const parts: string[] = [];

  for (const block of blocks) {
    if (block.type === "h2" || block.type === "h3") {
      const [line] = toLines(block.children, false);
      if (line) parts.push(`${block.type === "h2" ? "##" : "###"} ${serializeContext(line, true)}`);
    } else if (block.type === "p") {
      const lines = toLines(block.children, true).map((line) => escapeBlockStart(serializeContext(line, true)));
      if (lines.length) parts.push(lines.join("\n"));
    } else if (block.type === "ul" || block.type === "ol") {
      const items = block.items.map((item) => toLines(item, false)[0]).filter((line): line is ArticleTextRun[] => Boolean(line));
      if (items.length) parts.push(items.map((line, index) => `${block.type === "ul" ? "-" : `${index + 1}.`} ${serializeContext(line, true)}`).join("\n"));
    } else if (block.type === "quote") {
      const paragraphs = block.paragraphs.map((paragraph) => toLines(paragraph, true)).filter((lines) => lines.length > 0);
      if (paragraphs.length) parts.push(paragraphs.map((lines) => lines.map((line) => `> ${serializeContext(line, true)}`).join("\n")).join("\n>\n"));
    }
  }

  return parts.join("\n\n");
}

// --- Plain text -------------------------------------------------------------------

export function inlineToPlainText(nodes: readonly ArticleInline[]): string {
  return nodes.map((node) => {
    if (node.type === "br") return "\n";
    if (node.type === "text" || node.type === "code") return node.text;
    return inlineToPlainText(node.children);
  }).join("");
}

/**
 * The body as plain text, for consumers that cannot render formatting
 * (structured data, meta descriptions, feeds): blocks are separated by a
 * blank line, list items and hard breaks by a newline, and links read as
 * their text.
 */
export function bodyToPlainText(body: string): string {
  return parseArticleBody(body).map((block) => {
    if (block.type === "ul" || block.type === "ol") return block.items.map(inlineToPlainText).join("\n");
    if (block.type === "quote") return block.paragraphs.map(inlineToPlainText).join("\n\n");
    return inlineToPlainText(block.children);
  }).join("\n\n");
}

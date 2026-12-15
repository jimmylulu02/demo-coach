// P6-1b: a small Markdown reader for the bundled legal texts (docs/public). It knows only what those files use —
// headings, paragraphs, lists, tables, code blocks, quotes, rules, **bold**, *italic*, `code` and [links](...) —
// and returns plain data that legal.tsx turns into React elements. Nothing is ever parsed as HTML: an HTML comment
// is dropped, any other tag stays visible text (React escapes it).
export type Inline =
  | { t: "text"; v: string }
  | { t: "strong"; c: Inline[] }
  | { t: "em"; c: Inline[] }
  | { t: "code"; v: string }
  | { t: "link"; c: Inline[]; href: string };
export type Block =
  | { t: "h"; level: number; c: Inline[] }
  | { t: "p"; c: Inline[] }
  | { t: "ul" | "ol"; items: Inline[][] }
  | { t: "table"; head: Inline[][]; rows: Inline[][][] }
  | { t: "pre"; v: string }
  | { t: "quote"; c: Block[] }
  | { t: "hr" };

export function stripComments(md: string): string {
  return md.replace(/\r\n?/g, "\n").replace(/<!--[\s\S]*?-->/g, "");
}

export function inline(src: string): Inline[] {
  const out: Inline[] = [];
  let text = "";
  const flush = () => {
    if (text) out.push({ t: "text", v: text });
    text = "";
  };
  for (let i = 0; i < src.length; ) {
    const rest = src.slice(i);
    let m: RegExpMatchArray | null;
    if (rest[0] === "\\" && /[\\`*_[\]()#|>-]/.test(rest[1] ?? "")) {
      text += rest[1];
      i += 2;
    } else if ((m = rest.match(/^`([^`]+)`/))) {
      flush();
      out.push({ t: "code", v: m[1] });
      i += m[0].length;
    } else if ((m = rest.match(/^\*\*(.+?)\*\*/))) {
      flush();
      out.push({ t: "strong", c: inline(m[1]) });
      i += m[0].length;
    } else if ((m = rest.match(/^\*([^*\s][^*]*?)\*/)) || (m = rest.match(/^_([^_\s][^_]*?)_(?![\w])/))) {
      flush();
      out.push({ t: "em", c: inline(m[1]) });
      i += m[0].length;
    } else if ((m = rest.match(/^\[([^\]]+)\]\(([^)\s]+)\)/))) {
      flush();
      out.push({ t: "link", c: inline(m[1]), href: m[2] });
      i += m[0].length;
    } else {
      text += rest[0];
      i += 1;
    }
  }
  flush();
  return out;
}

const cells = (line: string) =>
  line
    .trim()
    .replace(/^\|/, "")
    .replace(/(?<!\\)\|$/, "")
    .split(/(?<!\\)\|/)
    .map((c) => inline(c.trim()));

// Quotes nest by recursion; deeper than this the rest stays a plain paragraph, so no input can overflow the stack.
// (Lists do not nest: an indented item is read as another item of the same list.)
export const MAX_QUOTE_DEPTH = 20;

export function parse(md: string, depth = 0): Block[] {
  const lines = stripComments(md).split("\n");
  const blocks: Block[] = [];
  let i = 0;
  const isBreak = (l: string) =>
    /^\s*$/.test(l) || /^#{1,6}\s/.test(l) || /^\s*([-*+]|\d+[.)])\s+/.test(l) || /^```/.test(l) || /^>/.test(l) || /^\|/.test(l) || /^(-{3,}|\*{3,})\s*$/.test(l);
  while (i < lines.length) {
    const line = lines[i];
    let m: RegExpMatchArray | null;
    if (/^\s*$/.test(line)) i++;
    else if ((m = line.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/))) {
      blocks.push({ t: "h", level: m[1].length, c: inline(m[2]) });
      i++;
    } else if (/^```/.test(line)) {
      const body: string[] = [];
      for (i++; i < lines.length && !/^```/.test(lines[i]); i++) body.push(lines[i]);
      i++;
      blocks.push({ t: "pre", v: body.join("\n") });
    } else if (/^(-{3,}|\*{3,})\s*$/.test(line)) {
      blocks.push({ t: "hr" });
      i++;
    } else if (/^>/.test(line)) {
      const body: string[] = [];
      if (depth >= MAX_QUOTE_DEPTH) {
        for (; i < lines.length && /^>/.test(lines[i]); i++) body.push(lines[i].trim());
        blocks.push({ t: "p", c: [{ t: "text", v: body.join(" ") }] });
        continue;
      }
      for (; i < lines.length && /^>/.test(lines[i]); i++) body.push(lines[i].replace(/^>\s?/, ""));
      blocks.push({ t: "quote", c: parse(body.join("\n"), depth + 1) });
    } else if (/^\|/.test(line)) {
      const head = cells(line);
      i++;
      if (i < lines.length && /^\|?\s*:?-{2,}/.test(lines[i])) i++;
      const rows: Inline[][][] = [];
      for (; i < lines.length && /^\|/.test(lines[i]); i++) rows.push(cells(lines[i]));
      blocks.push({ t: "table", head, rows });
    } else if ((m = line.match(/^\s*([-*+]|\d+[.)])\s+/))) {
      const ordered = /\d/.test(m[1]);
      const items: string[] = [];
      while (i < lines.length) {
        const item = lines[i].match(/^\s*([-*+]|\d+[.)])\s+(.*)$/);
        if (item && /\d/.test(item[1]) === ordered) {
          items.push(item[2]);
          i++;
        } else if (items.length && /^\s+\S/.test(lines[i]) && !lines[i].match(/^\s*([-*+]|\d+[.)])\s+/)) {
          items[items.length - 1] += " " + lines[i].trim();
          i++;
        } else if (item) {
          // a nested or differently numbered list item: keep it as its own item in this list
          items.push(item[2]);
          i++;
        } else break;
      }
      blocks.push({ t: ordered ? "ol" : "ul", items: items.map(inline) });
    } else {
      const body: string[] = [line.trim()];
      for (i++; i < lines.length && !isBreak(lines[i]); i++) body.push(lines[i].trim());
      blocks.push({ t: "p", c: inline(body.join(" ")) });
    }
  }
  return blocks;
}

// Where an in-text link goes. Only the bundled pages are links; web addresses are shown as text so the reader
// can copy them (the app opens no arbitrary URL).
export type LegalDoc = "privacy" | "disclaimer" | "notices" | "license";
export const LEGAL_DOCS: LegalDoc[] = ["privacy", "disclaimer", "notices", "license"];
export function linkTarget(href: string): { doc: LegalDoc } | { url: string } | null {
  if (/^https?:\/\//i.test(href)) return { url: href };
  const file = href.replace(/^\.\//, "").replace(/#.*$/, "");
  if (/^PRIVACY(\.[\w-]+)?\.md$/i.test(file)) return { doc: "privacy" };
  if (/^DISCLAIMER(\.[\w-]+)?\.md$/i.test(file)) return { doc: "disclaimer" };
  if (/^THIRD_PARTY_(NOTICES(\.[\w-]+)?\.md|LIST\.md|LICENSES\.txt)$/i.test(file)) return { doc: "notices" };
  if (/^(LICENSE|NOTICE)$/.test(file)) return { doc: "license" };
  return null;
}

// Atlassian Document Format to plain text (E3.3): tables and code are kept, images and other media
// are dropped, and the text stops at a fixed budget with `truncated` set. ADF here is untrusted
// input, so the walk is bounded in depth and in nodes. Tables can also be read as cells, for the
// freeze and runbook pages.

export const DESCRIPTION_LIMIT = 12_000;
const MAX_DEPTH = 60;
const MAX_NODES = 50_000;

interface Node {
  type?: unknown;
  text?: unknown;
  attrs?: unknown;
  content?: unknown;
}

const asNode = (n: unknown): Node | null =>
  typeof n === "object" && n !== null ? (n as Node) : null;
const children = (n: Node): unknown[] => (Array.isArray(n.content) ? n.content : []);
const attr = (n: Node, key: string): unknown =>
  typeof n.attrs === "object" && n.attrs !== null
    ? (n.attrs as Record<string, unknown>)[key]
    : undefined;
const attrText = (n: Node, key: string): string => {
  const v = attr(n, key);
  return typeof v === "string" ? v : typeof v === "number" ? String(v) : "";
};

/** Control characters other than tab and newline go; so does a NUL. */
export const cleanText = (s: string): string =>
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point.
  s.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");

/** A Confluence or Jira date node: midnight UTC in milliseconds, shown as YYYY-MM-DD. */
function dateText(n: Node): string {
  const ms = Number(attrText(n, "timestamp"));
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10);
}

const MEDIA = new Set(["media", "mediaSingle", "mediaGroup", "mediaInline", "embedCard"]);

class Walk {
  nodes = 0;
  /** Characters emitted so far, to stop early on huge documents. */
  emitted = 0;
  cut = false;
  constructor(readonly limit: number) {}

  emit(out: string[], ...lines: string[]): void {
    for (const l of lines) {
      out.push(l);
      this.emitted += l.length + 1;
    }
  }

  /** Counts a node; false once the walk has gone too deep or too far. */
  visit(depth: number): boolean {
    this.nodes += 1;
    if (depth > MAX_DEPTH || this.nodes > MAX_NODES) {
      this.cut = true;
      return false;
    }
    return true;
  }

  /** Inline text of a node and its children, on one line unless it has hard breaks. */
  inline(n: Node, depth: number): string {
    if (!this.visit(depth)) return "";
    const type = n.type;
    if (type === "text") return typeof n.text === "string" ? n.text : "";
    if (type === "hardBreak") return "\n";
    if (type === "mention") {
      const t = attrText(n, "text");
      return t ? (t.startsWith("@") ? t : `@${t}`) : "@someone";
    }
    if (type === "emoji") return attrText(n, "text") || attrText(n, "shortName");
    if (type === "inlineCard" || type === "blockCard") return attrText(n, "url");
    if (type === "date") return dateText(n);
    if (type === "status") return attrText(n, "text");
    if (typeof type === "string" && (MEDIA.has(type) || type === "placeholder")) return "";
    let out = "";
    for (const c of children(n)) {
      const node = asNode(c);
      if (node) out += this.inline(node, depth + 1);
    }
    return out;
  }

  /** Block nodes as lines. */
  blocks(n: Node, depth: number, out: string[]): void {
    if (this.cut || !this.visit(depth)) return;
    if (this.emitted > this.limit) {
      this.cut = true;
      return;
    }
    const type = typeof n.type === "string" ? n.type : "";
    const each = (fn: (c: Node) => void) => {
      for (const c of children(n)) {
        const node = asNode(c);
        if (node && !this.cut) fn(node);
      }
    };
    switch (type) {
      case "paragraph":
      case "heading":
        this.emit(out, this.inline(n, depth));
        return;
      case "codeBlock":
        this.emit(out, `\`\`\`${attrText(n, "language")}`, this.inline(n, depth), "```");
        return;
      case "rule":
        this.emit(out, "---");
        return;
      case "bulletList":
      case "orderedList":
      case "taskList":
      case "decisionList": {
        let i = Number(attr(n, "order") ?? 1);
        if (!Number.isFinite(i)) i = 1;
        each((item) => {
          const lines: string[] = [];
          this.blocks(item, depth + 1, lines);
          const marker =
            type === "orderedList"
              ? `${i++}. `
              : type === "taskList"
                ? attrText(item, "state") === "DONE"
                  ? "[x] "
                  : "[ ] "
                : "- ";
          lines.forEach((l, k) => {
            out.push(k === 0 ? `${marker}${l}` : `  ${l}`);
          });
        });
        return;
      }
      case "listItem":
      case "taskItem":
      case "decisionItem": {
        // Items hold blocks, or inline content directly (task and decision items).
        const inlineOnly = children(n).every((c) => {
          const t = asNode(c)?.type;
          return (
            t === "text" || t === "hardBreak" || t === "mention" || t === "emoji" || t === "date"
          );
        });
        if (inlineOnly) this.emit(out, this.inline(n, depth));
        else each((c) => this.blocks(c, depth + 1, out));
        return;
      }
      case "blockquote": {
        const lines: string[] = [];
        each((c) => this.blocks(c, depth + 1, lines));
        for (const l of lines) out.push(`> ${l}`);
        return;
      }
      case "table":
        for (const row of this.rows(n, depth)) out.push(`| ${row.join(" | ")} |`);
        return;
      case "expand":
      case "nestedExpand": {
        const title = attrText(n, "title");
        if (title) this.emit(out, title);
        each((c) => this.blocks(c, depth + 1, out));
        return;
      }
      case "text":
      case "hardBreak":
      case "mention":
      case "emoji":
      case "inlineCard":
      case "date":
      case "status":
        this.emit(out, this.inline(n, depth));
        return;
      case "blockCard":
        this.emit(out, attrText(n, "url"));
        return;
      default:
        // Media, extensions without a body and unknown leaves are dropped; containers (doc,
        // panel, layouts, bodied macros) are read through.
        if (MEDIA.has(type)) return;
        each((c) => this.blocks(c, depth + 1, out));
    }
  }

  /** A table's rows as cell texts, one line per cell. */
  rows(table: Node, depth: number): string[][] {
    const rows: string[][] = [];
    for (const r of children(table)) {
      const row = asNode(r);
      if (row?.type !== "tableRow" || !this.visit(depth + 1)) continue;
      const cells: string[] = [];
      for (const c of children(row)) {
        const cell = asNode(c);
        if (!cell || (cell.type !== "tableCell" && cell.type !== "tableHeader")) continue;
        const lines: string[] = [];
        for (const b of children(cell)) {
          const block = asNode(b);
          if (block) this.blocks(block, depth + 3, lines);
        }
        cells.push(lines.join(" ").replace(/\s+/g, " ").trim());
      }
      rows.push(cells);
    }
    return rows;
  }
}

export interface AdfText {
  text: string;
  truncated: boolean;
}

/** Plain text of an ADF document (or a plain string), at most `limit` characters. */
export function adfToText(doc: unknown, limit = DESCRIPTION_LIMIT): AdfText {
  if (doc === null || doc === undefined) return { text: "", truncated: false };
  if (typeof doc === "string") {
    const text = cleanText(doc);
    return { text: text.slice(0, limit), truncated: text.length > limit };
  }
  const node = asNode(doc);
  if (!node) return { text: "", truncated: false };
  const walk = new Walk(limit);
  const lines: string[] = [];
  walk.blocks(node, 0, lines);
  const text = cleanText(lines.join("\n"))
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const truncated = walk.cut || text.length > limit;
  return { text: text.slice(0, limit), truncated };
}

/** Every table in the document, as rows of cell texts (header row first). */
export function adfTables(doc: unknown): string[][][] {
  const root = asNode(doc);
  if (!root) return [];
  const walk = new Walk(Number.MAX_SAFE_INTEGER);
  const tables: string[][][] = [];
  const find = (n: Node, depth: number) => {
    if (!walk.visit(depth)) return;
    if (n.type === "table") {
      tables.push(walk.rows(n, depth).map((r) => r.map(cleanText)));
      return;
    }
    for (const c of children(n)) {
      const node = asNode(c);
      if (node) find(node, depth + 1);
    }
  };
  find(root, 0);
  return tables;
}

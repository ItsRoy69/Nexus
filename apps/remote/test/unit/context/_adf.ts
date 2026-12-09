// Small builders for Atlassian Document Format test documents.
export type Adf = Record<string, unknown>;

export const text = (t: string, marks?: Adf[]): Adf => ({
  type: "text",
  text: t,
  ...(marks ? { marks } : {}),
});
export const p = (...content: (Adf | string)[]): Adf => ({
  type: "paragraph",
  content: content.map((c) => (typeof c === "string" ? text(c) : c)),
});
export const doc = (...content: Adf[]): Adf => ({ type: "doc", version: 1, content });
const cell = (type: "tableCell" | "tableHeader", c: string | Adf): Adf => ({
  type,
  content: [typeof c === "string" ? p(c) : c.type === "paragraph" ? c : p(c)],
});
export const table = (head: string[], ...rows: (string | Adf)[][]): Adf => ({
  type: "table",
  content: [
    { type: "tableRow", content: head.map((h) => cell("tableHeader", h)) },
    ...rows.map((r) => ({ type: "tableRow", content: r.map((c) => cell("tableCell", c)) })),
  ],
});
/** A Confluence date macro: midnight UTC of that day, in milliseconds. */
export const date = (day: string): Adf => ({
  type: "date",
  attrs: { timestamp: String(Date.parse(`${day}T00:00:00Z`)) },
});
/** One paragraph per line, as Jira stores a plain description. */
export const fromText = (s: string): Adf =>
  doc(...s.split("\n").map((line) => (line ? p(line) : p())));

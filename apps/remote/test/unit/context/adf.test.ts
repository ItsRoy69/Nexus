// E3.3: ADF to text keeps tables and code, drops images, and truncates to a fixed budget.
import { describe, expect, it } from "vitest";
import { adfTables, adfToText, DESCRIPTION_LIMIT } from "../../../src/context/index.js";
import { type Adf, date, doc, p, table, text } from "./_adf.js";

describe("adfToText", () => {
  it("reads paragraphs, headings and inline nodes", () => {
    const d = doc(
      { type: "heading", attrs: { level: 2 }, content: [text("Release notes")] },
      p(
        text("Deploy "),
        text("checkout", [{ type: "strong" }]),
        text(" 2.3, "),
        { type: "mention", attrs: { id: "acct-1", text: "@Sam" } },
        text(" "),
        { type: "emoji", attrs: { shortName: ":rocket:", text: "🚀" } },
      ),
      p(text("By "), date("2026-12-09"), text(" — "), { type: "status", attrs: { text: "READY" } }),
      p({ type: "inlineCard", attrs: { url: "https://example.atlassian.net/browse/DEMO-30" } }),
      p(text("line one"), { type: "hardBreak" }, text("line two")),
    );
    expect(adfToText(d)).toEqual({
      text: [
        "Release notes",
        "Deploy checkout 2.3, @Sam 🚀",
        "By 2026-12-09 — READY",
        "https://example.atlassian.net/browse/DEMO-30",
        "line one",
        "line two",
      ].join("\n"),
      truncated: false,
    });
  });

  it("keeps lists, code blocks and tables, and drops images", () => {
    const d = doc(
      {
        type: "bulletList",
        content: [
          { type: "listItem", content: [p("first")] },
          {
            type: "listItem",
            content: [
              p("second"),
              { type: "orderedList", content: [{ type: "listItem", content: [p("nested")] }] },
            ],
          },
        ],
      },
      { type: "codeBlock", attrs: { language: "bash" }, content: [text("npm run build")] },
      { type: "mediaSingle", content: [{ type: "media", attrs: { id: "img-1", type: "file" } }] },
      table(["Service", "Version"], ["checkout", "2.3"]),
      { type: "rule" },
      { type: "blockquote", content: [p("quoted")] },
    );
    expect(adfToText(d).text).toBe(
      [
        "- first",
        "- second",
        "  1. nested",
        "```bash",
        "npm run build",
        "```",
        "| Service | Version |",
        "| checkout | 2.3 |",
        "---",
        "> quoted",
      ].join("\n"),
    );
  });

  it("truncates long descriptions to the budget and says so", () => {
    const many = doc(
      ...Array.from({ length: 2000 }, (_, i) => p(`Paragraph ${i} of a very long description.`)),
    );
    const r = adfToText(many);
    expect(r.truncated).toBe(true);
    expect(r.text.length).toBeLessThanOrEqual(DESCRIPTION_LIMIT);
    expect(r.text.startsWith("Paragraph 0 of")).toBe(true);
    expect(adfToText(many, 100).text.length).toBeLessThanOrEqual(100);
  });

  it("survives hostile documents: deep nesting, odd nodes and control characters", () => {
    let deep: Adf = p("bottom");
    for (let i = 0; i < 500; i++) deep = { type: "blockquote", content: [deep] };
    const r = adfToText(doc(deep));
    expect(r.truncated).toBe(true);
    expect(adfToText(doc(p("a\u0000b\u0007c\u001bd"))).text).toBe("abcd");
    expect(
      adfToText(doc({ type: "unknown", content: [p("inside")] }, { type: "extension" })).text,
    ).toBe("inside");
    expect(adfToText({ content: "not an array" })).toEqual({ text: "", truncated: false });
    expect(adfToText(null)).toEqual({ text: "", truncated: false });
    expect(adfToText(42)).toEqual({ text: "", truncated: false });
    expect(adfToText("plain\u0000 text")).toEqual({ text: "plain text", truncated: false });
  });
});

describe("adfTables", () => {
  it("returns each table's rows as cell texts, with date macros as dates", () => {
    const d = doc(
      p("Freezes"),
      table(
        ["Service", "Environment", "From", "To"],
        ["payments", "production", date("2026-12-08"), date("2026-12-15")],
      ),
      { type: "panel", content: [table(["A"], ["b"])] },
    );
    expect(adfTables(d)).toEqual([
      [
        ["Service", "Environment", "From", "To"],
        ["payments", "production", "2026-12-08", "2026-12-15"],
      ],
      [["A"], ["b"]],
    ]);
    expect(adfTables(null)).toEqual([]);
  });
});

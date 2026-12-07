import { describe, expect, it } from "vitest";
import { findMarkdownFileLinkSpans } from "./link-spans.js";

describe("findMarkdownFileLinkSpans", () => {
  it("recognizes explicit file: and absolute sandbox:/path links", () => {
    const markdown =
      "Files: [report.zip](file:///workspace/report.zip) and **[orders.csv](sandbox:/workspace/reports/orders.csv)**.";
    expect(findMarkdownFileLinkSpans(markdown)).toEqual([
      {
        start: markdown.indexOf("[report.zip]"),
        end: markdown.indexOf(" and"),
        destination: "file:///workspace/report.zip",
      },
      {
        start: markdown.indexOf("**[orders.csv]"),
        end: markdown.length - 1,
        destination: "file:///workspace/reports/orders.csv",
      },
    ]);
  });

  it("normalizes uppercase SANDBOX:/ and angle-bracketed paths with spaces", () => {
    const markdown = "[A](SANDBOX:/workspace/a.csv) [B](<sandbox:/workspace/reports/store c.csv>)";
    expect(findMarkdownFileLinkSpans(markdown).map((span) => span.destination)).toEqual([
      "file:///workspace/a.csv",
      "file:///workspace/reports/store c.csv",
    ]);
  });

  it.each([
    "[rel](sandbox:reports/orders.csv)",
    "[dot](sandbox:./orders.csv)",
    "[host](sandbox://host/workspace/orders.csv)",
    "[triple](sandbox:///workspace/orders.csv)",
    "[root](sandbox:/)",
    "`[orders.csv](sandbox:/workspace/orders.csv)`",
    "```md\n[orders.csv](sandbox:/workspace/orders.csv)\n```",
    "    [orders.csv](sandbox:/workspace/orders.csv)",
    "\\[orders.csv](sandbox:/workspace/orders.csv)",
    "![preview](sandbox:/workspace/chart.png)",
  ])("ignores non-attachment sandbox link form: %s", (markdown) => {
    expect(findMarkdownFileLinkSpans(markdown)).toEqual([]);
  });
});

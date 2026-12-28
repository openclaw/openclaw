import { describe, expect, it } from "vitest";
import {
  detectThinHtmlContent,
  formatThinContentWarning,
  isJsPlaceholderText,
} from "./web-fetch-thin-content.js";

const ARTICLE = "This guide walks through the setup step by step. ".repeat(60);
const SCRIPT = '<script src="/app.js"></script>';

function page(body: string): string {
  return `<!doctype html><html><head><title>Page</title></head><body>${body}</body></html>`;
}

describe("detectThinHtmlContent", () => {
  it.each([
    ['<div id="root"></div>', "root"],
    ['<DIV ID="__next">\n  </DIV>', "__next"],
    ["<div class='shell' id='app'></div>", "app"],
    ["<div id=root></div>", "unquoted"],
  ])("flags an empty SPA mount point (%s)", (mount) => {
    expect(detectThinHtmlContent({ html: page(`<nav>Docs</nav>${mount}`), text: "Docs" })).toBe(
      "empty-app-root",
    );
  });

  it.each([
    ["a server-rendered mount point", `<div id="root"><p>Docs</p></div>`],
    ["another element id", `<div id="sidebar"></div>`],
    ["an id that only contains a mount name", `<div id="app-banner"></div>`],
  ])("ignores %s", (_label, body) => {
    expect(detectThinHtmlContent({ html: page(`<p>Docs</p>${body}`), text: "Docs" })).toBe(
      undefined,
    );
  });

  it("leaves a full article alone even when the page has an empty mount point", () => {
    const html = page(`<article>${ARTICLE}</article><div id="app"></div>${SCRIPT}`);
    expect(detectThinHtmlContent({ html, text: ARTICLE })).toBeUndefined();
  });

  it.each([
    "Loading…",
    "Loading...",
    "## Loading",
    `Docs home\n\nLoading...\n\n${"Footer link ".repeat(60)}`,
    "You need to enable JavaScript to run this app.",
    "JavaScript is required to view this page.",
    "Please turn on JavaScript and reload.",
    "JavaScript is disabled. Please enable JavaScript to continue.",
    "## This app requires JavaScript",
  ])("flags a JavaScript placeholder: %s", (text) => {
    expect(detectThinHtmlContent({ html: page(`<p>${text}</p>`), text })).toBe("js-placeholder");
  });

  it.each([
    `To use the dashboard, enable JavaScript in your browser. ${ARTICLE}`,
    `Loading data from S3 is covered below. ${"More detail follows. ".repeat(40)}`,
  ])("does not treat real prose as a placeholder", (text) => {
    expect(detectThinHtmlContent({ html: page(`<p>${text}</p>${SCRIPT}`), text })).toBeUndefined();
    expect(isJsPlaceholderText(text)).toBe(false);
  });

  it.each([
    "To use the dashboard, enable JavaScript in your browser. Then reload the dashboard.",
    "# Dashboard help\n\nTo use the dashboard, enable JavaScript in your browser. Then reload the dashboard.\n\nContact support if the page stays blank.",
    "Our widget works when you enable JavaScript; otherwise the static table is shown.",
  ])("leaves short script-free prose that mentions JavaScript alone: %s", (text) => {
    expect(detectThinHtmlContent({ html: page(`<p>${text}</p>`), text })).toBeUndefined();
    expect(isJsPlaceholderText(text)).toBe(false);
  });

  it("flags text that only comes from a noscript block", () => {
    const notice = `This site works best with scripts. ${"Please use a modern browser. ".repeat(20)}`;
    const html = page(`<noscript><p>${notice}</p></noscript><div id="mount"></div>`);
    expect(detectThinHtmlContent({ html, text: notice })).toBe("noscript-only");
  });

  it("flags short text on a page that loads scripts", () => {
    const html = page(`<h1>Pricing</h1>${SCRIPT}`);
    expect(detectThinHtmlContent({ html, text: "Pricing\n\nContact sales" })).toBe("short-text");
  });

  it("leaves a short page without scripts alone", () => {
    const html = page("<h1>Example Domain</h1><p>This domain is for use in examples.</p>");
    expect(
      detectThinHtmlContent({
        html,
        text: "Example Domain\n\nThis domain is for use in examples.",
      }),
    ).toBeUndefined();
  });

  it("accepts text at the short-text floor", () => {
    const text = "a".repeat(500);
    expect(detectThinHtmlContent({ html: page(`<p>${text}</p>${SCRIPT}`), text })).toBeUndefined();
  });

  it.each([
    ["unterminated div tags", "<div class=a ".repeat(400_000)],
    ["div tags sharing one distant close", `${"<div class=a ".repeat(400_000)}>`],
    ["unclosed noscript blocks", "<noscript>x".repeat(400_000)],
    ["noscript full of stray brackets", `<noscript>${"<".repeat(2_000_000)}</noscript>`],
  ])("scans hostile markup in linear time: %s", (_label, html) => {
    expect(detectThinHtmlContent({ html, text: "Docs" })).toBeUndefined();
  });
});

describe("formatThinContentWarning", () => {
  it("warns for structural and placeholder signals but not for short text alone", () => {
    expect(formatThinContentWarning("empty-app-root")).toContain("JavaScript");
    expect(formatThinContentWarning("js-placeholder")).toContain("JavaScript");
    expect(formatThinContentWarning("noscript-only")).toContain("JavaScript");
    expect(formatThinContentWarning("js-placeholder")).toContain("browser tool");
    expect(formatThinContentWarning("short-text")).toBeUndefined();
  });
});

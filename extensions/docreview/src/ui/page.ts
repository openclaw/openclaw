import { REVIEW_PAGE_SCRIPT } from "./client-script.js";
import { renderReviewBody, REVIEW_STYLES } from "./view.js";

export type ReviewPageOptions = {
  basePath: string;
  initialDocumentId?: string;
  editorScript: string;
};

const STANDALONE_STYLES = `
:root {
  color-scheme: dark;
  --surface: #0e1015;
  --card: #161920;
  --elevated: #191c24;
  --text: #bcbcc0;
  --text-strong: #f4f4f5;
  --muted: #8b8b94;
  --muted-strong: #8e8e95;
  --border: #1e2028;
  --border-strong: #2e3040;
  --accent: #ff5c5c;
  --accent-fill: #d13c3c;
  --accent-fg: #ffffff;
  --ok: #22c55e;
  --warn: #f59e0b;
  /*
   * The danger tone doubles as ink on its own 10% tint (triage, errors), so
   * dark takes the 400 step; the 500 step sits at 4.26:1 there.
   */
  --danger: #f87171;
  --info: #60a5fa;
  --radius: 10px;
  --radius-sm: 6px;
  --radius-lg: 14px;
  --radius-full: 9999px;
  --space-1: 4px;
  --space-2: 8px;
  --space-3: 12px;
  --space-4: 16px;
  --space-5: 20px;
  --space-6: 24px;
  --font-body: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  --shadow-md: 0 4px 16px rgba(0, 0, 0, 0.3);
  --scrollbar-size: 12px;
  --scrollbar-thumb: color-mix(in srgb, var(--muted) 10%, transparent);
  --scrollbar-thumb-inset: color-mix(in srgb, var(--muted) 16%, transparent);
  --scrollbar-thumb-hover: color-mix(in srgb, var(--muted) 64%, transparent);
}
:root[data-theme-mode="light"] {
  color-scheme: light;
  --surface: #faf9f7;
  --card: #ffffff;
  --elevated: #ffffff;
  --text: #403c35;
  --text-strong: #211e1a;
  --muted: #6e6960;
  --muted-strong: #56524a;
  --border: #e8e4dc;
  --border-strong: #d6d0c5;
  --accent: #bd4531;
  --accent-fill: #bd4531;
  --accent-fg: #ffffff;
  --ok: #166534;
  --warn: #92400e;
  --danger: #b91c1c;
  --info: #1d4ed8;
  --shadow-md: 0 4px 12px rgba(60, 42, 24, 0.07);
}
html, body { height: 100%; margin: 0; }
body { container-type: inline-size; }
`;

export function renderReviewPage(options: ReviewPageOptions): string {
  const basePathJson = JSON.stringify(options.basePath).replace(/</gu, "\\u003c");
  const initialJson = JSON.stringify(options.initialDocumentId ?? "").replace(/</gu, "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<meta name="color-scheme" content="dark light"/>
<title>OpenReview</title>
<script>
(function () {
  try {
    var light = window.matchMedia("(prefers-color-scheme: light)");
    document.documentElement.setAttribute("data-theme-mode", light.matches ? "light" : "dark");
    light.addEventListener("change", function (event) {
      document.documentElement.setAttribute("data-theme-mode", event.matches ? "light" : "dark");
    });
  } catch (error) { /* The baked dark palette stands. */ }
})();
</script>
<style>${STANDALONE_STYLES}
${REVIEW_STYLES}</style>
</head>
<body>
<div class="openreview">${renderReviewBody()}</div>
<script>window.__OPENREVIEW_BASE__ = ${basePathJson};</script>
<script>window.__OPENREVIEW_INITIAL_DOCUMENT__ = ${initialJson};</script>
<script>
${options.editorScript.replace(/^export /mu, "")}
${REVIEW_PAGE_SCRIPT}
</script>
</body>
</html>
`;
}

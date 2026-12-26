const BUNDLED_DEVELOPMENT_FILE_PATTERN = /\.(?:d\.[cm]?ts|map)$/u;

// Developer tooling inside bundled dependencies that OpenClaw never loads.
const UNUSED_BUNDLED_PATHS = [
  // Trace viewer, recorder, dashboard and HTML report UIs. Only page.pause()/PWDEBUG,
  // show-trace, codegen and the Playwright CLI serve them; OpenClaw drives the browser API.
  "node_modules/playwright-core/lib/vite/",
  // WebP codec (and its license) for WebKit screenshots and screenshot comparison in the test
  // runner. OpenClaw drives only Chromium, which encodes WebP itself.
  "node_modules/playwright-core/lib/webp_codec.",
  // Agent skills copied by `playwright-cli install --skills`.
  "node_modules/playwright-core/lib/tools/skills/",
  // Agent skills for chrome-devtools-mcp clients; the MCP server never reads them.
  "node_modules/chrome-devtools-mcp/skills/",
  // Loaded only by the lighthouse_audit and memory snapshot tools, which the browser
  // plugin never calls (extensions/browser/src/browser/chrome-mcp-*.ts).
  "node_modules/chrome-devtools-mcp/build/src/third_party/lighthouse-devtools-mcp-bundle.js",
  "node_modules/chrome-devtools-mcp/build/src/third_party/devtools-heap-snapshot-worker.js",
];

// First-party bundles (notably @openclaw/ai) are staged after inventory generation.
export function isBundledDevelopmentFile(file) {
  return (
    file.startsWith("node_modules/") &&
    !file.startsWith("node_modules/@openclaw/") &&
    (BUNDLED_DEVELOPMENT_FILE_PATTERN.test(file) ||
      UNUSED_BUNDLED_PATHS.some((unused) => file.startsWith(unused)))
  );
}

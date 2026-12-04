// In each checkout: node --import ./scripts/tsx.mjs scripts/bench-control-ui-markdown.ts build NEW_DIR
// Then: node --import ./scripts/tsx.mjs scripts/bench-control-ui-markdown.ts compare BASE_DIR HEAD_DIR > results.json
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { build } from "vite";
import { resolvePlaywrightChromiumExecutablePath } from "../ui/src/test-helpers/playwright-chromium.ts";
import { startControlUiBenchGatewayServer } from "./lib/control-ui-bench-gateway-server.ts";
import { summarizeStreamingDistribution } from "./lib/control-ui-streaming-statistics.ts";

const [mode, ...directories] = process.argv.slice(2);
const modules = {
  prepareMessageMarkdown: "pages/chat/components/chat-message-text-preparation",
  messageMarkdownRenderOptions: "pages/chat/components/chat-message-bubble-presentation",
  toStreamingMarkdownDomParts: "components/markdown-live",
  streamingMarkdownState: "components/markdown-streaming-state",
  MarkdownDomReconciler: "lib/markdown-dom-reconciler",
};
const entry = "assets/markdown-bench.js";
if (mode === "build" && directories.length === 1) {
  const outDir = path.resolve(directories[0]!);
  await mkdir(outDir);
  await build({
    root: path.resolve("ui"),
    configFile: path.resolve("ui/vite.config.ts"),
    build: { outDir },
    plugins: [
      {
        name: "markdown-bench-entry",
        buildStart() {
          this.emitFile({
            type: "chunk",
            id: "virtual:markdown-bench",
            fileName: entry,
            preserveSignature: "strict",
          });
        },
        resolveId(id) {
          return id === "virtual:markdown-bench" ? "\0" + id : null;
        },
        load(id) {
          if (id === "\0virtual:markdown-bench") {
            return Object.entries(modules)
              .map(
                ([name, source]) =>
                  `export { ${name} } from ${JSON.stringify(path.resolve("ui/src", source + ".ts"))};`,
              )
              .join("\n");
          }
          return null;
        },
      },
    ],
  });
  // The Gateway hashes the document's real import map for CSP. Do not start the app or its transport.
  const index = path.join(outDir, "index.html");
  const html = await readFile(index, "utf8");
  const map = html.match(/<script type="importmap"[^>]*>[\s\S]*?<\/script>/u)?.[0];
  const root = html.match(/<html\b[^>]*>/u)?.[0];
  assert(root && map, "Missing Control UI build identity or module map");
  await writeFile(
    index,
    `<!doctype html>${root}<head>${map}</head><body><main class="chat-text"></main></body></html>`,
  );
} else if (mode === "compare" && directories.length === 2) {
  const resources = new AsyncDisposableStack();
  try {
    const executablePath = resolvePlaywrightChromiumExecutablePath(chromium.executablePath());
    const browser = await chromium.launch({ executablePath });
    resources.defer(() => browser.close());
    const pages = [];
    for (const directory of directories) {
      const server = await startControlUiBenchGatewayServer(directory);
      resources.defer(() => server.close());
      const page = await browser.newPage({ serviceWorkers: "block" });
      resources.defer(() => page.close());
      await page.goto(server.baseUrl);
      await page.evaluate((url) => import(url).then(() => true), "/" + entry);
      pages.push(page);
    }
    const samples = [];
    const load = os.loadavg();
    for (let pair = 0; pair < 39; pair++) {
      for (const scenario of ["colors", "bare", "mixed", "ordinary"] as const) {
        for (const streaming of [false, true]) {
          const key = [pair, scenario, Number(streaming)].join(":");
          const labels = Array.from({ length: 96 }, (_, i) => {
            const number = String(200000 + i);
            if (scenario === "ordinary") {
              return "item" + String(i).padStart(3, "0");
            }
            if (scenario === "bare" || (scenario === "mixed" && i % 2 === 0) || i % 4 === 1) {
              return "#" + number;
            }
            return "#ab" + number.slice(-4);
          });
          const prefix = `Run ${String(pair).padStart(3, "0")}${scenario[0]}${Number(streaming)}.`;
          const blocks = Array.from({ length: 12 }, (_, block) =>
            labels
              .slice(block * 8, block * 8 + 8)
              .map(
                (label, i) => `${scenario === "mixed" && i % 2 === 0 ? "PR" : "At"} **${label}**`,
              )
              .join("; "),
          );
          const text = [prefix, ...blocks].join("\n\n");
          const expected = labels.filter(
            (_, i) => scenario === "colors" || (scenario === "mixed" && i % 2 === 1),
          );
          for (const arm of pair % 2 ? [1, 0] : [0, 1]) {
            const data: {
              ms: number;
              tailChars: number;
              chunks: number;
              labels: (string | null)[];
              swatches: (string | null | undefined)[];
            } = await pages[arm]!.evaluate(
              async ({ entry: modulePath, key: messageKey, text: message, streaming: live }) => {
                const {
                  prepareMessageMarkdown,
                  messageMarkdownRenderOptions,
                  toStreamingMarkdownDomParts,
                  streamingMarkdownState,
                  MarkdownDomReconciler,
                } = await import(modulePath);
                const host = document.querySelector("main")!;
                const dom = new MarkdownDomReconciler(host);
                const options = { role: "assistant", isStreaming: live };
                const sources = live
                  ? Array.from({ length: Math.ceil(message.length / 64) }, (_, i) =>
                      message.slice(0, (i + 1) * 64),
                    )
                  : [message];
                let ms = 0,
                  tailChars = 0;
                try {
                  for (const source of sources) {
                    const start = performance.now();
                    const markdown = messageMarkdownRenderOptions(
                      "assistant",
                      { displayMarkdown: source },
                      source,
                      options,
                    );
                    const prepared = prepareMessageMarkdown(
                      source,
                      messageKey,
                      options,
                      markdown,
                      toStreamingMarkdownDomParts,
                    );
                    dom.update(messageKey, source, prepared.parts());
                    ms += performance.now() - start;
                    if (live) {
                      tailChars +=
                        source.length -
                        (streamingMarkdownState(messageKey)?.rendered?.markdown.length ?? 0);
                    }
                  }
                  return {
                    ms,
                    tailChars,
                    chunks: sources.length,
                    labels: [...host.querySelectorAll("strong")].map((el) => el.textContent),
                    swatches: [...host.querySelectorAll(".markdown-hex-color__swatch")].map(
                      (el) => el.parentElement?.textContent,
                    ),
                  };
                } finally {
                  dom.dispose();
                }
              },
              { entry: "/" + entry, key, text, streaming },
            );
            assert.deepEqual(data.labels, labels);
            assert.deepEqual(data.swatches, scenario === "bare" && arm === 0 ? labels : expected);
            if (pair >= 8) {
              samples.push({
                pair: pair - 8,
                arm,
                scenario,
                streaming,
                ms: data.ms,
                bytes: Buffer.byteLength(text),
                entries: labels.length,
                chunks: data.chunks,
                swatches: data.swatches.length,
                tailChars: data.tailChars,
              });
            }
          }
        }
      }
    }
    const stats = new Map<string, number[]>();
    for (const sample of samples) {
      const key = [sample.scenario, sample.streaming ? "stream" : "settled", sample.arm].join(":");
      const values = stats.get(key) ?? [];
      values.push(sample.ms);
      stats.set(key, values);
    }
    console.log(
      JSON.stringify(
        {
          browser: browser.version(),
          executablePath,
          node: process.version,
          cpu: os.cpus()[0]?.model,
          load,
          endLoad: os.loadavg(),
          directories,
          samples,
          summary: Object.fromEntries(
            [...stats].map(([key, values]) => [key, summarizeStreamingDistribution(values)]),
          ),
        },
        null,
        2,
      ),
    );
  } finally {
    await resources.disposeAsync();
  }
} else {
  throw new Error("Expected build NEW_DIR or compare BASE_DIR HEAD_DIR");
}

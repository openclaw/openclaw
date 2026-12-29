import { afterEach, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { RuntimeEnv } from "../runtime.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import {
  CONTEXT_WINDOW_HARD_MIN_TOKENS,
  evaluateContextWindowGuard,
} from "./context-window-guard.js";

const fetchWithSsrFGuard = vi.hoisted(() =>
  vi.fn<typeof import("../plugin-sdk/ssrf-runtime.js").fetchWithSsrFGuard>(),
);

vi.mock("../plugin-sdk/ssrf-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugin-sdk/ssrf-runtime.js")>()),
  fetchWithSsrFGuard,
}));

afterEach(() => {
  fetchWithSsrFGuard.mockReset();
});

it.each([CONTEXT_WINDOW_HARD_MIN_TOKENS - 1, CONTEXT_WINDOW_HARD_MIN_TOKENS])(
  "keeps Ollama failed-download eligibility aligned with the runtime at %i tokens",
  async (tokens) => {
    const { configureOllamaNonInteractive } = await loadBundledPluginFacade<{
      configureOllamaNonInteractive: (params: {
        nextConfig: OpenClawConfig;
        opts: { customBaseUrl: string; customModelId: string };
        runtime: RuntimeEnv;
      }) => Promise<OpenClawConfig>;
    }>({ pluginId: "ollama", artifactBasename: "api.js" });
    const paths: string[] = [];
    fetchWithSsrFGuard.mockImplementation(async ({ url, init }) => {
      const pathname = new URL(url).pathname;
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      paths.push(pathname);
      let response: Response;
      if (pathname === "/api/tags") {
        response = Response.json({ models: [{ name: "floor-probe:latest" }] });
      } else if (pathname === "/api/show") {
        expect(body).toMatchObject({ model: "floor-probe:latest" });
        response = Response.json({
          capabilities: ["completion"],
          model_info: { "llama.context_length": tokens },
        });
      } else if (pathname === "/api/pull") {
        expect(body).toMatchObject({ model: "missing-model" });
        response = new Response('{"error":"disk full"}\n', { status: 200 });
      } else {
        throw new Error(`Unexpected Ollama request: ${pathname}`);
      }
      return { response, finalUrl: url, release: async () => {} };
    });
    const result = configureOllamaNonInteractive({
      nextConfig: {},
      opts: { customBaseUrl: "http://127.0.0.1:11434", customModelId: "missing-model" },
      runtime: {
        log: () => undefined,
        error: () => undefined,
        exit: (code) => {
          throw new Error(`Unexpected runtime exit: ${code}`);
        },
      },
    });
    const guard = evaluateContextWindowGuard({ info: { tokens, source: "model" } });
    if (guard.shouldBlock) {
      await expect(result).rejects.toThrow("No usable Ollama chat models");
    } else {
      await expect(result).resolves.toMatchObject({
        agents: { defaults: { model: { primary: "ollama/floor-probe:latest" } } },
      });
    }
    expect(paths).toContain("/api/pull");
  },
);

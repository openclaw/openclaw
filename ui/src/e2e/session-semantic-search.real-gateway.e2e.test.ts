import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { waitForControlUiDocument } from "../../../src/commands/control-ui-handoff.ts";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../../src/config/runtime-snapshot.js";
import {
  appendTranscriptMessages,
  createSessionEntryWithTranscript,
} from "../../../src/config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../../src/config/types.openclaw.js";
import { ensureGatewayOwnerProfile } from "../../../src/state/user-profiles.js";
import { captureEnv, setTestEnvValue } from "../../../src/test-utils/env.js";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../../test/helpers/openclaw-test-instance.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.ts";
import { createRequireRecord } from "../../../test/helpers/record.js";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { takeControlUiViewportScreenshot } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { observeLayoutShifts } from "../test-helpers/control-ui-layout-shift.ts";
import { enterControlUiSession } from "../test-helpers/control-ui-session-entry.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

// Live proof: semantic session search through a real Gateway, memory index and embedding
// provider. Point it at any OpenAI-compatible `/v1/embeddings` endpoint, for example a
// local `llama-server --embedding` with EmbeddingGemma.
const embeddingsBaseUrl = process.env.OPENCLAW_E2E_EMBEDDINGS_BASE_URL?.trim();
const embeddingsModel = process.env.OPENCLAW_E2E_EMBEDDINGS_MODEL?.trim() || "embeddinggemma";
const embeddingsApiKey = process.env.OPENCLAW_E2E_EMBEDDINGS_API_KEY?.trim() || "unused";
const captureEnabled = process.env.OPENCLAW_CAPTURE_UI_PROOF === "1";
const requireRecord = createRequireRecord("record", "expected-object-value");
// Polish inflects nouns: "ogrzewania" (genitive) does not match "Ogrzewanie" (nominative).
const query = "ogrzewania";
const fixtures = [
  {
    key: "agent:main:heating-quote",
    label: "Boiler service quote",
    ageMs: 3_600_000,
    text: "Koszt przeglądu kotła przed sezonem ogrzewania to 350 zł.",
  },
  {
    key: "agent:main:heating-plan",
    label: "Winter heating schedule",
    ageMs: 86_400_000,
    text: "Ogrzewanie w tygodniu od 6:00 do 22:00, w weekend dłużej. Grzejniki w salonie na 21 stopni.",
  },
  {
    key: "agent:main:train-trip",
    label: "Train to Kraków",
    ageMs: 2 * 86_400_000,
    text: "Pociąg do Krakowa odjeżdża o 7:15, bilety są już kupione.",
  },
  {
    key: "agent:main:groceries",
    label: "Weekend groceries",
    ageMs: 3 * 86_400_000,
    text: "Kup mleko, chleb, jajka i masło na sobotnie śniadanie.",
  },
] as const;
const relatedKey = "agent:main:heating-plan";
const relatedText = "Grzejniki w salonie na 21 stopni.";
const literalKey = "agent:main:heating-quote";
let instance: OpenClawTestInstance | undefined;

type SearchObservation = {
  mode: unknown;
  elapsedMs?: number;
  ok?: boolean;
  semantic?: unknown;
  results?: unknown[];
  semanticResults?: unknown[];
};

async function seedSessions(owner: OpenClawTestInstance, config: OpenClawConfig) {
  const profile = ensureGatewayOwnerProfile("Synthetic Search Viewer", { env: owner.env });
  const now = Date.now();
  for (const fixture of fixtures) {
    const sessionId = randomUUID();
    const target = { agentId: "main", sessionKey: fixture.key, env: owner.env };
    const created = await createSessionEntryWithTranscript(
      target,
      () => ({
        ok: true,
        entry: {
          sessionId,
          updatedAt: now - fixture.ageMs,
          label: fixture.label,
          visibility: "shared",
          createdActor: { type: "human" as const, source: "profile" as const, id: profile.id },
        },
      }),
      { cwd: owner.state.workspaceDir },
    );
    expect(created.ok, "fixture session creation").toBe(true);
    const appended = await appendTranscriptMessages(
      { ...target, sessionId },
      {
        config,
        cwd: owner.state.workspaceDir,
        messages: [
          {
            message: {
              role: "user",
              content: [{ type: "text", text: fixture.text }],
              timestamp: now - fixture.ageMs,
            },
            now: now - fixture.ageMs,
          },
        ],
      },
    );
    expect(appended).toHaveLength(1);
  }
}

const suite = createControlUiE2eSuite({
  name: "Control UI semantic session search with a real Gateway and embeddings",
  startServerBeforeBrowser: true,
  async startServer() {
    if (!embeddingsBaseUrl) {
      throw new Error("OPENCLAW_E2E_EMBEDDINGS_BASE_URL is required");
    }
    const owner = await createOpenClawTestInstance({
      name: "session-semantic-search",
      env: { OPENCLAW_TEST_MINIMAL_GATEWAY: undefined, VITEST: undefined },
    });
    instance = owner;
    const proxyEnv = captureEnv(["NO_PROXY", "no_proxy"]);
    const embeddingsHost = new URL(embeddingsBaseUrl).host;
    const noProxy = [
      process.env.NO_PROXY,
      process.env.no_proxy,
      `127.0.0.1:${owner.port}`,
      `localhost:${owner.port}`,
      embeddingsHost,
    ]
      .filter(Boolean)
      .join(",");
    for (const key of ["NO_PROXY", "no_proxy"]) {
      setTestEnvValue(key, noProxy);
      owner.env[key] = noProxy;
    }
    try {
      await mkdir(owner.state.workspaceDir, { recursive: true });
      const config: OpenClawConfig = {
        gateway: {
          port: owner.port,
          auth: { mode: "token", token: owner.gatewayToken },
          controlUi: { enabled: true },
        },
        cron: { enabled: false },
        // Session memory comes from the default memory-core plugin and its existing
        // configuration; semantic search adds no setting of its own.
        memory: {
          search: {
            provider: "openai-compatible",
            model: embeddingsModel,
            remote: { baseUrl: embeddingsBaseUrl, apiKey: embeddingsApiKey },
          },
        },
        plugins: {
          allow: ["memory-core"],
          slots: { memory: "memory-core" },
          entries: { "memory-core": { enabled: true } },
        },
        agents: {
          ownership: "explicit",
          defaults: {
            workspace: owner.state.workspaceDir,
            model: "fixture/search-model",
            modelPolicy: { allow: ["fixture/*"] },
          },
          entries: { main: { identity: { name: "Synthetic assistant" } } },
        },
        models: {
          catalogRefresh: { enabled: false },
          providers: {
            fixture: {
              api: "openai-completions",
              apiKey: "synthetic-no-inference-key",
              baseUrl: "http://127.0.0.1:9/v1",
              models: [
                {
                  id: "search-model",
                  name: "Synthetic search model",
                  reasoning: false,
                  input: ["text"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 8192,
                  maxTokens: 1024,
                },
              ],
            },
          },
        },
      };
      await owner.state.writeConfig(config);
      setRuntimeConfigSnapshot(config);
      try {
        await seedSessions(owner, config);
      } finally {
        clearRuntimeConfigSnapshot();
      }
      // Build the session memory index with the configured provider before startup.
      const indexed = await owner.cli([
        "memory",
        "index",
        "--agent",
        "main",
        "--force",
        "--verbose",
      ]);
      await writeFile(
        path.join(suite.artifactDir, "memory-index.log"),
        `${indexed.stdout}\n${indexed.stderr}`,
      );
      expect(indexed.code, indexed.stderr).toBe(0);
      await owner.startGateway();
      return {
        baseUrl: `http://127.0.0.1:${owner.port}/`,
        close: () =>
          runQaGatewayFixture(
            () => owner.cleanup(),
            () => proxyEnv.restore(),
          ),
      };
    } catch (error) {
      const diagnostics = path.join(suite.artifactDir, "gateway-setup.log");
      await writeFile(
        diagnostics,
        (String(error) + "\n" + owner.logs())
          .replaceAll(owner.gatewayToken, "[redacted fixture token]")
          .replaceAll(owner.hookToken, "[redacted fixture token]"),
      );
      return await runQaGatewayFixture(
        async (): Promise<never> => {
          throw new Error(`Gateway setup failed; sanitized diagnostics: ${diagnostics}`, {
            cause: error,
          });
        },
        () => owner.cleanup(),
        () => proxyEnv.restore(),
      );
    }
  },
});

function observeSearches(page: Page, searches: SearchObservation[]) {
  page.on("websocket", (socket) => {
    const pending = new Map<string, SearchObservation & { startedMs: number }>();
    socket.on("framesent", ({ payload }) => {
      const frame = requireRecord(JSON.parse(payload.toString()));
      if (frame.type !== "req" || frame.method !== "sessions.search") {
        return;
      }
      const params = requireRecord(frame.params);
      const entry = { mode: params.mode, startedMs: performance.now() };
      searches.push(entry);
      pending.set(String(frame.id), entry);
    });
    socket.on("framereceived", ({ payload }) => {
      const frame = requireRecord(JSON.parse(payload.toString()));
      const entry = frame.type === "res" ? pending.get(String(frame.id)) : undefined;
      if (!entry) {
        return;
      }
      pending.delete(String(frame.id));
      const body = isRecord(frame.payload) ? frame.payload : {};
      Object.assign(entry, {
        elapsedMs: Math.round(performance.now() - entry.startedMs),
        ok: frame.ok === true,
        semantic: body.semantic,
        results: Array.isArray(body.results)
          ? body.results.map((hit) => (isRecord(hit) ? hit.sessionKey : null))
          : undefined,
        semanticResults: Array.isArray(body.semanticResults)
          ? body.semanticResults.map((hit) =>
              isRecord(hit) ? { sessionKey: hit.sessionKey, score: hit.score } : null,
            )
          : undefined,
      });
    });
  });
}

async function openAuthenticated(page: Page) {
  const uiDocument = await waitForControlUiDocument({
    url: suite.server.baseUrl,
    timeoutMs: 60_000,
  });
  expect(uiDocument.ready, uiDocument.ready ? "ready" : uiDocument.reason).toBe(true);
  expect.assert(instance);
  const handoff = await instance.cli(["dashboard", "--json"]);
  const result = requireRecord(JSON.parse(handoff.stdout));
  expect(handoff.code).toBe(0);
  expect.assert(typeof result.browserUrl === "string");
  const url = new URL("/chat/main", suite.server.baseUrl);
  url.hash = new URL(result.browserUrl).hash;
  expect((await page.goto(url.href))?.status()).toBe(404);
  await enterControlUiSession(page);
  await waitForControlUiGatewayReady(page);
  await page.locator(".shell").waitFor({ state: "visible" });
}

async function capture(page: Page, name: string, surface: Locator, content: Locator[]) {
  if (captureEnabled) {
    await writeFile(
      path.join(suite.artifactDir, name),
      await takeControlUiViewportScreenshot(page, surface, content),
    );
  }
}

async function expectOpenedRelatedConversation(page: Page) {
  await page.waitForURL(/\/chat\/main\/heating-plan/);
  await page.getByText(relatedText).first().waitFor({ timeout: 30_000 });
}

const settledSemantic = (searches: SearchObservation[]) =>
  searches.find((entry) => entry.mode === "semantic" && entry.elapsedMs !== undefined);

suite.define(() => {
  it.skipIf(!embeddingsBaseUrl)(
    "finds the inflected conversation by meaning in the palette and Threads",
    async () => {
      const report: Record<string, unknown> = { query, embeddingsModel };
      try {
        await suite.withPage(
          { serviceWorkers: "block", locale: "en-US", viewport: { width: 1280, height: 900 } },
          async ({ page }) => {
            const searches: SearchObservation[] = [];
            observeSearches(page, searches);
            await openAuthenticated(page);
            await page.keyboard.press("ControlOrMeta+K");
            const palette = page.locator(".cmd-palette");
            await palette.locator(".cmd-palette__input").fill(query);
            const related = palette
              .getByRole("option")
              .filter({ hasText: "Winter heating schedule" });
            await related.waitFor({ timeout: 30_000 });
            await expect.poll(() => palette.getByText("Related by meaning").count()).toBe(1);
            await capture(page, "palette-1280.png", palette, [related]);
            const semantic = settledSemantic(searches);
            report.palette = searches;
            expect(semantic?.ok).toBe(true);
            // `partial` is the memory provider's own coverage report (for example a pending
            // background sync); both statuses render related sessions.
            expect(["ok", "partial"]).toContain(semantic?.semantic);
            expect.assert(instance);
            const status = await instance.cli(["memory", "status", "--agent", "main", "--json"]);
            report.memoryStatus = status.code === 0 ? JSON.parse(status.stdout) : status.stderr;
            const keys = (semantic?.semanticResults ?? []).map((hit) =>
              isRecord(hit) ? hit.sessionKey : null,
            );
            // The literal match also ranks by meaning; the UI shows it once, above.
            expect(keys[0] === relatedKey || keys[1] === relatedKey).toBe(true);
            expect(
              searches.find((entry) => entry.mode === undefined && entry.elapsedMs)?.results,
            ).toEqual([literalKey]);
            await related.click();
            await expectOpenedRelatedConversation(page);
          },
        );
        const layout: Record<string, unknown>[] = [];
        report.threads = layout;
        for (const width of [1280, 820, 400]) {
          await suite.withPage(
            { serviceWorkers: "block", locale: "en-US", viewport: { width, height: 900 } },
            async ({ page }) => {
              const searches: SearchObservation[] = [];
              observeSearches(page, searches);
              await openAuthenticated(page);
              await page.goto(new URL("sessions", suite.server.baseUrl).href);
              const search = page.getByRole("search", { name: "Search chats" });
              await search.getByRole("button", { name: "Search chats" }).click();
              const input = search.getByRole("searchbox");
              await input.fill(query);
              await page.locator(".session-data-row").first().waitFor();
              const shifts = await observeLayoutShifts(page);
              await input.press("Enter");
              const group = page.getByRole("group", { name: "Related by meaning" });
              await group
                .locator(".sessions-transcript-search__result")
                .filter({ hasText: "Winter heating schedule" })
                .waitFor({ timeout: 30_000 });
              await expect.poll(() => settledSemantic(searches)?.ok).toBe(true);
              // Let any late rendering settle before reading the observer.
              await page.waitForTimeout(1_500);
              const result = await shifts.evaluate((probe) => probe.read());
              await shifts.evaluate((probe) => probe.stop());
              await writeFile(
                path.join(suite.artifactDir, `threads-layout-${width}.json`),
                JSON.stringify(result, null, 2),
              );
              layout.push({ width, cls: result.value, entries: result.entries.length, searches });
              await capture(
                page,
                `threads-${width}.png`,
                page.locator(".sessions-transcript-search").first(),
                [group],
              );
              expect(result.value, `Threads layout shift at ${width}px`).toBe(0);
              await group
                .locator(".sessions-transcript-search__result")
                .filter({ hasText: "Winter heating schedule" })
                .click();
              await expectOpenedRelatedConversation(page);
            },
          );
        }
      } finally {
        await writeFile(
          path.join(suite.artifactDir, "semantic-proof.json"),
          JSON.stringify(report, null, 2),
        );
      }
    },
  );
});

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import type { SessionsSearchResult } from "../../../packages/gateway-protocol/src/index.js";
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
import type { SessionsListResult } from "../api/types.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { takeControlUiViewportScreenshot } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { enterControlUiSession } from "../test-helpers/control-ui-session-entry.ts";
import { ControlUiWebSocketFrames } from "../test-helpers/control-ui-websocket-frames.ts";
import { connectChatGateway } from "./chat-real-gateway.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { selectAllSidebarSessions } from "./sidebar-navigation.test-support.ts";

const requireRecord = createRequireRecord("record", "expected-object-value");
const agentIds = ["main", "second", "third", "fourth", "fifth"];
const recentSessionCount = 205;
const commonMatchCount = 30;
const commonQuery = "orchardglow";
const uniqueQuery = "copperfinch";
const targetKey = "agent:fifth:search-proof-12345678-0000-4000-8000-000000000001";
const targetLabel = "Per-session communication controls in UI";
const targetMessage =
  "The copperfinch observatory uses cross-agent message routing beside the violet lantern.";
const untitledKey = "agent:fifth:search-without-stored-title";
const untitledFirstMessage = "Plan the observatory opening";
const untitledMatch = "The starlamp arrives on Friday.";
const visibleClue = "Gardening starts tomorrow.";
const excerptFixtures = [
  {
    key: "agent:fifth:excerpt-a",
    label: "Photo backup script",
    text: "… 3. **Monthly restore test.** Pick ten random photos and open them from the copy.\n\n## The nightly job\n\n```bash\n#!/usr/bin/env bash\nset -euo pipefail\nsrc=/volume1/photos\ndst=/volume2/backup/photos\nrestic -r backup --tag nightly …",
  },
  {
    key: "agent:fifth:excerpt-b",
    label: "Nightly backup checklist",
    text: "Review the backup checklist and confirm each step runs cleanly every night before we rotate old snapshots with restic backup.",
  },
  {
    key: "agent:fifth:excerpt-c",
    label: "Wide letter line test",
    text: `${"W".repeat(32)} restic backup.`,
  },
  {
    key: "agent:fifth:excerpt-d",
    label: "Nonadjacent term order",
    text: `Photos index. ${"checklist ".repeat(20)}restic protects photos.`,
  },
  {
    key: "agent:fifth:excerpt-e",
    label: "Interior CJK match",
    text: `${"checklist ".repeat(20)}前置き青森県完了`,
  },
  {
    key: "agent:fifth:excerpt-f",
    label: "Recovered typo note",
    text: `Rotation schedule. ${"checklist ".repeat(20)}telemetrized rotation check`,
  },
  {
    key: "agent:fifth:excerpt-g",
    label: "Markdown link preview",
    text: `${"checklist ".repeat(25)}[Read these short notes about safely restoring backups using mdlinkword](https://example.com/run(restore)/guide?${"track=1&".repeat(15)})`,
  },
  {
    key: "agent:fifth:excerpt-i",
    label: "Hyphenated term order",
    text: `Harbor lanterns light the pier. ${"checklist ".repeat(20)}lantern-harbor opens the pier`,
  },
  {
    key: "agent:fifth:excerpt-j",
    label: "Opening already fits",
    text: `kestrel protects our meadow. ${"checklist ".repeat(20)}kestrel meadow`,
  },
  {
    key: "agent:fifth:excerpt-k",
    label: "Distant term order",
    text: `${"checklist ".repeat(10)}sparrow ${"checklist ".repeat(18)}orchard notes`,
  },
  {
    key: "agent:fifth:excerpt-l",
    label: "Image address preview",
    text: `${"checklist ".repeat(25)}![diagram](https://example.com/mdimageword.png)`,
  },
  {
    key: "agent:fifth:excerpt-m",
    label: "Word beside a link",
    text: `${"checklist ".repeat(25)}walnuts [guide](https://example.com/pecanpie)`,
  },
  {
    key: "agent:fifth:excerpt-n",
    label: "Decomposed accent note",
    text: `${"checklist ".repeat(20)}Mu\u0308nchen ${"timetable ".repeat(4)}railcard`,
  },
  {
    key: "agent:fifth:excerpt-o",
    label: "Words split by dots",
    text: `${"checklist ".repeat(20)}tulip${".".repeat(180)}harvest`,
  },
  {
    key: "agent:fifth:excerpt-p",
    label: "Two links in a row",
    text: `${"checklist ".repeat(20)}apricots [album](https://example.com/apricots) [guide](https://example.com/bluebell)`,
  },
  {
    key: "agent:fifth:excerpt-q",
    label: "Word outside the snippet",
    text: `falcon ${"checklist ".repeat(30)}glacier ${"timetable ".repeat(80)}lantern`,
  },
  {
    key: "agent:fifth:excerpt-r",
    label: "Wide word before the match",
    text: `${"checklist ".repeat(20)}${"W".repeat(23)} ${"W".repeat(30)}`,
  },
  {
    key: "agent:fifth:excerpt-t",
    label: "Right to left note",
    text: "راجع قائمة النسخ الاحتياطي وتأكد من أن كل خطوة تعمل كل ليلة قبل أن نحذف اللقطات القديمة باستخدام الأداة المناسبة ثم أغلق النافذة وارجع إلى القائمة وراجع السجل في الصباح",
  },
  {
    key: "agent:fifth:excerpt-s",
    label: "Two long narrow words",
    text: `${"notes ".repeat(30)}${"i".repeat(80)} ${"l".repeat(80)}`,
  },
  {
    key: "agent:fifth:excerpt-u",
    label: "Links that touch other words",
    text: `${"checklist ".repeat(20)}[album](https://example.com/a)[gladiolus](https://example.com/b)marigold`,
  },
  {
    key: "agent:fifth:excerpt-v",
    label: "Code that touches a letter",
    text: "Config sample: x:`snapdragon`x is valid.",
  },
  {
    key: "agent:fifth:excerpt-w",
    label: "Written line breaks",
    text: `${"a&#10;".repeat(14)}then the evening walk beside the river showed us one peregrine over the old bridge`,
  },
  {
    key: "agent:fifth:excerpt-x",
    label: "Word cut at the edge",
    text: `marsh ${"i".repeat(147)} herontools later heron`,
  },
  {
    key: "agent:fifth:excerpt-y",
    label: "Label repeated with its address",
    text: `[osprey](https://example.com/teal "osprey nest") nest ${"checklist ".repeat(20)}meadow-osprey stays open beside the meadow`,
  },
  {
    key: "agent:fifth:excerpt-z",
    label: "Wide word before more text",
    text: `${"checklist ".repeat(20)}${"W".repeat(30)} followed by more text that wraps onto a third line`,
  },
  {
    key: "agent:fifth:excerpt-link-cut",
    label: "Link cut after its address",
    text: `${"checklist ".repeat(11)}see [guide](<https://example.com/go/numbat-notes>) before the next step`,
  },
  {
    key: "agent:fifth:excerpt-clue",
    label: "Clue beside a hidden title",
    text: visibleClue,
    laterText: '[Guide](https://example.com/docs "gardening fertilized")',
  },
  {
    key: "agent:fifth:excerpt-h",
    label: "Archived backup note",
    text: `${"checklist ".repeat(25)}archivelate backup note`,
    archived: true,
  },
] as const;
const scope = {
  includeGlobal: false,
  includeUnknown: false,
  configuredAgentsOnly: true,
  excludeSubagents: true,
  excludeCron: true,
  excludeSystem: true,
  excludeDock: true,
};
const captureEnabled = process.env.OPENCLAW_CAPTURE_UI_PROOF === "1";
let instance: OpenClawTestInstance | undefined;
let client: Awaited<ReturnType<typeof connectChatGateway>>;

type RpcObservation = {
  method: string;
  params: Record<string, unknown>;
  startedMs: number;
  elapsedMs?: number;
  ok?: boolean;
  responseBytes?: number;
  resultCount?: number;
  resultKeys?: unknown[];
  sessionKeys?: unknown[];
  rowsRevision?: unknown;
  rowsUnchanged?: boolean;
  rowsDelta?: unknown;
  truncated?: boolean;
  indexing?: boolean;
  archivedTranscriptsExcluded?: number;
};

async function seedSessions(owner: OpenClawTestInstance, config: OpenClawConfig) {
  const profile = ensureGatewayOwnerProfile("Synthetic Search Viewer", { env: owner.env });
  const now = Date.now();
  const recent = Array.from({ length: recentSessionCount }, (_, index) => ({
    agentId: agentIds[index % agentIds.length]!,
    key: `agent:${agentIds[index % agentIds.length]}:search-roster-${index}`,
    label: `Synthetic conversation ${index + 1}`,
    updatedAt: now - index * 1000,
    text:
      index < commonMatchCount
        ? `The ${commonQuery} sample is recorded for this conversation.`
        : null,
  }));
  const fixtures = [
    ...recent,
    {
      agentId: "fifth",
      key: targetKey,
      label: targetLabel,
      updatedAt: now - 7 * 86_400_000,
      text: targetMessage,
    },
    {
      agentId: "fifth",
      key: untitledKey,
      label: undefined,
      updatedAt: now - 8 * 86_400_000,
      text: untitledFirstMessage,
      laterText: untitledMatch,
    },
    ...excerptFixtures.map((fixture, index) => ({
      agentId: "fifth",
      key: fixture.key,
      label: fixture.label,
      updatedAt: now - (9 + index) * 86_400_000,
      text: fixture.text,
      laterText: "laterText" in fixture ? fixture.laterText : undefined,
      archived: "archived" in fixture,
    })),
  ];
  const fixturesByAgent = fixtures.toSorted(
    (left, right) => agentIds.indexOf(left.agentId) - agentIds.indexOf(right.agentId),
  );
  for (const fixture of fixturesByAgent) {
    const sessionId = randomUUID();
    const target = { agentId: fixture.agentId, sessionKey: fixture.key, env: owner.env };
    const created = await createSessionEntryWithTranscript(
      target,
      () => ({
        ok: true,
        entry: {
          sessionId,
          updatedAt: fixture.updatedAt,
          label: fixture.label,
          visibility: "shared",
          ...("archived" in fixture && fixture.archived ? { archivedAt: fixture.updatedAt } : {}),
          ...(fixture.key === targetKey
            ? {
                category: "HOME ASSISTANT",
                spawnedBy: "agent:main:search-roster-0",
                parentSessionKey: "agent:main:search-roster-0",
                createdVia: "spawn" as const,
                createdActor: { type: "agent" as const, id: "main" },
              }
            : {
                createdActor: {
                  type: "human" as const,
                  source: "profile" as const,
                  id: profile.id,
                },
              }),
        },
      }),
      { cwd: owner.state.workspaceDir },
    );
    expect(created.ok, "canonical fixture session creation").toBe(true);
    if (fixture.text) {
      const texts = [fixture.text];
      if ("laterText" in fixture && fixture.laterText) {
        texts.push(fixture.laterText);
      }
      const appended = await appendTranscriptMessages(
        { ...target, sessionId },
        {
          config,
          cwd: owner.state.workspaceDir,
          messages: texts.map((text, index) => ({
            message: {
              role: "user",
              content: [{ type: "text", text }],
              timestamp: fixture.updatedAt + index,
            },
            now: fixture.updatedAt + index,
          })),
        },
      );
      expect(appended).toHaveLength(texts.length);
    }
  }
}

const suite = createControlUiE2eSuite({
  name: "Control UI command palette search with a real Gateway",
  startServerBeforeBrowser: true,
  resources: {
    async run(signal) {
      expect.assert(instance);
      client = await connectChatGateway(instance, signal);
    },
    async close() {
      await client?.stopAndWait();
    },
  },
  async startServer() {
    const owner = await createOpenClawTestInstance({
      name: "command-palette-search",
      env: { OPENCLAW_TEST_MINIMAL_GATEWAY: undefined, VITEST: undefined },
    });
    instance = owner;
    const proxyEnv = captureEnv(["NO_PROXY", "no_proxy"]);
    const noProxy = [
      process.env.NO_PROXY,
      process.env.no_proxy,
      `127.0.0.1:${owner.port}`,
      `localhost:${owner.port}`,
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
        plugins: { enabled: false },
        agents: {
          ownership: "explicit",
          defaults: {
            workspace: owner.state.workspaceDir,
            model: "fixture/search-model",
            modelPolicy: { allow: ["fixture/*"] },
          },
          entries: Object.fromEntries(
            agentIds.map((id) => [id, { identity: { name: `Synthetic ${id} assistant` } }]),
          ),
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
      const sanitized = (String(error) + "\n" + owner.logs())
        .replaceAll(owner.gatewayToken, "[redacted fixture token]")
        .replaceAll(owner.hookToken, "[redacted fixture token]");
      const failure = new Error(`Gateway setup failed; sanitized diagnostics: ${diagnostics}`);
      return await runQaGatewayFixture(
        async (): Promise<never> => {
          await writeFile(diagnostics, sanitized);
          await writeFile(
            path.join(suite.artifactDir, "gateway-readiness.json"),
            JSON.stringify(
              owner.readiness.map(({ logs: _logs, ...receipt }) => receipt),
              null,
              2,
            ),
          );
          throw failure;
        },
        () => owner.cleanup(),
        () => proxyEnv.restore(),
      );
    }
  },
});

function observeSearchTraffic(page: Page, rpc: RpcObservation[]) {
  page.on("websocket", (socket) => {
    const observedFrames = new ControlUiWebSocketFrames();
    socket.on("close", () => observedFrames.dispose());
    const pending = new Map<string, RpcObservation>();
    socket.on("framesent", ({ payload }) => {
      observedFrames.sent(payload);
      const frame = requireRecord(JSON.parse(payload.toString()));
      if (
        frame.type !== "req" ||
        typeof frame.id !== "string" ||
        typeof frame.method !== "string"
      ) {
        return;
      }
      if (
        ![
          "sessions.search",
          "sessions.list",
          "sessions.create",
          "sessions.patch",
          "chat.send",
          "agent",
        ].includes(frame.method)
      ) {
        return;
      }
      const metric: RpcObservation = {
        method: frame.method,
        params: frame.method.startsWith("sessions.") ? requireRecord(frame.params) : {},
        startedMs: performance.now(),
      };
      rpc.push(metric);
      pending.set(frame.id, metric);
    });
    socket.on("framereceived", ({ payload }) => {
      const observed = observedFrames.received(payload);
      if (!observed?.complete) {
        return;
      }
      const frame = requireRecord(JSON.parse(observed.text));
      const metric =
        frame.type === "res" && typeof frame.id === "string" ? pending.get(frame.id) : undefined;
      if (!metric) {
        return;
      }
      metric.elapsedMs = performance.now() - metric.startedMs;
      metric.ok = frame.ok === true;
      metric.responseBytes = Buffer.byteLength(payload);
      const body = isRecord(frame.payload) ? frame.payload : {};
      if (Array.isArray(body.results)) {
        metric.resultCount = body.results.length;
        metric.resultKeys = body.results.map((hit) => (isRecord(hit) ? hit.sessionKey : null));
      }
      if (Array.isArray(body.sessions)) {
        metric.sessionKeys = body.sessions.map((row) => (isRecord(row) ? row.key : null));
      }
      metric.rowsRevision = body.rowsRevision;
      metric.rowsUnchanged = body.rowsUnchanged === true;
      metric.rowsDelta = body.rowsDelta;
      metric.truncated = body.truncated === true;
      metric.indexing = body.indexing === true;
      metric.archivedTranscriptsExcluded =
        typeof body.archivedTranscriptsExcluded === "number" ? body.archivedTranscriptsExcluded : 0;
      if (typeof frame.id === "string") {
        pending.delete(frame.id);
      }
    });
    socket.on("close", () => {
      pending.clear();
    });
  });
}

suite.define(() => {
  it("finds a grouped spawned conversation beyond the roster and treats a full result page as success", async () => {
    if (!instance) {
      throw new Error("Gateway fixture is not running");
    }
    const owner = instance;
    const rpc: RpcObservation[] = [];
    let queryCount = 0;
    const assets: Array<{ path: string; servedSha256: string; builtSha256: string }> = [];
    const screenshots: string[] = [];
    let passed = false;
    const artifactDir = suite.artifactDir;
    try {
      const uiDocument = await waitForControlUiDocument({
        url: suite.server.baseUrl,
        timeoutMs: 60_000,
        onPending: () => console.log("[search-proof] waiting for the preparing UI document"),
      });
      if (!uiDocument.ready) {
        console.log(
          "[search-proof] document readiness failed",
          JSON.stringify({
            document: uiDocument,
            gateway: owner.readiness.map(({ logs: _logs, ...receipt }) => receipt),
          }),
        );
      }
      expect(uiDocument.ready, uiDocument.ready ? "ready" : uiDocument.reason).toBe(true);
      const handoff = await owner.cli(["dashboard", "--json"]);
      const result = requireRecord(JSON.parse(handoff.stdout));
      expect(
        handoff.code,
        typeof result.reason === "string" ? result.reason : "isolated dashboard handoff",
      ).toBe(0);
      const browserUrl = result.browserUrl;
      if (typeof browserUrl !== "string") {
        throw new Error("Dashboard did not return a browser handoff");
      }
      const url = new URL("/chat/main", suite.server.baseUrl);
      url.hash = new URL(browserUrl).hash;
      await suite.withPage(
        {
          serviceWorkers: "block",
          locale: "en-US",
          viewport: { width: 1280, height: 900 },
          ...(captureEnabled
            ? { recordVideo: { dir: artifactDir, size: { width: 1280, height: 900 } } }
            : {}),
        },
        async ({ page }) => {
          observeSearchTraffic(page, rpc);
          expect((await page.goto(url.href))?.status()).toBe(404);
          await enterControlUiSession(page);
          await waitForControlUiGatewayReady(page);
          await page.locator(".shell").waitFor({ state: "visible" });
          await expect
            .poll(() =>
              rpc.some(
                (metric) => metric.method === "sessions.list" && metric.elapsedMs !== undefined,
              ),
            )
            .toBe(true);
          await expect.poll(() => rpc.every((metric) => metric.elapsedMs !== undefined)).toBe(true);

          const scripts = await page
            .locator('script[type="module"][src]')
            .evaluateAll((elements) =>
              elements.map((element) => new URL((element as HTMLScriptElement).src).pathname),
            );
          const builtIndex = await readFile(
            path.join(process.cwd(), "dist/control-ui/index.html"),
            "utf8",
          );
          const builtScripts = [
            ...builtIndex.matchAll(/<script[^>]+src="(?:\.\/|\/)?(assets\/[^"]+\.js)"/gu),
          ].map((match) => `/${match[1]}`);
          expect(builtScripts.length).toBeGreaterThan(0);
          expect(scripts).toEqual(builtScripts);
          for (const script of scripts) {
            expect(script).toMatch(/^\/assets\/[^/]+\.js$/u);
            const served = await page.request.get(new URL(script, suite.server.baseUrl).href);
            expect(served.status()).toBe(200);
            const built = await readFile(
              path.join(process.cwd(), "dist/control-ui", script.slice(1)),
            );
            const servedSha256 = createHash("sha256")
              .update(await served.body())
              .digest("hex");
            const builtSha256 = createHash("sha256").update(built).digest("hex");
            assets.push({ path: script, servedSha256, builtSha256 });
            expect(servedSha256).toBe(builtSha256);
          }
          const capture = async (filename: string, surface: Locator, content: Locator[]) => {
            if (captureEnabled) {
              await writeFile(
                path.join(artifactDir, filename),
                await takeControlUiViewportScreenshot(page, surface, content),
              );
              screenshots.push(filename);
            }
          };
          await page.keyboard.press("ControlOrMeta+K");
          const palette = page.locator(".cmd-palette");
          const input = palette.getByRole("textbox", {
            name: "Search…",
            exact: true,
          });
          const results = palette.locator(".cmd-palette__results");
          const emptyState = palette.locator(".cmd-palette__no-results");
          await input.waitFor();
          await expect
            .poll(
              async () => {
                const { indexing, results: hits } = await client.request<SessionsSearchResult>(
                  "sessions.search",
                  {
                    query: "recorded",
                    limit: 1,
                    scope,
                  },
                );
                return !indexing && hits.length === 1;
              },
              { message: "seeded transcript index is ready for palette search" },
            )
            .toBe(true);
          const metadataReceipts = new Map<string, { revision: string; keys: string[] }>();
          const search = async (
            query: string,
            expectedHits: number,
            filename: string,
            metadataKeys: string[] = [],
            extraSearches = 0,
          ) => {
            const noMatches = expectedHits === 0 && metadataKeys.length === 0;
            const start = rpc.length;
            await input.fill(query);
            await expect
              .poll(
                () => rpc.slice(start).filter((entry) => entry.method === "sessions.search").length,
              )
              .toBeGreaterThan(0);
            await expect
              .poll(() => rpc.slice(start).every((entry) => entry.elapsedMs !== undefined))
              .toBe(true);
            await expect.poll(() => results.getAttribute("aria-busy")).toBe("false");
            const notices = await palette
              .locator(".cmd-palette__search")
              .getByRole("status")
              .allTextContents();
            const traffic = rpc.slice(start);
            const searches = traffic.filter((entry) => entry.method === "sessions.search");
            const listRequests = traffic.filter((entry) => entry.method === "sessions.list");
            const queryLists = listRequests.filter((entry) => entry.params.search === query);
            const metadata = queryLists.filter((entry) => entry.params.archived === undefined);
            const archived = queryLists.filter((entry) => entry.params.archived === true);
            const visibleResults = await results.getByRole("option").count();
            queryCount += 2 + extraSearches;
            await capture(filename, palette, [input, visibleResults === 0 ? emptyState : results]);
            expect(searches).toHaveLength(2 + extraSearches);
            expect(searches[1]).toMatchObject({
              params: { query, limit: 25, scope: { ...scope, archived: true } },
              ok: true,
              resultCount: 0,
            });
            for (const retry of searches.slice(2)) {
              expect(retry.params.scope).toEqual(scope);
            }
            const response = searches[0]!;
            expect(response.params).toEqual({ query, limit: 25, scope });
            expect(response.ok).toBe(true);
            expect(response.resultCount).toBe(expectedHits);
            expect(response.indexing).toBe(false);
            expect(response.archivedTranscriptsExcluded).toBe(0);
            expect(response.sessionKeys?.length).toBeLessThanOrEqual(25);
            expect(new Set(response.sessionKeys)).toEqual(new Set(response.resultKeys));
            expect(metadata).toHaveLength(1);
            expect(archived).toHaveLength(1);
            expect(archived[0]!.params).toMatchObject({
              search: query,
              source: "command-palette",
              archived: true,
              searchTitlesOnly: true,
            });
            const metadataResponse = metadata[0]!;
            const previous = metadataReceipts.get(query);
            const { ifRowsRevision: requestedRevision, ...metadataParams } =
              metadataResponse.params;
            expect(["", ...(previous ? [`delta:${previous.revision}`] : [])]).toContain(
              requestedRevision,
            );
            expect(metadataParams).toEqual({
              ...scope,
              search: query,
              limit: 25,
              rowMode: "compact",
              source: "command-palette",
            });
            expect(metadataResponse.ok).toBe(true);
            const revision = metadataResponse.rowsRevision;
            expect.assert(typeof revision === "string");
            expect(revision).toMatch(/\S/u);
            let returnedKeys = metadataResponse.sessionKeys;
            if (metadataResponse.rowsUnchanged || isRecord(metadataResponse.rowsDelta)) {
              expect.assert(previous);
              expect(requestedRevision).toBe(`delta:${previous.revision}`);
              if (metadataResponse.rowsUnchanged) {
                expect(revision).toBe(previous.revision);
                returnedKeys = previous.keys;
              } else if (isRecord(metadataResponse.rowsDelta)) {
                const delta = metadataResponse.rowsDelta;
                expect(delta.baseRevision).toBe(previous.revision);
                expect(Array.isArray(delta.order)).toBe(true);
                if (Array.isArray(delta.order)) {
                  const keys = [...previous.keys, ...(returnedKeys ?? [])];
                  returnedKeys = delta.order.map((index: unknown) =>
                    typeof index === "number" ? keys[index] : undefined,
                  );
                }
              }
            }
            expect(returnedKeys).toEqual(metadataKeys);
            metadataReceipts.set(query, {
              revision,
              keys: metadataKeys,
            });
            expect(notices).toEqual([
              ...(response.truncated ? ["More matches may exist. Refine your search."] : []),
              ...(noMatches ? [expect.stringContaining("No results match your search.")] : []),
            ]);
            expect(
              await palette
                .getByText(/Search notices|incomplete|unavailable|indexing older/i)
                .count(),
            ).toBe(0);
            return response;
          };

          await search("per session communi", 0, "00-title-punctuation-prefix.png", [targetKey]);
          await results.getByRole("option").filter({ hasText: targetLabel }).waitFor();
          expect(await results.getByRole("option").count()).toBe(1);

          const partial = await search(
            "cross agent message rout",
            1,
            "00-message-punctuation-prefix.png",
          );
          expect(partial.resultKeys).toEqual([targetKey]);
          await results.getByRole("option").filter({ hasText: targetLabel }).waitFor();
          expect(await results.textContent()).toContain(targetMessage);

          const untitled = await search("starlamp", 1, "cold-transcript-title.png");
          expect(untitled.resultKeys).toEqual([untitledKey]);
          await results.getByRole("option").filter({ hasText: untitledFirstMessage }).waitFor();
          expect(await results.textContent()).toContain(untitledMatch);

          await input.fill("communicatoin");
          await results.getByRole("option").filter({ hasText: targetLabel }).waitFor();
          await expect.poll(() => results.getAttribute("aria-busy")).toBe("false");
          queryCount += 3;
          await input.fill("starlmap observatory");
          const split = results.getByRole("option").filter({ hasText: untitledMatch });
          await expect.poll(() => split.getAttribute("href")).toContain("message=");
          await expect.poll(() => results.getAttribute("aria-busy")).toBe("false");
          queryCount += 4;

          const common = await search(commonQuery, 25, "01-common-limited-search.png");
          expect(common.truncated).toBe(true);
          await expect.poll(() => results.getByRole("option").count()).toBe(10);
          expect(
            common.resultKeys?.every(
              (key) => typeof key === "string" && key.includes(":search-roster-"),
            ),
          ).toBe(true);

          await search(targetLabel, 0, "02-grouped-metadata-match.png", [targetKey]);
          await results.getByRole("option").filter({ hasText: targetLabel }).click();
          await input.waitFor({ state: "hidden" });
          const activePane = () =>
            page.locator("openclaw-chat-pane.chat-pane-cache__pane--active:not([inert])");
          await expect
            .poll(() =>
              activePane().evaluate(
                (element) => (element as HTMLElement & { sessionKey: string }).sessionKey,
              ),
            )
            .toBe(targetKey);
          await activePane()
            .locator(".chat-thread")
            .getByText(targetMessage, { exact: true })
            .waitFor();
          await page.goBack();
          await expect
            .poll(() =>
              activePane().evaluate(
                (element) => (element as HTMLElement & { sessionKey: string }).sessionKey,
              ),
            )
            .toBe("agent:main:main");
          await page.keyboard.press("ControlOrMeta+K");
          await input.waitFor();

          const unique = await search(uniqueQuery, 1, "02-older-fifth-agent-match.png");
          expect(unique.resultKeys).toEqual([targetKey]);
          expect(unique.truncated).toBe(false);
          await results.getByRole("option").filter({ hasText: targetLabel }).waitFor();
          expect(await results.getByRole("option").count()).toBe(1);
          expect(await results.textContent()).toContain("Synthetic fifth assistant");
          expect(await results.textContent()).toContain(targetMessage);

          const upper = await search(uniqueQuery.toUpperCase(), 1, "03-case-insensitive-match.png");
          expect(upper.resultKeys).toEqual([targetKey]);
          const phrase = await search("copperfinch violet lantern", 1, "04-multiword-match.png");
          expect(phrase.resultKeys).toEqual([targetKey]);
          const absent = await search(
            "copperfinch absentconstellation",
            0,
            "05-no-match.png",
            [],
            2,
          );
          expect(absent.truncated).toBe(false);
          expect(await results.getByRole("option").count()).toBe(0);
          await emptyState.getByText("No results match your search.", { exact: true }).waitFor();

          await search("copperfinch observatory", 1, "06-selected-search-result.png");
          await results.getByRole("option").filter({ hasText: targetLabel }).click();
          await input.waitFor({ state: "hidden" });
          const pane = page.locator(
            "openclaw-chat-pane.chat-pane-cache__pane--active:not([inert])",
          );
          await expect
            .poll(() =>
              pane.evaluate(
                (element) => (element as HTMLElement & { sessionKey: string }).sessionKey,
              ),
            )
            .toBe(targetKey);
          await pane.locator(".chat-thread").getByText(targetMessage, { exact: true }).waitFor();
          await capture("07-opened-fifth-agent-transcript.png", pane, [
            pane.locator(".chat-thread"),
          ]);

          await selectAllSidebarSessions(page);
          const otherKey = "agent:fifth:search-roster-4";
          await page
            .locator(
              `.sidebar-recent-session[data-session-key="${otherKey}"] .sidebar-recent-session__link`,
            )
            .click();
          await expect
            .poll(() =>
              activePane().evaluate(
                (element) => (element as HTMLElement & { sessionKey: string }).sessionKey,
              ),
            )
            .toBe(otherKey);
          for (const category of ["Research", null, "HOME ASSISTANT"]) {
            await client.request("sessions.patch", { key: targetKey, category });
            const groupRows = page.locator(
              `[data-session-section^="category:"] [data-session-key="${targetKey}"]`,
            );
            await expect.poll(() => groupRows.count()).toBe(category ? 1 : 0);
            if (category) {
              await page
                .locator(
                  `[data-session-section="category:${category}"] [data-session-key="${targetKey}"]`,
                )
                .waitFor({ state: "visible" });
            }
            const inventory = await client.request<SessionsListResult>("sessions.list", {
              ...scope,
              search: targetLabel,
              includePeople: true,
            });
            expect(inventory).toMatchObject({
              totalCount: category ? 1 : 0,
              peopleSessionCount: category ? 1 : 0,
            });
            expect(inventory.owners).toHaveLength(category ? 1 : 0);
            await page.keyboard.press("ControlOrMeta+K");
            await input.waitFor();
            const stage = category?.replaceAll(" ", "-") ?? "ungrouped";
            await search(
              targetLabel,
              0,
              `category-${stage}-metadata.png`,
              category ? [targetKey] : [],
            );
            await search(
              uniqueQuery,
              category ? 1 : 0,
              `category-${stage}-transcript.png`,
              [],
              category ? 0 : 1,
            );
            await page.keyboard.press("Escape");
            await input.waitFor({ state: "hidden" });
          }
          expect(rpc.filter((metric) => metric.method === "sessions.search")).toHaveLength(
            queryCount,
          );
          expect(
            rpc.filter((metric) =>
              ["sessions.create", "chat.send", "agent"].includes(metric.method),
            ),
          ).toEqual([]);
        },
      );
      passed = true;
    } finally {
      if (!passed) {
        console.error(
          "[search-proof] pending RPC",
          JSON.stringify(
            rpc
              .filter((metric) => metric.elapsedMs === undefined)
              .map((metric) => ({
                method: metric.method,
                transcriptSearch: typeof metric.params.query === "string",
                metadataSearch: typeof metric.params.search === "string",
                commandPalette: metric.params.source === "command-palette",
              })),
          ),
        );
        await writeFile(
          path.join(artifactDir, "gateway-failure.log"),
          owner
            .logs()
            .replaceAll(owner.gatewayToken, "[redacted fixture token]")
            .replaceAll(owner.hookToken, "[redacted fixture token]"),
        );
      }
      await writeFile(
        path.join(artifactDir, "search-proof.json"),
        JSON.stringify(
          {
            passed,
            fixture: {
              sessions: recentSessionCount + 1,
              configuredAgents: agentIds.length,
              newerSessions: recentSessionCount,
              commonMatches: commonMatchCount,
              targetKey,
            },
            assets,
            queryCount,
            rpc,
            screenshots,
          },
          null,
          2,
        ),
      );
    }
  });

  it("keeps matched words visible inside command palette excerpts across desktop, 390 px, and 320 px", async () => {
    if (!instance) {
      throw new Error("Gateway fixture is not running");
    }
    const owner = instance;
    const handoff = await owner.cli(["dashboard", "--json"]);
    const result = requireRecord(JSON.parse(handoff.stdout));
    const browserUrl = result.browserUrl;
    if (typeof browserUrl !== "string") {
      throw new Error("Dashboard did not return a browser handoff");
    }
    const url = new URL("/chat/main", suite.server.baseUrl);
    url.hash = new URL(browserUrl).hash;
    await suite.withPage(
      {
        serviceWorkers: "block",
        locale: "en-US",
        viewport: { width: 1280, height: 900 },
      },
      async ({ page }) => {
        expect((await page.goto(url.href))?.status()).toBe(404);
        await enterControlUiSession(page);
        await waitForControlUiGatewayReady(page);
        await page.locator(".shell").waitFor({ state: "visible" });
        await expect
          .poll(async () => {
            const probe = await client.request<SessionsSearchResult>("sessions.search", {
              query: "archivelate",
              limit: 1,
              scope: { ...scope, archived: true },
            });
            return !probe.indexing && probe.results.length === 1;
          })
          .toBe(true);
        await page.keyboard.press("ControlOrMeta+K");
        const palette = page.locator(".cmd-palette");
        const input = palette.getByRole("textbox", { name: "Search…", exact: true });
        const results = palette.locator(".cmd-palette__results");
        await input.waitFor();
        const searchFor = async (query: string) => {
          await input.fill(query);
          await expect.poll(() => results.getAttribute("aria-busy")).toBe("false");
        };
        const matchVisible = async (title: string, ...words: string[]) => {
          const option = results.getByRole("option").filter({ hasText: title });
          await option.scrollIntoViewIfNeeded();
          const shown = option.locator(".cmd-palette__item-desc:visible");
          await expect
            .poll(() =>
              shown.evaluate((element, needles) => {
                const box = element.getBoundingClientRect();
                const rtl = getComputedStyle(element).direction === "rtl";
                const text = element.textContent.toLowerCase();
                const nodes: { node: Node; start: number }[] = [];
                const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
                let length = 0;
                while (walker.nextNode()) {
                  nodes.push({ node: walker.currentNode, start: length });
                  length += walker.currentNode.nodeValue!.length;
                }
                return needles.every((needle) => {
                  const start = text.indexOf(needle.toLowerCase());
                  const entry = nodes.findLast((candidate) => candidate.start <= start);
                  if (start < 0 || !entry) {
                    return false;
                  }
                  const range = document.createRange();
                  range.setStart(entry.node, start - entry.start);
                  range.setEnd(entry.node, start - entry.start + needle.length);
                  return [...range.getClientRects()].every(
                    ({ bottom, left, right }) =>
                      bottom <= box.bottom + 1 &&
                      (element.scrollHeight <= element.clientHeight ||
                        bottom < box.bottom - 2 ||
                        (rtl ? left >= box.left + 12 : right <= box.right - 12)),
                  );
                });
              }, words),
            )
            .toBe(true);
          return (await shown.textContent())!;
        };
        const capture = async (name: string) => {
          if (captureEnabled) {
            await palette.screenshot({
              animations: "disabled",
              path: path.join(suite.artifactDir, `excerpt-${name}.png`),
            });
          }
        };

        await searchFor("restic");
        for (const width of [1280, 390, 320]) {
          await page.setViewportSize({ width, height: 844 });
          const opening = await matchVisible("Nightly backup checklist", "restic");
          const wide = await matchVisible("Wide letter line test", "restic");
          expect(opening.startsWith("Review the backup checklist")).toBe(width === 1280);
          expect(wide.startsWith("W")).toBe(width !== 320);
          await capture(`restic-${width}`);
          await matchVisible("Photo backup script", "restic");
          await capture(`restic-${width}-end`);
        }
        await page.setViewportSize({ width: 1280, height: 844 });
        await expect
          .poll(() => matchVisible("Nightly backup checklist", "restic"))
          .toContain("Review the backup checklist");

        for (const [name, query, title, ...words] of [
          ["nonadjacent", "restic photos", "Nonadjacent term order", "restic", "photos"],
          ["phrase", "lantern-harbor pier", "Hyphenated term order", "lantern-harbor", "pier"],
          ["cjk", "青森", "Interior CJK match", "青森"],
          ["typo", "rotation telemetrizde", "Recovered typo note", "telemetrized", "rotation"],
          ["archived", "archivelate", "Archived backup note", "archivelate"],
          ["distant", "sparrow orchard", "Distant term order", "sparrow", "orchard"],
          ["address", "walnuts pecanpie", "Word beside a link", "walnuts", "pecanpie"],
          ["accent", "München railcard", "Decomposed accent note", "Mu\u0308nchen", "railcard"],
          ["punctuation", "tulip-harvest", "Words split by dots", "tulip", "harvest"],
          ["partial", "falcon glacier lantern", "Word outside the snippet", "falcon", "glacier"],
          ["image", "mdimageword", "Image address preview", "mdimageword"],
        ] as const) {
          await searchFor(query);
          for (const width of [320, 1280]) {
            await page.setViewportSize({ width, height: 844 });
            await matchVisible(title, ...words);
          }
          await capture(name);
        }

        await searchFor("W".repeat(30));
        for (const width of [1280, 320]) {
          await page.setViewportSize({ width, height: 844 });
          const shown = () => matchVisible("Wide word before the match", "W".repeat(30));
          await expect.poll(shown).toMatch(width === 320 ? /^W{30}$/u : /^… W{23} W{30}$/u);
          await matchVisible("Wide word before more text", "W".repeat(30));
          await capture(`wide-word-${width}`);
        }
        await page.setViewportSize({ width: 1280, height: 844 });

        await input.fill(`${"i".repeat(80)} ${"l".repeat(80)}`);
        await page.getByRole("tab", { name: "Search", exact: true }).click();
        await matchVisible("Two long narrow words", "i".repeat(80), "l".repeat(80));
        await capture("narrow-words");

        await searchFor("kestrel meadow");
        expect(await matchVisible("Opening already fits", "kestrel", "meadow")).toMatch(
          /^kestrel protects our meadow/u,
        );
        await searchFor("apricots bluebell");
        expect(await matchVisible("Two links in a row", "apricots", "bluebell")).toMatch(
          /checklist apricots … bluebell\)$/u,
        );
        await capture("two-links");
        await searchFor("gladiolus marigold");
        expect(await matchVisible("Links that touch other words", "gladiolus", "marigold")).toMatch(
          /checklist album gladiolus marigold$/u,
        );
        await searchFor("snapdragon valid");
        expect(await matchVisible("Code that touches a letter", "snapdragon", "valid")).toBe(
          "Config sample: x:snapdragonx is valid.",
        );
        await searchFor("heron marsh");
        expect(await matchVisible("Word cut at the edge", "marsh", "heron")).toBe("marsh … heron");
        await searchFor("osprey-nest meadow-osprey teal");
        expect(
          await matchVisible(
            "Label repeated with its address",
            "osprey nest",
            "meadow-osprey",
            "teal",
          ),
        ).toMatch(/^osprey nest … meadow-osprey … teal\)$/u);
        await searchFor("peregrine");
        for (let width = 320; width <= 420; width += 10) {
          await page.setViewportSize({ width, height: 844 });
          await matchVisible("Written line breaks", "peregrine");
        }
        await page.setViewportSize({ width: 1280, height: 844 });
        await searchFor("mdlinkword");
        expect(await matchVisible("Markdown link preview", "mdlinkword")).toMatch(
          /backups using mdlinkword$/u,
        );
        await capture("markdown-link");

        await searchFor("numbat");
        expect(await matchVisible("Link cut after its address", "numbat")).toMatch(
          /checklist see guide \(https:\/\/example\.com\/go\/numbat-notes\)$/u,
        );
        await capture("cut-link");

        await searchFor("gardening fertilizde");
        expect(await matchVisible("Clue beside a hidden title", "gardening")).toBe(visibleClue);
        await capture("typo-clue");
        const { results: clueHits } = await client.request<SessionsSearchResult>(
          "sessions.search",
          { query: "gardening", limit: 5, scope },
        );
        const clue = clueHits.find((hit) => hit.snippet === visibleClue);
        expect.assert(clue);
        expect(
          await results.getByRole("option").filter({ hasText: visibleClue }).getAttribute("href"),
        ).toContain(clue.messageId);

        await page.evaluate(() => {
          document.documentElement.dir = "rtl";
        });
        for (const word of ["نحذف", "اللقطات", "القديمة"]) {
          await searchFor(word);
          for (let width = 320; width <= 420; width += 10) {
            await page.setViewportSize({ width, height: 844 });
            await matchVisible("Right to left note", word);
          }
        }
        await capture("rtl");
        await searchFor("restic");
        for (const width of [320, 390, 1280]) {
          await page.setViewportSize({ width, height: 844 });
          await matchVisible("Nightly backup checklist", "restic");
        }
      },
    );
  });
});

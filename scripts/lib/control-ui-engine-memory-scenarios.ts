import { expect, type Page } from "playwright/test";
import { APP_ROUTE_IDS, pathForRoute, type RouteId } from "../../ui/src/app-route-paths.ts";
import type { BoardSnapshot } from "../../ui/src/lib/board/types.ts";
import { controlUiSessionPath } from "../../ui/src/test-helpers/control-ui-e2e-session-urls.ts";
import {
  navigateToControlUiSession,
  reconnectMockGateway,
  waitForControlUiRoute,
} from "../../ui/src/test-helpers/control-ui-e2e.ts";
import { parityBaseScenario } from "../control-ui-parity/fixtures.ts";
import type { EngineScenario } from "./control-ui-engine-boot-scenarios.ts";
import { frames } from "./control-ui-interaction-navigation.ts";
import type { InteractionEvidence } from "./control-ui-interaction-scenarios.ts";

export function workingDayScenario(
  rounds: number,
  mode:
    | "all"
    | "sessions"
    | "sessions-in-page"
    | "turns"
    | "routes"
    | "reconnects"
    | "overlays" = "all",
): EngineScenario {
  const sessions = mode === "all" || mode === "sessions" || mode === "sessions-in-page";
  const turns = mode === "all" || mode === "turns";
  const visits = mode === "all" || mode === "routes";
  const reconnects = mode === "all" || mode === "reconnects";
  const overlays = mode === "all" || mode === "overlays";
  const keys = Array.from({ length: 200 }, (_, index) =>
    index === 0 ? parityBaseScenario.sessionKey! : `agent:main:soak-${index}`,
  );
  const settings: RouteId[] = [
    "connection",
    "profile",
    "communications",
    "notifications",
    "security",
    "secrets",
    "advanced",
    "approvals",
    "automation",
    "mcp",
    "memory",
    "search",
    "talk",
    "infrastructure",
    "labs",
    "updates",
    "about",
    "ai-agents",
    "model-providers",
    "devices",
    "cloud-workers",
    "device",
    "device-permissions",
    "skill-settings",
    "plugin-settings",
  ];
  const config = { gateway: { controlUi: { experimental: { templates: true } } } };
  const board = (revision: number): BoardSnapshot => ({
    sessionKey: keys[0]!,
    revision,
    tabs: [{ tabId: "soak", title: "Soak report", position: 0, chatDock: "right" }],
    widgets: [
      {
        name: "soak-report",
        tabId: "soak",
        title: "Soak report",
        contentKind: "plugin",
        pluginKind: "session:report",
        sizeW: 12,
        sizeH: 4,
        heightMode: "fixed",
        position: 0,
        grantState: "none",
        revision,
        instanceId: "soak-report",
        props: {
          blocks: [{ type: "metrics", items: [{ label: "Revision", value: `${revision}` }] }],
        },
      },
    ],
  });
  return {
    id: "memory-working-day",
    route: "/new",
    expected: `One document: ${mode} churn for ${rounds} rounds, parked on New Session after each round.`,
    memory: true,
    explicitOnly: true,
    fixtureOverrides: () => ({
      ...parityBaseScenario,
      terminalEnabled: true,
      featureMethods: [
        ...parityBaseScenario.featureMethods!,
        "terminal.open",
        "templates.catalog.search",
        "board.get",
      ],
      featureEvents: ["board.changed"],
      controlUiWidgetKinds: [{ pluginId: "session", kind: "session:report", label: "Report" }],
      sessions: keys.map((key, index) => ({
        key,
        sessionId: `soak-${index}`,
        agentId: "main",
        kind: "direct" as const,
        label: `Soak session ${index}`,
        updatedAt: 1_800_000_000_000,
      })),
      sessionTranscripts: Object.fromEntries(
        keys.map((key, session) => [
          key,
          {
            messages: Array.from({ length: 100 }, (_, index) => ({
              role: index % 2 ? "assistant" : "user",
              content: `Soak session ${session} message ${index}.\n${"Synthetic retained transcript.\n".repeat(4)}`,
              timestamp: 1_800_000_000_000 + index * 1_000,
              __openclaw: { id: `soak-${session}-${index}`, seq: index + 1 },
            })),
          },
        ]),
      ),
      methodResponses: {
        ...parityBaseScenario.methodResponses,
        "config.get": {
          config,
          raw: JSON.stringify(config),
          hash: "soak-config",
          valid: true,
          issues: [],
        },
        "templates.catalog.search": { entries: [] },
        "board.get": board(1),
      },
    }),
    prepare: async () => {},
    run: async (page, gateway, checkpoint) => {
      if (!checkpoint) {
        throw new Error("Working-day soak requires memory collection");
      }
      const visit = async (id: RouteId) => {
        if (mode === "routes") {
          await page.waitForTimeout(500);
        }
        await navigate(page, id);
      };
      for (let round = 1; round <= rounds; round++) {
        if (mode === "sessions-in-page") {
          await page.evaluate(
            async (targets) => {
              const app = window.openclawControlUi;
              if (!app) {
                throw new Error("Control UI readiness hook is unavailable");
              }
              const basePath = app.snapshot().basePath;
              const frame = () =>
                new Promise<void>((resolve) => {
                  requestAnimationFrame(() => resolve());
                });
              for (const { key, path } of targets) {
                await new Promise<void>((resolve) => {
                  setTimeout(resolve, 120);
                });
                const pathname = basePath + path;
                app.navigate("chat", { pathname });
                const deadline = performance.now() + 30_000;
                await frame();
                await frame();
                while (true) {
                  const state = app.snapshot();
                  const pane = document.querySelector(".chat-pane-cache__pane--active");
                  if (
                    location.pathname === pathname &&
                    state.routeReady &&
                    state.route?.status === "success" &&
                    state.route.pendingMatches.length === 0 &&
                    state.route.resolvedLocation?.pathname === pathname &&
                    state.sessionKey === key &&
                    pane &&
                    Reflect.get(pane, "sessionKey") === key &&
                    Reflect.get(pane, "transcriptReady") === true &&
                    pane.querySelector("textarea")
                  ) {
                    break;
                  }
                  if (performance.now() >= deadline) {
                    throw new Error(`In-page session churn did not settle: ${key}`);
                  }
                  await frame();
                }
              }
            },
            keys
              .slice((round - 1) * 20, round * 20)
              .map((key) => ({ key, path: controlUiSessionPath(key) })),
          );
        }
        if (mode === "turns" || mode === "overlays") {
          await navigateToControlUiSession(page, keys[0]!);
        }
        for (const [index, candidate] of keys.slice((round - 1) * 20, round * 20).entries()) {
          if (mode === "sessions-in-page" || (!sessions && (!turns || index % 4 !== 0))) {
            continue;
          }
          const key = sessions ? candidate : keys[0]!;
          if (sessions) {
            await navigateToControlUiSession(page, key);
          }
          const pane = page.locator(".chat-pane-cache__pane--active");
          await pane.locator("textarea").first().waitFor();
          await expect(pane).toHaveJSProperty("sessionKey", key);
          if (turns && index % 4 === 0) {
            const turn = (round - 1) * 5 + index / 4;
            const before = (await gateway.getRequests("chat.send")).length;
            await pane.locator("textarea").first().fill(`Synthetic soak turn ${turn}`);
            await pane.locator("textarea").first().press("Enter");
            const request = await gateway.waitForRequest("chat.send", { after: before });
            const runId = (request.params as { idempotencyKey: string }).idempotencyKey;
            let text = "";
            for (let delta = 1; delta <= 50; delta++) {
              text += ` token${delta}`;
              await gateway.emitGatewayEvent("chat", {
                runId,
                sessionKey: key,
                state: "delta",
                deltaText: ` token${delta}`,
                message: { role: "assistant", content: [{ type: "text", text }] },
              });
            }
            await pane
              .locator(".chat-text")
              .getByText(/token50/u)
              .waitFor();
            await gateway.emitChatFinal({
              runId,
              sessionKey: key,
              text: `Soak turn ${turn} complete`,
            });
            await pane
              .locator(".chat-text")
              .getByText(`Soak turn ${turn} complete`, { exact: true })
              .waitFor();
          }
        }
        if (overlays) {
          await page.locator(".chat-pane-cache__pane--active [data-chat-model-select]").click();
          const search = page.locator(".chat-pane-cache__pane--active [data-chat-model-search]");
          await search.fill("3");
          await search.press("Escape");
          await expect(search).toHaveValue("");
          await search.press("Escape");
          await expect(search).not.toBeVisible();
          await page.keyboard.press("ControlOrMeta+K");
          await page
            .locator("openclaw-command-palette .cmd-palette__input:not([disabled])")
            .waitFor();
          await page.keyboard.press("Escape");
          await expect(
            page.locator("openclaw-command-palette .cmd-palette__input"),
          ).not.toBeVisible();
        }
        if (visits) {
          for (const { id, ready } of routes) {
            await visit(id);
            await page
              .locator(ready ?? `openclaw-${id}-page`)
              .first()
              .waitFor();
            if (id === "usage") {
              const before = (await gateway.getRequests("sessions.usage")).length;
              await page.getByRole("button", { name: "Refresh", exact: true }).click();
              await gateway.waitForRequest("sessions.usage", { after: before });
            }
            if (id === "dashboard") {
              const before = (await gateway.getRequests("board.get")).length;
              await gateway.setMethodResponse("board.get", board(round + 1));
              await gateway.emitGatewayEvent("board.changed", {
                sessionKey: keys[0],
                revision: round + 1,
              });
              await gateway.waitForRequest("board.get", { after: before });
              await expect(page.locator(".board-report__metrics dd").first()).toHaveText(
                `${round + 1}`,
              );
            }
          }
          for (const id of settings) {
            await visit(id);
          }
        }
        if (reconnects) {
          await reconnectMockGateway(page, gateway, `soak-boot-${round}`);
        }
        await visit("new-session");
        await checkpoint(`round-${round}`);
        console.log(
          JSON.stringify({
            mode,
            soakRound: round,
            switches: sessions ? round * 20 : 0,
            streamedTurns: turns ? round * 5 : 0,
          }),
        );
      }
      return {
        sessionSwitches: sessions ? rounds * 20 : 0,
        streamedTurns: turns ? rounds * 5 : 0,
        streamDeltas: turns ? rounds * 250 : 0,
        reconnects: reconnects ? rounds : 0,
        routeVisits: visits ? (routes.length + settings.length) * rounds : 0,
        pickerCycles: overlays ? rounds : 0,
        dialogCycles: overlays ? rounds : 0,
      };
    },
  };
}

function messageCacheChurn(): EngineScenario {
  const seed = workingDayScenario(1, "sessions");
  const keys = Array.from({ length: 321 }, (_, index) => `agent:main:heap-census-${index}`);
  return {
    id: "cache-natural-scalar",
    engines: ["chromium"],
    route: "/new",
    explicitOnly: true,
    memory: true,
    expected:
      "Chromium: 300 distinct 2,000-message switches with natural GC, then 20 more and repeated full GC.",
    fixtureOverrides: (sandbox, base) => ({
      ...seed.fixtureOverrides!(sandbox, base),
      sessionKey: keys[0],
      sessions: keys.map((key, index) => ({
        key,
        sessionId: `heap-census-${index}`,
        agentId: "main",
        kind: "direct" as const,
        label: `Heap census ${index}`,
        updatedAt: 1_800_000_000_000,
      })),
      sessionTranscripts: {},
      historyMessages: [],
    }),
    prepare: async () => {},
    run: async (page, gateway) => {
      const cdp = await page.context().newCDPSession(page);
      const evidence: InteractionEvidence = {};
      const collect = async () => {
        await cdp.send("HeapProfiler.collectGarbage");
        await cdp.send("HeapProfiler.collectGarbage");
        return cdp.send("Runtime.getHeapUsage");
      };
      try {
        for (const [session, key] of keys.entries()) {
          await gateway.setHistoryMessages(
            Array.from({ length: 2_000 }, (_, index) => ({
              role: index % 2 ? "assistant" : "user",
              content: `Heap census ${session} message ${index}.\n${"Synthetic retained transcript.\n".repeat(4)}`,
              timestamp: 1_800_000_000_000 + index * 1_000,
              __openclaw: { id: `heap-census-${session}-${index}`, seq: index + 1 },
            })),
          );
          await navigateToControlUiSession(page, key);
          const pane = page.locator(".chat-pane-cache__pane--active");
          await expect(pane).toHaveJSProperty("transcriptReady", true);
          await pane.getByText(`Heap census ${session} message 1999.`, { exact: false }).waitFor();
          await page.evaluate(() => {
            Reflect.get(window, "openclawControlUiE2eGateway").requests.length = 0;
          });
          if (session === 300 || session === 320) {
            evidence[`heapBefore${session}Bytes`] = (
              await cdp.send("Runtime.getHeapUsage")
            ).usedSize;
            await page.waitForTimeout(4_100);
            evidence[`heapAfter${session}Bytes`] = (await collect()).usedSize;
          }
        }
        evidence.heapRepeatedBytes = (await collect()).usedSize;
        return evidence;
      } finally {
        await cdp.detach();
      }
    },
  };
}

function memoryOwnerCensus(messageCount?: number): EngineScenario {
  const seed = workingDayScenario(1, "sessions");
  const sizes =
    messageCount === undefined
      ? [0, 400, 2_000, ...Array.from({ length: 20 }, () => 400)]
      : [messageCount];
  const keys = sizes.map((_, index) => `agent:main:heap-census-${index}`);
  return {
    ...seed,
    id: messageCount === undefined ? "memory-owner-census" : `memory-transcript-${messageCount}`,
    expected:
      messageCount === undefined
        ? "Empty/400/2,000-message Chat, native routes, then twenty distinct session switches."
        : `Fresh document with one ${messageCount}-message session.`,
    fixtureOverrides: (sandbox, base) => ({
      ...seed.fixtureOverrides!(sandbox, base),
      sessionKey: keys[0],
      sessions: keys.map((key, index) => ({
        key,
        sessionId: `heap-census-${index}`,
        agentId: "main",
        kind: "direct" as const,
        label: `Heap census ${index}`,
        updatedAt: 1_800_000_000_000,
      })),
      sessionTranscripts: Object.fromEntries(
        keys.map((key, session) => [
          key,
          {
            messages: Array.from({ length: sizes[session]! }, (_, index) => ({
              role: index % 2 ? "assistant" : "user",
              content: `Heap census ${session} message ${index}.\n${"Synthetic retained transcript.\n".repeat(4)}`,
              timestamp: 1_800_000_000_000 + index * 1_000,
              __openclaw: { id: `heap-census-${session}-${index}`, seq: index + 1 },
            })),
          },
        ]),
      ),
    }),
    run: async (page, _gateway, checkpoint): Promise<InteractionEvidence> => {
      if (!checkpoint) {
        throw new Error("Heap census requires memory collection");
      }
      const visitChat = async (index: number) => {
        await navigateToControlUiSession(page, keys[index]!);
        const pane = page.locator(".chat-pane-cache__pane--active");
        await expect(pane).toHaveJSProperty("transcriptReady", true);
        await pane.locator("textarea").first().waitFor();
        if (sizes[index]) {
          await pane
            .getByText(`Heap census ${index} message ${sizes[index]! - 1}.`, { exact: false })
            .waitFor();
        }
      };
      await checkpoint("boot-new");
      await visitChat(0);
      if (messageCount !== undefined) {
        await checkpoint(`chat-${messageCount}`);
        return { messages: messageCount };
      }
      await checkpoint("chat-empty");
      await visitChat(1);
      await checkpoint("chat-400");
      await visitChat(2);
      await checkpoint("chat-2000");
      await navigate(page, "new-session");
      await checkpoint("chat-parked");
      for (const id of APP_ROUTE_IDS) {
        if (["plugin", "workboard", "chat", "new-session", "settings"].includes(id)) {
          continue;
        }
        await navigate(page, id);
        await checkpoint(`route-${id}-entered`);
        await navigate(page, "new-session");
        await checkpoint(`route-${id}-left`);
      }
      await checkpoint("tour-complete");
      for (let index = 3; index < keys.length; index++) {
        await visitChat(index);
      }
      await checkpoint("switched-20");
      await navigate(page, "new-session");
      await checkpoint("switched-20-parked");
      return { sessionSwitches: 20, routeVisits: APP_ROUTE_IDS.length - 5 };
    },
  };
}

async function navigate(page: Page, routeId: RouteId) {
  await page.waitForFunction(() => window.openclawControlUi !== undefined);
  await page.evaluate(
    ({ destination, pathname, search }) =>
      window.openclawControlUi!.navigate(destination, { pathname, search }),
    {
      destination: routeId,
      pathname: pathForRoute(routeId),
      search:
        routeId === "dashboard"
          ? `?session=${encodeURIComponent(parityBaseScenario.sessionKey!)}`
          : "",
    },
  );
  await waitForControlUiRoute(page, {
    routeId:
      routeId === "config" ? "appearance" : routeId === "model-setup" ? "model-providers" : routeId,
  });
  await frames(page);
}

const routes: Array<{ id: RouteId; ready?: string }> = [
  { id: "new-session" },
  { id: "terminal", ready: "openclaw-terminal-page .tp-header" },
  { id: "dashboards" },
  { id: "dashboard", ready: "openclaw-chat-page" },
  { id: "system-history", ready: ".system-history__history" },
  { id: "activity", ready: "openclaw-activity-page .content-header" },
  { id: "meetings" },
  { id: "apps" },
  { id: "portals" },
  { id: "templates", ready: ".agents-home__template-empty" },
  { id: "agents" },
  { id: "channels" },
  { id: "appearance", ready: "openclaw-config-page" },
  { id: "memory-import" },
  { id: "worktrees" },
  { id: "sessions" },
  { id: "systems" },
  { id: "usage" },
  { id: "debug" },
  { id: "logs", ready: "openclaw-logs-page .content-header" },
  { id: "skills" },
  { id: "skill-workshop" },
  { id: "plugins" },
  { id: "cron" },
];

export function createEngineMemoryScenarios(soakRounds: number): EngineScenario[] {
  const templatesConfig = { gateway: { controlUi: { experimental: { templates: true } } } };
  const routeScenarios: EngineScenario[] = routes.map(({ id, ready }) => ({
    id: `memory-route-${id}`,
    route: "/new",
    expected: `Twenty same-document visits to ${id} retire their presentation owners.`,
    memory: true,
    explicitOnly: true,
    fixtureOverrides: () => ({
      ...parityBaseScenario,
      ...(id === "terminal"
        ? {
            terminalEnabled: true,
            featureMethods: [...parityBaseScenario.featureMethods!, "terminal.open"],
          }
        : {}),
      ...(id === "system-history"
        ? {
            featureMethods: [...parityBaseScenario.featureMethods!, "openclaw.changes.list"],
            methodResponses: {
              ...parityBaseScenario.methodResponses,
              "openclaw.changes.list": { entries: [] },
            },
          }
        : {}),
      ...(id === "templates"
        ? {
            featureMethods: [...parityBaseScenario.featureMethods!, "templates.catalog.search"],
            methodResponses: {
              ...parityBaseScenario.methodResponses,
              "config.get": {
                config: templatesConfig,
                raw: JSON.stringify(templatesConfig),
                hash: "memory-templates",
                valid: true,
                issues: [],
              },
              "templates.catalog.search": { entries: [] },
            },
          }
        : {}),
      sessions: parityBaseScenario.sessions?.map((session) =>
        Object.assign({}, session, {
          kind: "direct" as const,
        }),
      ),
    }),
    prepare: async () => {},
    run: async (page, _gateway, checkpoint) => {
      if (!checkpoint) {
        throw new Error("Memory scenario requires the engine memory collector");
      }
      if (id === "new-session") {
        await page.evaluate(() => {
          const unowned = {};
          const retained = {};
          Reflect.set(window, "openclawMemoryControls", {
            unowned: new WeakRef(unowned),
            retained: new WeakRef(retained),
            owner: retained,
          });
        });
      }
      const leave = id === "new-session" ? "appearance" : "new-session";
      const visit = async () => {
        await navigate(page, id);
        await page
          .locator(ready ?? `openclaw-${id}-page`)
          .first()
          .waitFor();
        if (id === "new-session") {
          await page.locator("openclaw-new-session-page").evaluate((element) => {
            const retired: WeakRef<Element>[] =
              Reflect.get(window, "openclawMemoryRetiredDrafts") ?? [];
            retired.push(new WeakRef(element));
            Reflect.set(window, "openclawMemoryRetiredDrafts", retired);
          });
        }
        await navigate(page, leave);
      };
      try {
        await visit();
        await checkpoint("warm");
        for (let cycle = 1; cycle <= 20; cycle++) {
          await visit();
          if (cycle % 10 === 0) {
            await checkpoint(`visits-${cycle}`);
          }
        }
        if (id === "new-session") {
          const liveness = await page.evaluate(() => {
            const retired: WeakRef<Element>[] = Reflect.get(window, "openclawMemoryRetiredDrafts");
            const controls: { unowned: WeakRef<object>; retained: WeakRef<object> } = Reflect.get(
              window,
              "openclawMemoryControls",
            );
            return {
              retiredHosts: retired.filter((reference) => reference.deref()).length,
              unownedControls: Number(Boolean(controls.unowned.deref())),
              retainedControls: Number(Boolean(controls.retained.deref())),
            };
          });
          expect(liveness.unownedControls, "Unowned GC control remains reachable").toBe(0);
          expect(liveness.retainedControls, "Retained GC control disappeared").toBe(1);
          expect(liveness.retiredHosts, "Retired New Session hosts survive GC requests").toBe(0);
          return { visits: 20, ...liveness };
        }
        return { visits: 20 };
      } finally {
        if (id === "new-session") {
          await page.evaluate(() => {
            Reflect.deleteProperty(window, "openclawMemoryControls");
            Reflect.deleteProperty(window, "openclawMemoryRetiredDrafts");
          });
        }
      }
    },
  }));
  const keys = Array.from({ length: 10 }, (_, index) => `agent:main:memory-${index}`);
  const transcripts = Object.fromEntries(
    keys.map((key, session) => [
      key,
      {
        messages: Array.from({ length: 2_000 }, (_, index) => ({
          role: index % 2 ? "assistant" : "user",
          content: `Memory session ${session} message ${index}.\n${"Synthetic transcript detail.\n".repeat(4)}`,
          timestamp: 1_800_000_000_000 + index * 1_000,
          __openclaw: { id: `memory-${session}-${index}`, seq: index + 1 },
        })),
      },
    ]),
  );
  return [
    messageCacheChurn(),
    memoryOwnerCensus(),
    ...[0, 400, 2_000].map(memoryOwnerCensus),
    workingDayScenario(soakRounds),
    ...routeScenarios,
    {
      id: "memory-long-session",
      route: "/new",
      expected: "Three rounds load ten 2,000-message sessions, stream, then park Chat.",
      memory: true,
      explicitOnly: true,
      fixtureOverrides: () => ({
        sessions: keys.map((key, index) => ({
          key,
          sessionId: `memory-session-${index}`,
          agentId: "main",
          kind: "direct" as const,
          label: `Memory session ${index}`,
          updatedAt: 1_800_000_000_000,
        })),
        sessionTranscripts: transcripts,
      }),
      prepare: async () => {},
      run: async (page, gateway, checkpoint) => {
        if (!checkpoint) {
          throw new Error("Memory scenario requires the engine memory collector");
        }
        await checkpoint("empty");
        for (let round = 1; round <= 3; round++) {
          for (const [index, key] of keys.entries()) {
            await navigateToControlUiSession(page, key);
            const pane = page.locator(".chat-pane-cache__pane--active");
            const lastMessage = pane.getByText(`Memory session ${index} message 1999.`, {
              exact: false,
            });
            const latest = pane.locator('.chat-scroll-to-bottom[data-visible="true"]');
            await lastMessage.or(latest).first().waitFor();
            if (!(await lastMessage.isVisible())) {
              await latest.click();
            }
            await lastMessage.waitFor();
          }
          await checkpoint(`loaded-${round}`);
          const composer = page.locator(".chat-pane-cache__pane--active textarea").first();
          const before = (await gateway.getRequests("chat.send")).length;
          await composer.fill("Synthetic memory stream");
          await composer.press("Enter");
          const request = await gateway.waitForRequest("chat.send", { after: before });
          const runId = (request.params as { idempotencyKey: string }).idempotencyKey;
          let text = "";
          for (let delta = 1; delta <= 200; delta++) {
            text += ` token${delta}`;
            await gateway.emitGatewayEvent("chat", {
              runId,
              sessionKey: keys.at(-1),
              state: "delta",
              deltaText: ` token${delta}`,
              message: { role: "assistant", content: [{ type: "text", text }] },
            });
          }
          await page
            .locator(".chat-pane-cache__pane--active .chat-text")
            .getByText(/token200/u)
            .waitFor();
          await gateway.emitChatFinal({
            runId,
            sessionKey: keys.at(-1)!,
            text: `Memory stream ${round} complete`,
          });
          await page
            .locator(".chat-pane-cache__pane--active .chat-text")
            .getByText(`Memory stream ${round} complete`, { exact: true })
            .waitFor();
          await checkpoint(`streamed-${round}`);
          await navigate(page, "new-session");
          await checkpoint(`closed-${round}`);
        }
        return { sessions: 10, messagesPerSession: 2_000, rounds: 3, streamDeltas: 600 };
      },
    },
  ];
}

import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { chromium } from "playwright";
import { afterEach, expect, it } from "vitest";
import { listenOnLoopback } from "../../test-support/hanging-loopback-server.js";
import { createQaGatewayChild } from "./gateway-child.js";
import { hasToolDefinition } from "./providers/mock-openai/mock-openai-directives.js";
import { buildAssistantEvents } from "./providers/mock-openai/mock-openai-events.js";
import {
  countCurrentToolOutputs,
  extractLastUserText,
} from "./providers/mock-openai/mock-openai-input.js";
import { buildToolCallEventsWithArgs } from "./providers/mock-openai/mock-openai-tooling.js";

const repoRoot = path.resolve(import.meta.dirname, "../../..");
const toolPolicy = { profile: "full" as const, allow: ["browser"] };
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
});

// A scripted model: each turn's marker selects the browser tool calls to make.
async function startScriptedBrowserModel() {
  const scripts = new Map<string, Record<string, unknown>[]>();
  const done = new Set<string>();
  const server = createServer((request, response) => {
    void (async () => {
      const body: unknown = JSON.parse((await buffer(request)).toString("utf8"));
      if (!isRecord(body) || !Array.isArray(body.input)) {
        throw new Error("Expected a Responses request");
      }
      const input = body.input.filter(isRecord);
      const marker = /\[browser-proof:([a-z0-9-]+)\]/u.exec(extractLastUserText(input))?.[1];
      const script = marker ? scripts.get(marker) : undefined;
      const completed = countCurrentToolOutputs(input);
      const args = script?.[completed];
      if (!args && marker) {
        done.add(marker);
      }
      const events =
        args && hasToolDefinition(body, "browser")
          ? buildToolCallEventsWithArgs("browser", args)
          : buildAssistantEvents(args ? "browser tool unavailable" : `${marker ?? "none"}: done`);
      const payload =
        body.stream === true
          ? events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")
          : JSON.stringify(events.find((event) => event.type === "response.completed")?.response);
      response
        .writeHead(200, {
          "content-type": body.stream === true ? "text/event-stream" : "application/json",
        })
        .end(payload);
    })().catch((error: unknown) => {
      response.writeHead(500).end(String(error));
    });
  });
  const port = await listenOnLoopback(server);
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    scripts,
    done,
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

async function startFixtureSite() {
  const server = createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(`<title>${request.url}</title><p>${request.url}</p>`);
  });
  const port = await listenOnLoopback(server);
  return {
    origin: `http://127.0.0.1:${port}`,
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

function readTabs(response: unknown): Array<{ targetId: string; url: string }> {
  const body = isRecord(response) && isRecord(response.body) ? response.body : response;
  const tabs = isRecord(body) && Array.isArray(body.tabs) ? body.tabs : [];
  return tabs.filter(isRecord).map((tab) => ({
    targetId: String(tab.targetId),
    url: String(tab.url),
  }));
}

it.runIf(process.env.OPENCLAW_BROWSER_SESSION_TARGET_E2E === "1")(
  "keeps a targetless browser action on the calling session's tab through the Gateway",
  { timeout: 240_000 },
  async () => {
    const site = await startFixtureSite();
    cleanups.push(site.stop);
    const model = await startScriptedBrowserModel();
    cleanups.push(model.stop);
    const owner = createQaGatewayChild();
    cleanups.push(async () => {
      expect((await owner.stop()).errors).toEqual([]);
    });
    const gateway = await owner.start({
      repoRoot,
      useRepoCli: true,
      providerMode: "mock-openai",
      providerBaseUrl: model.baseUrl,
      primaryModel: "mock-openai/gpt-5.6-luna",
      alternateModel: "mock-openai/gpt-5.6-luna-alt",
      forcedRuntime: "openclaw",
      enabledPluginIds: ["browser"],
      transportBaseUrl: "http://127.0.0.1",
      controlUiEnabled: false,
      mutateConfig: (cfg) => {
        cfg.plugins = { ...cfg.plugins, slots: { ...cfg.plugins?.slots, memory: "none" } };
        cfg.memory = { ...cfg.memory, search: { ...cfg.memory?.search, enabled: false } };
        cfg.browser = {
          ...cfg.browser,
          enabled: true,
          headless: true,
          noSandbox: true,
          executablePath:
            process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ?? chromium.executablePath(),
          // The fixture site is on loopback.
          ssrfPolicy: { dangerouslyAllowPrivateNetwork: true },
        };
        cfg.tools = { ...toolPolicy, codeMode: false, toolSearch: false };
        const agent = (((cfg.agents ??= {}).entries ??= {}).qa ??= {});
        agent.tools = toolPolicy;
        return cfg;
      },
    });
    const tabs = async () =>
      readTabs(await gateway.call("browser.request", { method: "GET", path: "/tabs" }));
    const turn = async (sessionKey: string, marker: string, calls: Record<string, unknown>[]) => {
      model.scripts.set(marker, calls);
      await gateway.call("chat.send", {
        sessionKey,
        message: `Use the browser. [browser-proof:${marker}]`,
        idempotencyKey: randomUUID(),
      });
      await expect.poll(() => model.done.has(marker), { timeout: 90_000 }).toBe(true);
    };
    const sessionA = `agent:qa:dashboard:browser-a-${randomUUID()}`;
    const sessionB = `agent:qa:dashboard:browser-b-${randomUUID()}`;
    await gateway.call("sessions.create", { key: sessionA, label: "Browser session A" });
    await gateway.call("sessions.create", { key: sessionB, label: "Browser session B" });

    await turn(sessionA, "a-open", [{ action: "open", url: `${site.origin}/a` }]);
    await turn(sessionB, "b-open", [{ action: "open", url: `${site.origin}/b` }]);
    const opened = await tabs();
    const tabA = opened.find((tab) => tab.url === `${site.origin}/a`)?.targetId;
    const tabB = opened.find((tab) => tab.url === `${site.origin}/b`)?.targetId;
    expect(tabA).toBeDefined();
    expect(tabB).toBeDefined();

    // A acts without naming a tab, after B was the last session to use the profile.
    await turn(sessionA, "a-navigate", [{ action: "navigate", url: `${site.origin}/a-next` }]);
    const after = await tabs();
    const urlOf = (targetId?: string) => after.find((tab) => tab.targetId === targetId)?.url;
    const trace = {
      before: opened.map(({ url }) => url.replace(site.origin, "<site>")),
      after: {
        a: urlOf(tabA)?.replace(site.origin, "<site>"),
        b: urlOf(tabB)?.replace(site.origin, "<site>"),
      },
    };
    process.stderr.write(`[browser-session-tabs-proof] ${JSON.stringify(trace)}\n`);
    expect(urlOf(tabA)).toBe(`${site.origin}/a-next`);
    expect(urlOf(tabB)).toBe(`${site.origin}/b`);
  },
);

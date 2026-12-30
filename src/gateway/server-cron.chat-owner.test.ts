import { existsSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/users.js";
import { createDefaultDeps } from "../cli/deps.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { CronJobCreate } from "../cron/types.js";
import {
  bindLegacyPluginSdkResourceHost,
  LegacyPluginSdkResourceHost,
} from "../plugins/legacy-sdk-resource-host.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import { buildGatewayCronService } from "./server-cron.js";

const hostKinds = ["command", "watched command", "stream"] as const;
const agentKinds = ["agent turn", "script", "reminder"] as const;
const kinds = [...hostKinds, ...agentKinds] as const;
type Kind = (typeof kinds)[number];
type Way = "create" | "edit" | "switch on";

const isHostKind = (kind: Kind) => hostKinds.some((host) => host === kind);
const sessionKey = "agent:main:main";
const channelRequester = {
  version: 1,
  channel: "telegram",
  accountId: "default",
  senderId: "789",
} as const;

function definition(kind: Kind, marker: string): Pick<CronJobCreate, "schedule" | "payload"> {
  const every = { kind: "every", everyMs: 3_600_000 } as const;
  const touch = `echo ran > ${JSON.stringify(marker)}`;
  const turn: CronJobCreate["payload"] = {
    kind: "agentTurn",
    message: "Check the garden.",
    toolsAllow: ["read"],
  };
  switch (kind) {
    case "command":
      return { schedule: every, payload: { kind: "command", argv: ["/bin/sh", "-c", touch] } };
    case "watched command":
      return { schedule: { kind: "on-exit", command: `${touch}; sleep 30` }, payload: turn };
    case "stream":
      return {
        schedule: { kind: "stream", command: ["/bin/sh", "-c", `${touch}; sleep 30`] },
        payload: turn,
      };
    case "script":
      return {
        schedule: every,
        payload: {
          kind: "script",
          script: `await write({ path: ${JSON.stringify(marker)}, content: "ran" }); return 1;`,
          toolsAllow: ["write"],
        },
      };
    case "reminder":
      return { schedule: every, payload: { kind: "systemEvent", text: "Water the garden." } };
    case "agent turn":
      return { schedule: every, payload: turn };
  }
  return kind satisfies never;
}

async function observe(kind: Kind, options: { listed: boolean; way?: Way }) {
  let modelRequests = 0;
  const model = createServer((_request, response) => {
    modelRequests += 1;
    response.writeHead(400, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: "synthetic model stop" } }));
  });
  await new Promise<void>((resolve) => {
    model.listen(0, "127.0.0.1", resolve);
  });
  try {
    return await withOpenClawTestState(
      { scenario: "minimal", prepareProfileCatalog: true },
      async (state) => {
        ensureProfileForEmail("alice@example.test");
        const cfg = {
          agents: {
            defaults: { model: "openai/gpt-4.1" },
            entries: { main: { workspace: state.workspaceDir } },
          },
          models: {
            providers: {
              openai: {
                apiKey: "synthetic-automation-test-key",
                baseUrl: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`,
                models: [],
              },
            },
          },
          commands: { ownerAllowFrom: [options.listed ? "telegram:789" : "telegram:456"] },
          cron: { triggers: { enabled: true } },
          gateway: {
            auth: { mode: "trusted-proxy", trustedProxy: { userHeader: "x-forwarded-user" } },
            roles: {
              default: "member",
              definitions: {
                member: { scopes: ["operator.read"], agents: "*", sessions: { others: "none" } },
              },
            },
          },
        } as OpenClawConfig;
        setRuntimeConfigSnapshot(cfg);
        const context = createDirectChatContext({ getRuntimeConfig: () => cfg });
        context.resolveGatewayContext = () => context;
        const scheduler = createTestGatewayScheduler();
        const service = buildGatewayCronService({
          cfg,
          storePath: state.path("cron", "jobs.json"),
          scheduler,
          deps: createDefaultDeps(),
          broadcast: vi.fn(),
          resolveGatewayContext: context.resolveGatewayContext,
        });
        const { cron } = service;
        context.cron = cron;
        const sdkResources = new LegacyPluginSdkResourceHost();
        sdkResources.bindScheduler(scheduler);
        bindLegacyPluginSdkResourceHost(context.resolveGatewayContext, sdkResources);
        await replaceSessionEntry({ sessionKey }, { sessionId: "chat", updatedAt: 1 });
        const marker = state.path("ran");
        const usesTools = kind !== "command" && kind !== "reminder";
        const saved = {
          saver: { profileId: GATEWAY_OWNER_PROFILE_ID, channelRequester },
          ...(usesTools
            ? {
                scheduledToolPolicy: {
                  version: 1,
                  mode: "account",
                  ownerSessionKey: sessionKey,
                  ownerAccountId: "default",
                } as const,
                toolsAllowProvenance: {
                  version: 1,
                  source: "authenticated-requester",
                  callerOrigin: { kind: "external", channel: "telegram" },
                  channelRequester,
                } as const,
              }
            : {}),
        };
        try {
          const { id } = await cron.add(
            {
              name: kind,
              enabled: options.way !== "switch on",
              agentId: "main",
              sessionTarget: kind === "reminder" ? "main" : "isolated",
              wakeMode: "next-heartbeat",
              ...(kind === "reminder" ? {} : { delivery: { mode: "none" } as const }),
              failureAlert: { channel: "telegram", to: "456" },
              owner: { agentId: "main", sessionKey, accountId: "default" },
              ...definition(kind, marker),
            },
            saved,
          );
          if (options.way === "edit" || options.way === "switch on") {
            await cron.update(
              id,
              options.way === "edit" ? { name: "renamed" } : { enabled: true },
              saved,
            );
          }
          if (kind === "watched command") {
            await service.reconcileExitWatchers();
          } else if (kind === "stream") {
            await service.reconcileStreamWatchers();
          } else {
            await cron.run(id, "force");
          }
          const read = async () => expectDefined(await cron.readJob(id), "saved automation");
          for (let wait = 0; isHostKind(kind) && wait < 50 && !existsSync(marker); wait += 1) {
            const { lastError, streamError } = (await read()).state;
            if (lastError || streamError) {
              break;
            }
            await delay(100);
          }
          const job = await read();
          return {
            enabled: job.enabled,
            ran: existsSync(marker),
            modelRequests,
            status: job.state.lastStatus ?? job.state.streamStatus,
            error: job.state.lastError ?? job.state.streamError ?? "",
            alerted: job.state.lastFailureAlertAtMs !== undefined,
          };
        } finally {
          await service.stopStreamWatchers();
          await cron.stopAndDrain?.();
          await sdkResources.close();
        }
      },
    );
  } finally {
    clearRuntimeConfigSnapshot();
    model.closeAllConnections();
    await new Promise((resolve) => {
      model.close(resolve);
    });
  }
}

function expectStarted(kind: Kind, seen: Awaited<ReturnType<typeof observe>>) {
  const detail = JSON.stringify({ kind, seen });
  expect(seen.enabled, detail).toBe(true);
  if (kind === "agent turn" || kind === "reminder") {
    expect(seen.modelRequests, detail).toBeGreaterThan(0);
  } else {
    expect(seen.ran, detail).toBe(true);
  }
}

it.each(kinds)("runs a listed chat owner's %s without a Shared owner entry", async (kind) => {
  expectStarted(kind, await observe(kind, { listed: true }));
});

it.each(hostKinds)("refuses a former chat owner's %s and says so", async (kind) => {
  const seen = await observe(kind, { listed: false });
  expect(seen, JSON.stringify(seen)).toMatchObject({
    enabled: true,
    ran: false,
    error: expect.stringContaining(
      kind === "stream"
        ? "its owner can no longer run it"
        : "The access of the person who started it has ended.",
    ),
    alerted: true,
  });
});

it.each(agentKinds)("keeps running a former chat owner's %s", async (kind) => {
  expectStarted(kind, await observe(kind, { listed: false }));
});

it.each(["create", "edit", "switch on"] as const)(
  "runs every automation a listed chat owner saves by %s",
  { timeout: 180_000 },
  async (way) => {
    for (const kind of kinds) {
      expectStarted(kind, await observe(kind, { listed: true, way }));
    }
  },
);

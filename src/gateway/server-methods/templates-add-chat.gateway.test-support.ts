import { expect, vi } from "vitest";
import type { ModelChoice } from "../../../packages/gateway-protocol/src/schema/model-catalog.js";
import {
  registerRuntimeConfigWriteListener,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { getRuntimeConfigWriteApplication } from "../../config/runtime-write-application.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import type { DedupeEntry } from "../server-shared.js";
import { createDeletionCron } from "./agents-delete.fixture.test-support.js";
import { templatesAddHandlers } from "./templates-add.js";
import type { GatewayRequestHandlerOptions, RespondFn } from "./types.js";

/** One isolated Gateway request owner: real config, state, sessions and installers. */
export async function withGateway(
  run: (gateway: {
    state: OpenClawTestState;
    config: () => OpenClawConfig;
    root: string;
    cron: ReturnType<typeof createDeletionCron>["cron"];
    cronAddCount: () => number;
    events: Array<{ stage: string; agentId: string }>;
    add: (params: Record<string, unknown>, timeZone?: string) => Promise<Parameters<RespondFn>>;
    status: (requestId: string, agentId: string, recoveryScope?: string) => Promise<unknown>;
    workspace: (agentId: string) => string;
  }) => Promise<void>,
  entries: NonNullable<OpenClawConfig["agents"]>["entries"] = {},
  tools?: OpenClawConfig["tools"],
  hostModels: ModelChoice[] | Error = [],
) {
  await withOpenClawTestState(
    {
      label: "template-chat-add",
      env: {
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
        OPENCLAW_DISABLE_BUNDLED_SOURCE_OVERLAYS: "1",
        OPENCLAW_CLAWHUB_URL: undefined,
        CLAWHUB_URL: undefined,
      },
    },
    async (state) => {
      let config: OpenClawConfig = {
        ...(tools ? { tools } : {}),
        gateway: { controlUi: { experimental: { templates: true } } },
        agents: {
          entries: { main: { workspace: state.path("existing-workspace") }, ...entries },
          ...(Object.keys(entries).length > 0 ? { ownership: "explicit" as const } : {}),
          defaults: { model: "ollama/test-model" },
        },
        // Installed but disabled: the condition that used to stop Add after admission.
        plugins: { entries: { "expedia-openclaw": { enabled: false } } },
      };
      await state.writeConfig(config);
      setRuntimeConfigSnapshot(config);
      const unsubscribe = registerRuntimeConfigWriteListener((event) => {
        config = event.sourceConfig;
        setRuntimeConfigSnapshot(config);
        getRuntimeConfigWriteApplication(event)?.claim()?.settle("applied");
      });
      const { cron, stop } = createDeletionCron(state);
      const cronAdd = vi.spyOn(cron, "add");
      const events: Array<{ stage: string; agentId: string }> = [];
      const dedupe = new Map<string, DedupeEntry>();
      const owner = "original-browser";
      let request = 0;
      try {
        await run({
          state,
          config: () => config,
          root: state.path("registry-artifact"),
          cron,
          cronAddCount: () => cronAdd.mock.calls.length,
          events,
          workspace: (agentId) => config.agents!.entries![agentId]!.workspace!,
          status: async (requestId, agentId, recoveryScope = owner) => {
            const respond = vi.fn<RespondFn>();
            await templatesAddHandlers["templates.add.status"]!({
              req: { type: "req", id: "observe", method: "templates.add.status" },
              params: { requestId, agentId },
              client: { connId: "replacement-connection", recoveryScope },
              context: { dedupe },
              respond,
            } as unknown as GatewayRequestHandlerOptions);
            expect(respond.mock.calls[0]?.[0]).toBe(true);
            return respond.mock.calls[0]![1];
          },
          add: async (params, timeZone) => {
            const respond = vi.fn<RespondFn>();
            await templatesAddHandlers["templates.add.apply"]!({
              req: { type: "req", id: `add-${++request}`, method: "templates.add.apply" },
              params,
              respond,
              client: {
                connId: "administrator",
                recoveryScope: owner,
                connect: {
                  role: "operator",
                  scopes: ["operator.admin"],
                  client: { mode: "ui", timeZone },
                },
              },
              context: {
                dedupe,
                getRuntimeConfig: () => config,
                readPreparedModelsList: async () => {
                  if (hostModels instanceof Error) {
                    throw hostModels;
                  }
                  return { models: hostModels };
                },
                broadcastToConnIds: (_event: string, payload: { stage: string; agentId: string }) =>
                  events.push({ stage: payload.stage, agentId: payload.agentId }),
                cron,
              },
              isWebchatConnect: () => false,
            } as unknown as GatewayRequestHandlerOptions);
            expect(respond).toHaveBeenCalledOnce();
            return respond.mock.calls[0]!;
          },
        });
      } finally {
        unsubscribe();
        await stop();
      }
    },
  );
}

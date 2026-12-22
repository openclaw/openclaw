import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/plugin-test-runtime";
import * as providerAuth from "openclaw/plugin-sdk/provider-auth";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCodexAuthProfileSelection } from "./app-server/auth-profile-selection.js";
import { resolveCodexSupervisionAppServerRuntimeOptions } from "./app-server/config-runtime.js";
import { testCodexAppServerBindingStore } from "./app-server/session-binding.test-helpers.js";
import { createRequestClientHarness } from "./app-server/test-support.js";
import { createCodexThreadsTool } from "./native-thread-tool.js";
import { MAX_TRANSCRIPT_PAGE_BYTES } from "./session-catalog-parsing.js";
import { createCodexSupervisionTools } from "./supervision-tools.js";

const auth = createCodexAuthProfileSelection(providerAuth);

const sharedClientMocks = vi.hoisted(() => ({
  createIsolatedCodexAppServerClient: vi.fn(),
  getLeasedSharedCodexAppServerClient: vi.fn(),
  releaseLeasedSharedCodexAppServerClient: vi.fn(),
  retireSharedCodexAppServerClientIfCurrent: vi.fn(),
}));

vi.mock("./app-server/shared-client.js", () => sharedClientMocks);

type ToolOptions = Parameters<typeof createCodexSupervisionTools>[0];
const sessionParams = { endpoint_id: "local", thread_id: "thread-1" };
const readConfig = () => ({
  appServer: { homeScope: "agent" as const },
  supervision: { enabled: true, allowRawTranscripts: true },
});
const writeConfig = (command = "codex-a", allowWriteControls = true) => ({
  supervision: {
    enabled: true,
    allowWriteControls,
    endpoints: [{ id: "local", transport: "stdio-proxy" as const, command }],
  },
});

function selectedProfile(
  read: () => string | undefined,
): Pick<ToolOptions, "resolveAuthProfileId" | "withAuthProfileIdAtEffect"> {
  return {
    resolveAuthProfileId: async () => "synthetic:account",
    withAuthProfileIdAtEffect: async (_params, consume) =>
      consume({ read: async () => read(), assertCurrent() {} }),
  };
}

function createTool(
  name: string,
  getPluginConfig: ToolOptions["getPluginConfig"],
  options: Partial<ToolOptions> = {},
) {
  return createCodexSupervisionTools({
    getPluginConfig,
    senderIsOwner: true,
    env: {},
    resolveAuthProfileId: auth.resolveCodexAppServerAuthProfileIdForAgent,
    withAuthProfileIdAtEffect: auth.withCodexAppServerAuthProfileIdAtEffect,
    resolveRuntimeOptions: resolveCodexSupervisionAppServerRuntimeOptions,
    ...options,
  }).find((candidate) => candidate.name === name)!;
}

const clients: Array<ReturnType<typeof createRequestClientHarness>["client"]> = [];
const threadResponse = (type = "idle", fields = {}) => ({
  thread: { id: "thread-1", status: { type }, ...fields },
});
function respondingClient(result: (method: string, params: unknown) => unknown) {
  const harness = createRequestClientHarness((method, id, params, send) =>
    send({ id, result: result(method, params) }),
  );
  clients.push(harness.client);
  return harness;
}

describe("Codex supervision request lifetime", () => {
  beforeEach(() => {
    sharedClientMocks.getLeasedSharedCodexAppServerClient.mockReset();
    sharedClientMocks.releaseLeasedSharedCodexAppServerClient.mockReset();
  });
  afterEach(() => clients.splice(0).forEach((client) => client.close()));

  it.each(
    [false, true].flatMap((native) =>
      [
        "ok",
        "revoke",
        "late",
        "changed",
        "oversized",
        "started",
        "completed",
        "replaced",
        "first turn",
        "first after cursor",
        "unchanged after cursor",
        ...(native ? [] : ["account"]),
      ].map((timing) => ({
        native,
        timing,
      })),
    ),
  )(
    "uses one client for a paginated transcript and checks access between pages (native=$native, timing=$timing)",
    async ({ native, timing }) => {
      let config = readConfig();
      const methods: string[] = [];
      let itemPages = 0;
      let metadataReads = 0;
      const firstTurn = timing === "first turn" || timing === "first after cursor";
      const continuation = timing === "first after cursor" || timing === "unchanged after cursor";
      const confirmations: unknown[] = [];
      const startedAt = performance.now();
      const now = vi.spyOn(performance, "now").mockReturnValue(startedAt);
      try {
        const harness = respondingClient((method, params) => {
          methods.push(method);
          if (method === "thread/read") {
            metadataReads++;
            if (firstTurn) {
              return threadResponse("idle", { historyMode: "paginated", updatedAt: 1, turns: [] });
            }
            const active = timing === "completed" || (timing === "started" && itemPages > 0);
            return threadResponse(active ? "active" : "idle", {
              historyMode: "paginated",
              turns: [],
            });
          }
          if (method === "thread/turns/list") {
            if (firstTurn && metadataReads < 2) {
              return { data: [] };
            }
            if (continuation && metadataReads === 2) {
              confirmations.push(params);
              if (confirmations.length === 1) {
                return { data: [], nextCursor: "more-turns" };
              }
            }
            if (timing === "revoke") {
              config = {
                ...config,
                supervision: { ...config.supervision, allowRawTranscripts: false },
              };
            }
            const running = timing === "started" || (timing === "completed" && !itemPages);
            const id = timing === "replaced" && itemPages ? "turn-2" : "turn-1";
            return {
              data: [
                {
                  id,
                  status: running ? "inProgress" : "completed",
                  itemsView: "notLoaded",
                  items: [],
                },
              ],
            };
          }
          if (method === "thread/items/list") {
            itemPages++;
            if (timing === "oversized") {
              const id = String(itemPages);
              const item = {
                id,
                type: "agentMessage",
                text: "é".repeat(MAX_TRANSCRIPT_PAGE_BYTES / 8),
              };
              return { data: [{ turnId: "turn-1", item }], nextCursor: itemPages < 5 ? id : null };
            }
            if (timing === "late") {
              now.mockReturnValue(startedAt + 86_400_000);
            }
            if (timing === "changed") {
              config = {
                ...config,
                supervision: { ...config.supervision, allowRawTranscripts: false },
              };
            }
            return {
              data: [
                { turnId: "turn-1", item: { id: "message", type: "agentMessage", text: "Reply" } },
              ],
            };
          }
          throw new Error(`unexpected method ${method}`);
        });
        sharedClientMocks.getLeasedSharedCodexAppServerClient.mockResolvedValue(harness.client);
        const tool = native
          ? createCodexThreadsTool({
              context: { config: {}, senderIsOwner: true },
              bindingStore: testCodexAppServerBindingStore,
              runtime: createPluginRuntimeMock(),
              getPluginConfig: () => config,
            })!
          : createTool(
              "codex_session_read",
              () => config,
              selectedProfile(() =>
                timing === "account" && methods.includes("thread/turns/list")
                  ? undefined
                  : "synthetic:account",
              ),
            );
        const result = tool.execute("read", {
          ...sessionParams,
          action: "read",
          include_turns: true,
        });
        if (timing === "oversized") {
          await expect(result.then(() => undefined)).rejects.toThrow(
            /exceeds the safe response size/,
          );
          expect(itemPages).toBe(4);
        } else if (
          timing === "started" ||
          timing === "completed" ||
          timing === "replaced" ||
          firstTurn
        ) {
          await expect(result).rejects.toThrow(/history changed.*retry/);
        } else if (timing === "late") {
          await expect(result).rejects.toThrow("thread/read timed out");
          expect(methods).toEqual(["thread/read", "thread/turns/list", "thread/items/list"]);
        } else if (timing === "account") {
          await expect(result).rejects.toThrow("endpoint local was removed or changed");
          expect(methods).toEqual(["thread/read", "thread/turns/list"]);
        } else if (timing === "revoke" || timing === "changed") {
          await expect(result).rejects.toThrow(
            native
              ? /native thread ownership changed/
              : /Codex (?:supervision|session reads).*disabled/,
          );
          expect(methods).toEqual(
            timing === "revoke"
              ? ["thread/read", "thread/turns/list"]
              : ["thread/read", "thread/turns/list", "thread/items/list"],
          );
        } else {
          const response = {
            thread: { turns: [{ id: "turn-1", items: [{ id: "message", text: "Reply" }] }] },
          };
          await expect(result).resolves.toMatchObject({
            details: native ? response : { response },
          });
          expect(methods).toEqual([
            "thread/read",
            "thread/turns/list",
            "thread/items/list",
            "thread/read",
            "thread/turns/list",
            ...(continuation ? ["thread/turns/list"] : []),
          ]);
        }
        if (continuation) {
          expect(confirmations).toMatchObject([{ limit: 1 }, { limit: 1, cursor: "more-turns" }]);
        }
        expect(sharedClientMocks.getLeasedSharedCodexAppServerClient).toHaveBeenCalledOnce();
        expect(sharedClientMocks.releaseLeasedSharedCodexAppServerClient).toHaveBeenCalledOnce();
      } finally {
        now.mockRestore();
      }
    },
  );

  it.each([
    { toolName: "codex_session_read", timing: "account" },
    ...["codex_session_read", "codex_sessions_list", "codex_endpoint_probe"].flatMap((toolName) =>
      ["response", "final-auth"].map((timing) => ({ toolName, timing })),
    ),
  ])("$toolName honors revocation at $timing", async ({ toolName, timing }) => {
    const privateText = "private transcript contents";
    const pluginConfig = readConfig();
    let responseReturned = false;
    let selected: string | undefined = "synthetic:account";
    const revoke = () => {
      pluginConfig.supervision = {
        enabled: toolName !== "codex_endpoint_probe",
        allowRawTranscripts: false,
      };
    };
    const harness = respondingClient((method) => {
      if (method === "thread/read" || toolName === "codex_endpoint_probe") {
        responseReturned = true;
        if (timing === "response") {
          revoke();
        } else if (timing === "account") {
          selected = undefined;
        }
      }
      return method === "thread/loaded/list"
        ? { data: toolName === "codex_endpoint_probe" ? [] : ["thread-1"] }
        : threadResponse("idle", {
            preview: privateText,
            name: privateText,
            turns: [{ text: privateText }],
          });
    });
    sharedClientMocks.getLeasedSharedCodexAppServerClient.mockResolvedValue(harness.client);
    const tool = createTool(
      toolName,
      () => pluginConfig,
      selectedProfile(() => {
        if (responseReturned && timing === "final-auth") {
          revoke();
        }
        return selected;
      }),
    );
    const result = tool.execute("read", sessionParams);
    if (timing === "account") {
      await expect(result).rejects.toThrow("endpoint local was removed or changed");
    } else if (toolName === "codex_sessions_list") {
      expect(JSON.stringify(await result)).not.toContain(privateText);
    } else {
      await expect(result).rejects.toThrow(/Codex (?:supervision|session reads).*disabled/);
    }
  });

  it.each([
    { toolName: "codex_session_send", method: "turn/steer" },
    { toolName: "codex_session_interrupt", method: "turn/interrupt" },
  ])(
    "keeps $method bound to current policy through client acquisition",
    async ({ toolName, method }) => {
      for (const change of ["none", "policy", "endpoint"] as const) {
        let pluginConfig = writeConfig();
        const harness = respondingClient((requestMethod) =>
          requestMethod === "thread/read"
            ? threadResponse("active", { turns: [{ id: "turn-1", status: "inProgress" }] })
            : {},
        );
        const acquiringMutation = createDeferred<void>();
        const acquired = createDeferred<typeof harness.client>();
        sharedClientMocks.getLeasedSharedCodexAppServerClient
          .mockResolvedValueOnce(harness.client)
          .mockImplementationOnce(() => {
            acquiringMutation.resolve();
            return acquired.promise;
          });
        const tool = createTool(toolName, () => pluginConfig);
        const mutation = tool.execute("control", { ...sessionParams, text: "continue" });
        void mutation.catch(() => {});
        try {
          await Promise.race([acquiringMutation.promise, mutation]);
          if (change === "policy") {
            pluginConfig = writeConfig("codex-a", false);
          } else if (change === "endpoint") {
            pluginConfig = writeConfig("codex-b");
          }
          acquired.resolve(harness.client);
          if (change === "none") {
            await expect(mutation).resolves.toMatchObject({
              details: { result: { threadId: "thread-1", turnId: "turn-1" } },
            });
          } else {
            await expect(mutation).rejects.toThrow(
              change === "policy" ? "write controls are disabled" : "was removed or changed",
            );
          }
          expect(
            harness.writes.map((line) => (JSON.parse(line) as { method: string }).method),
          ).toEqual(change === "none" ? ["thread/read", method] : ["thread/read"]);
        } finally {
          acquired.resolve(harness.client);
          harness.client.close();
          await mutation.catch(() => {});
        }
      }
    },
  );
});

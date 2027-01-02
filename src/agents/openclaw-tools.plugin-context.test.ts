import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { pluginFixtureConfig } from "../plugins/loader-fixture-builders.test-support.js";
import { loadOpenClawPluginsAsync } from "../plugins/loader.js";
import { writePlugin } from "../plugins/loader.test-fixtures.js";
import { resolveMemoryAudienceFromEntry } from "../plugins/memory-audience.js";
import { fakeSessionOwner } from "../plugins/memory-audience.test-support.js";
import { disposePluginRegistryInstances } from "../plugins/runtime.js";
import { withPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { withEnvAsync } from "../test-utils/env.js";
import { withTempDir } from "../test-utils/temp-dir.js";
import { readLanceDbImportPage } from "./knowledge-memory-import.js";
import {
  resolveOpenClawPluginToolInputs,
  type OpenClawPluginToolOptions,
} from "./openclaw-tools.plugin-context.js";
import { createAgentToolsSandboxContext } from "./test-helpers/agent-tools-sandbox-context.js";

vi.mock("../config/sessions/session-delivery-generation.js", async () => {
  const { fakeSessionGenerationModule } =
    await import("../plugins/memory-audience.test-support.js");
  return fakeSessionGenerationModule;
});

function resolve(options: OpenClawPluginToolOptions) {
  return resolveOpenClawPluginToolInputs({
    options: { config: {}, ...options },
    resolvedConfig: options.config,
  }).context;
}

it("limits plugin writes to the agent workspace even when the checkout is writable", () => {
  const sandbox = createAgentToolsSandboxContext({ workspaceDir: "/workspace" });
  const options = {
    agentSessionKey: "agent:main:workboard",
    sandboxed: true,
    config: { agents: { defaults: { sandbox: { workspaceAccess: "rw" } } } },
  } as const;
  expect(resolve({ ...options, sandbox }).sandboxWorkspaceWritable).toBe(true);
  expect(
    resolve({ ...options, sandbox: { ...sandbox, required: true } }).sandboxWorkspaceWritable,
  ).toBe(false);
  expect(
    resolve({ ...options, config: {}, sandbox: { ...sandbox, placement: true } })
      .sandboxWorkspaceWritable,
  ).toBe(false);
  expect(
    resolve({ ...options, sandbox: { ...sandbox, workspaceAccess: "ro" } })
      .sandboxWorkspaceWritable,
  ).toBe(false);
});

it("forwards one host-minted memory audience and its currency assertion", async () => {
  const sessionId = randomUUID();
  const sessionKey = "agent:main:direct:owner";
  const entry = { sessionId, updatedAt: 1, chatType: "direct" as const };
  fakeSessionOwner.rows.set(sessionKey, entry);
  onTestFinished(() => {
    fakeSessionOwner.rows.delete(sessionKey);
  });
  const resolution = await resolveMemoryAudienceFromEntry(
    {
      agentId: "main",
      sessionKey,
      sessionId,
      senderIsOwner: true,
      storePath: "/tmp/openclaw-tools/main.sqlite",
    },
    entry,
  );
  const memoryAudience = resolution.status === "granted" ? resolution.audience : undefined;
  if (resolution.status === "granted") {
    onTestFinished(resolution.release);
  }
  expect(memoryAudience).toBeDefined();
  const bindings = (sources: string[], sandboxed = false) =>
    resolve({
      sandboxed,
      agentSessionKey: sessionKey,
      memoryAudience,
      config: {
        plugins: { entries: { "memory-lancedb": { config: { dbPath: "/private/fixture" } } } },
      },
      toolBindings: { knowledge_scribe: { kind: "memory", sources } },
    }).toolBindings;
  expect(bindings(["memory-md"])?.knowledge_memory_import_lancedb).toBeUndefined();
  expect(bindings(["memory-md", "lancedb"])).toMatchObject({
    knowledge_memory_import_expects_lancedb: true,
    knowledge_memory_import_lancedb: { read: expect.any(Function) },
  });
  expect(bindings(["daily-notes"])?.knowledge_memory_import_lancedb).toBeUndefined();
  expect(bindings(["memory-md", "lancedb"], true)?.knowledge_memory_import_lancedb).toBeUndefined();

  const result = resolve({ memoryAudience, agentSessionKey: sessionKey });

  expect(result.memoryAudience).toBe(memoryAudience);
  result.assertMemoryAudienceCurrent!();
  expect(() => resolve({ memoryAudience, agentSessionKey: "agent:main:other" })).toThrow(
    "memory audience is bound to a different session",
  );

  fakeSessionOwner.rows.set(sessionKey, { ...entry, lifecycleRevision: randomUUID() });
  expect(() => result.assertMemoryAudienceCurrent!()).toThrow(
    "memory audience is no longer current",
  );
});

it.each(["active", "slot-disabled"] as const)(
  "reads the installed LanceDB API from its %s plugin instance",
  async (mode) => {
    await withTempDir("scribe-inactive-lancedb-", async (root) => {
      const id = "memory-lancedb";
      const registered = path.join(root, "registered");
      const plugin = writePlugin({
        dir: path.join(root, "plugin"),
        id,
        filename: "index.cjs",
        configSchema: { type: "object", additionalProperties: true },
        body: `module.exports = { id:"memory-lancedb", kind:"memory", register() {
          require("node:fs").writeFileSync(${JSON.stringify(registered)}, "");
        } };`,
      });
      await writeFile(
        path.join(plugin.dir, "api.cjs"),
        'exports.readMemoryImportPage = ({resolvePath}) => resolvePath("data/lancedb");',
      );
      const config = pluginFixtureConfig(plugin, {
        enabled: true,
        config: { dbPath: path.join(root, "db") },
      });
      config.plugins.slots.memory = mode === "active" ? id : "knowledge";
      await withEnvAsync(
        { OPENCLAW_STATE_DIR: path.join(root, "state"), OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" },
        async () => {
          const registry = await loadOpenClawPluginsAsync({
            config,
            onlyPluginIds: [id],
            cache: false,
            activate: false,
          });
          try {
            const record = registry.plugins.find((candidate) => candidate.id === id);
            expect(record?.status).toBe(mode === "active" ? "loaded" : "disabled");
            if (mode === "active") {
              await rm(path.join(plugin.dir, "api.cjs"));
            }
            await expect(
              withPluginRuntimeGatewayRequestScope(
                { pluginRegistry: registry, isWebchatConnect: () => false },
                () => readLanceDbImportPage(config, "main"),
              ),
            ).resolves.toBe(path.join(plugin.dir, "data", "lancedb"));
            expect(existsSync(registered)).toBe(mode === "active");
          } finally {
            await disposePluginRegistryInstances(registry);
          }
        },
      );
    });
  },
);

it.each([
  [" local ", " model ", "local", "model", "local/model"],
  ["openrouter", "openrouter/auto", "openrouter", "openrouter/auto", "openrouter/auto"],
])(
  "normalizes active model metadata for %s/%s",
  (modelProvider, inputId, provider, modelId, modelRef) => {
    expect(resolve({ modelProvider, modelId: inputId }).activeModel).toStrictEqual({
      provider,
      modelId,
      modelRef,
    });
  },
);

it("uses requester agent override for synthetic embedded session keys", () => {
  const recallWorkspace = path.join(process.cwd(), "tmp-recall-workspace");
  const config = {
    agents: {
      defaults: { workspace: path.join(process.cwd(), "tmp-default-workspace") },
      entries: { main: {}, recall: { workspace: recallWorkspace } },
    },
  } as never;
  const result = resolve({
    config,
    agentSessionKey: "explicit:user-session:active-memory:abc123",
    requesterAgentIdOverride: "recall",
  });

  expect(result).toMatchObject({ agentId: "recall", workspaceDir: recallWorkspace });
});

it("keeps the routable conversation target ahead of the native channel id", () => {
  const result = resolve({
    agentChannel: "slack",
    currentMessagingTarget: "user:U123",
    currentChannelId: "D123",
  });

  expect(result.deliveryContext?.to).toBe("user:U123");
});

it.each([
  { approvalReviewerDeviceIds: ["device-reviewer"] },
  { approvalReviewerDeviceId: "device-reviewer" },
])("carries host-selected approval reviewers into plugin tools: %j", (options) => {
  expect(resolve(options).approvalReviewerDeviceIds).toEqual(["device-reviewer"]);
});

it("forwards the run id, trigger, scheduled-run state, and host-stamped input provenance to plugin tools", () => {
  const inputProvenance = {
    kind: "internal_system" as const,
    sourceTool: "exec",
    runId: "owner-run",
  };
  expect(
    resolve({ runId: "wake-run", runTrigger: "event", scheduledRun: true, inputProvenance }),
  ).toMatchObject({
    runId: "wake-run",
    runTrigger: "event",
    scheduledRun: true,
    inputProvenance,
  });
});

it("quotes only the latest speaker when several people write during one turn", () => {
  const said = (senderId: string, content: string, provenance?: { kind: "internal_system" }) => ({
    role: "user" as const,
    content,
    timestamp: 1,
    provenance,
    __openclaw: { senderId },
  });
  const quote = resolve({
    getCurrentUserMessages: () => [
      said("alice", "Use the billing account."),
      said("bob", "Send it on Friday."),
      said("alice", "Attach the signed copy."),
      said("system", "A background task finished.", { kind: "internal_system" }),
    ],
  }).resolveUserMessageExcerpt!;

  expect(quote("Use the billing account.")).toBe("Use the billing account.");
  expect(quote("Attach the signed copy.")).toBe("Attach the signed copy.");
  expect(quote("Send it on Friday.")).toBeUndefined();
  expect(quote("A background task finished.")).toBeUndefined();
});

it("quotes a linked person across channels but not a stranger with the same sender id", () => {
  const said = (content: string, messageProvider: string, operatorProfileId?: string) => ({
    role: "user" as const,
    content,
    timestamp: 1,
    __openclaw: {
      senderId: "4242",
      requesterOrigin: {
        sessionKey: "agent:main:main",
        messageProvider,
        senderId: "4242",
        operatorProfileId,
      },
    },
  });
  const quote = resolve({
    getCurrentUserMessages: () => [
      said("Use the billing account.", "webchat", "alice"),
      said("Send it on Friday.", "discord"),
      said("Attach the signed copy.", "telegram", "alice"),
    ],
  }).resolveUserMessageExcerpt!;

  expect(quote("Use the billing account.")).toBe("Use the billing account.");
  expect(quote("Attach the signed copy.")).toBe("Attach the signed copy.");
  expect(quote("Send it on Friday.")).toBeUndefined();
});

it.each([
  [["Budget is $1200.", "Budget is $12.00."], "Budget  is $12.00.", "Budget is $12.00."],
  [["Budget is $1200.", "Budget is $12.00."], "Budget  is $1200.", "Budget is $1200."],
  [["Budget is $1200.", "Budget is $12.00."], "Budget is $12.00!", "Budget is $12.00."],
  [["Budget is $12.00.", "Budget is $1200."], "Budget  is $12.00.", "Budget is $12.00."],
  [["Budget is $12.00.", "Budget is $1200."], "Budget  is $1200.", "Budget is $1200."],
  [["Budget is $12.00.", "Budget is $1200."], "Budget is $1200!", "Budget is $1200."],
  [["Budget is $1,200.", "Budget is $1."], "Budget  is $1.", "Budget is $1."],
  [["Budget is $1.", "Budget is $1,200."], "Budget  is $1.", "Budget is $1."],
  [["Temperature is -5.", "Temperature is 5."], "Temperature is 5!", "Temperature is 5."],
  [["Pay the bill, please.", "Use option B."], "Pay the bill please.", "Pay the bill, please."],
  [["Budget is $1,200.", "Save that budget."], "Budget is $1!", undefined],
  [["Budget is $1,200."], "Budget is $1!", undefined],
  [["Budget is $1,200."], "Budget is $1", undefined],
  [["Budget is $1,200."], "200.", undefined],
  [["Budget is $1200."], "Budget is $12", undefined],
  [["Budget is $1200."], "Budget is $12.00.", undefined],
  [["Budget is $1200."], "Budget is $1300.", undefined],
  [["It is due 2026-12-22."], "due 2026", undefined],
  [["Budget is $1,200, or $1 per seat."], "$1", "$1"],
  [["Budget is $12k."], "Budget is $12", "Budget is $12"],
  [["Budget is $1.2 million."], "Budget is $1.2", "Budget is $1.2"],
  [["Order items 3, 5 and 7."], "Order  items 3", "Order items 3"],
  [["Pay the bill, please."], "Pay the bill please.", "Pay the bill, please."],
])("keeps numbers whole when %j is quoted as %j", (texts, excerpt, expected) => {
  const { resolveUserMessageExcerpt } = resolve({
    getCurrentUserMessages: () =>
      texts.map((content) => ({ role: "user" as const, content, timestamp: 1 })),
  });
  expect(resolveUserMessageExcerpt!(excerpt)).toBe(expected);
});

it("scans a message once however often a refused amount repeats", () => {
  const countScans = (repeats: number) => {
    const { resolveUserMessageExcerpt } = resolve({
      getCurrentUserMessages: () => [
        { role: "user" as const, content: "$1200 ".repeat(repeats), timestamp: 1 },
      ],
    });
    const scans = vi.spyOn(String.prototype, "matchAll");
    try {
      expect(resolveUserMessageExcerpt!("$1!")).toBeUndefined();
      return scans.mock.calls.length;
    } finally {
      scans.mockRestore();
    }
  };

  expect(countScans(200)).toBe(countScans(1));
});

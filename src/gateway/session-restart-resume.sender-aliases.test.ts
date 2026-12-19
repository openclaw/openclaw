import "../test-utils/prepare-compiled-subprocesses.js";
import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { runEmbeddedAgent } from "../agents/embedded-agent.js";
import { captureRequesterOrigin } from "../agents/requester-origin.js";
import {
  configureEventState,
  openEventToolHost,
  runEventFixture,
} from "../auto-reply/reply/session-event.test-support.js";
import type { ChannelPlugin } from "../channels/plugins/types.public.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../plugins/runtime.js";
import { withSessionTurn } from "../sessions/session-controller.admission.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { createTestRegistry } from "../test-utils/channel-plugins.js";
import { decideChannelOwnerPrincipal } from "./operator-admission.js";
import { captureChannelOperatorRunAuthority } from "./operator-run-authority.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";
import {
  persistRunningSessionsForRestart,
  resumeMarkedSessions,
} from "./session-restart-resume.js";

// mock-isolation: Only model inference is synthetic; restart capture, resume, tool policy and exec stay real.
vi.mock("../agents/embedded-agent-runner/run.js", () => ({ runEmbeddedAgent: vi.fn() }));
const runEmbeddedAgentMock = vi.mocked(runEmbeddedAgent);

// Signal names a sender by phone number and reports their UUID as an alias (#222513).
const ACCOUNT = "default";
const SIGNAL_SENDER = "+15551234567";
const SIGNAL_UUID = "uuid:123e4567-e89b-12d3-a456-426614174000";
const { signalPlugin } = await loadBundledPluginFacade<{ signalPlugin: ChannelPlugin }>({
  pluginId: "signal",
  artifactBasename: "channel-plugin-api.ts",
});
const route = { channel: "signal", to: `signal:${SIGNAL_SENDER}`, accountId: ACCOUNT };

it.for([
  { label: "no sender entry", deny: undefined, outcome: "ran" },
  { label: "phone-number entry", deny: SIGNAL_SENDER, outcome: "gated" },
  { label: "UUID alias entry", deny: SIGNAL_UUID, outcome: "gated" },
] as const)(
  "applies the requester's sender policy to a turn resumed after a restart: $label",
  async (row, { signal, onTestFinished }) => {
    const target = {
      agentId: "main",
      sessionKey: `agent:main:signal:direct:${SIGNAL_SENDER}`,
      sessionId: "restart-sender-aliases",
    };
    await runEventFixture("restart-sender-aliases", onTestFinished, async (state) => {
      const registry = captureActivePluginRegistrySnapshot();
      onTestFinished(() => restoreActivePluginRegistrySnapshot(registry));
      setActivePluginRegistry(
        createTestRegistry([{ pluginId: "signal", source: "test", plugin: signalPlugin }]),
      );
      const config = await configureEventState(state, {
        commands: { ownerAllowFrom: [`signal:${SIGNAL_SENDER}`] },
        tools: {
          profile: "coding",
          codeMode: false,
          toolSearch: false,
          exec: { host: "gateway", mode: "full" },
          toolsBySender: {
            [`id:${SIGNAL_SENDER}`]: {},
            // Matched before the phone-number entry, as on the sender's ordinary turn.
            ...(row.deny ? { [`channel:signal:${row.deny}`]: { deny: ["exec"] } } : {}),
            "*": { deny: ["exec", "process", "nodes", "gateway"] },
          },
        },
      });
      await replaceSessionEntry(target, {
        sessionId: target.sessionId,
        updatedAt: Date.now(),
        permissionMode: "full",
        chatType: "direct",
        delivery: {
          kind: "external",
          route: { channel: route.channel, accountId: ACCOUNT, target: { to: route.to } },
          context: route,
          origin: { provider: route.channel, chatType: "direct", accountId: ACCOUNT },
        },
      });
      const owner = expectDefined(
        decideChannelOwnerPrincipal(config, {
          channelId: "signal",
          accountId: ACCOUNT,
          senderId: SIGNAL_SENDER,
        }),
        "Signal channel owner",
      );
      // The interrupted turn's tool authority, as an ordinary Signal turn binds it.
      await withSessionTurn(target, async (operation) => {
        await expectDefined(operation, "interrupted turn").bindToolAuthoritySnapshotAsync({
          personalToolOwner: {
            operatorAuthority: captureChannelOperatorRunAuthority({
              ...owner,
              getRuntimeConfig: () => config,
            }),
            senderId: SIGNAL_SENDER,
            requesterOrigin: captureRequesterOrigin({
              sessionKey: target.sessionKey,
              messageChannel: "signal",
              agentAccountId: ACCOUNT,
              chatType: "direct",
              senderId: SIGNAL_SENDER,
              senderAliases: [SIGNAL_UUID],
            }),
          },
          fingerprint: () => "restart-policy",
          fingerprintAsync: async () => "restart-policy",
          project: () => "restart-policy",
          projectAsync: async () => "restart-policy",
        });
        await persistRunningSessionsForRestart({ cfg: config });
      });
      const marker = path.join(state.workspaceDir, "resumed-exec.txt");
      const seen: { offered?: boolean; outcome?: string } = {};
      const resumed = createDeferred();
      runEmbeddedAgentMock.mockReset().mockImplementation(async (params) => {
        const { tools, close } = await openEventToolHost(params, "restart resume", {
          includeShellTools: true,
        });
        const exec = tools.find((tool) => tool.name === "exec");
        seen.offered = Boolean(exec);
        seen.outcome = await (
          exec
            ? exec.execute("resumed-exec", { command: `printf ran > '${marker}'` }).then(
                (result) =>
                  typeof result.details === "object" &&
                  result.details !== null &&
                  Reflect.get(result.details, "gated") === true
                    ? "gated"
                    : "ran",
                (error: unknown) => (error instanceof Error ? error.message : String(error)),
              )
            : Promise.resolve("absent")
        ).finally(close);
        resumed.resolve();
        return { payloads: [], meta: { durationMs: 1 } };
      });
      const warn = vi.fn();
      await resumeMarkedSessions({
        context: createContext([], () => config),
        signal: new AbortController().signal,
        log: { warn },
      });
      await withinTest(resumed.promise, signal);
      const ran = await fs.readFile(marker, "utf8").then(
        (text) => text === "ran",
        () => false,
      );
      expect({ ...seen, ran }, JSON.stringify(warn.mock.calls)).toEqual({
        offered: true,
        outcome: row.outcome,
        ran: row.outcome === "ran",
      });
    });
  },
);

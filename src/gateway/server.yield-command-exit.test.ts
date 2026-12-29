import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { nodeCommand } from "../agents/bash-tools.lifecycle.test-support.js";
import { loadTranscriptEvents } from "../config/sessions/session-accessor.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import { createChatFixture } from "./gateway-chat-fixture.test-support.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { waitForTestChatRun } from "./test-helpers.e2e.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

const hoisted = vi.hoisted(() => ({
  beforeCleanup: undefined as ((sessionId: string) => Promise<void>) | undefined,
}));

vi.mock(
  "../agents/embedded-agent-runner/run/attempt-subscription-cleanup.js",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../agents/embedded-agent-runner/run/attempt-subscription-cleanup.js")
      >();
    return {
      ...actual,
      waitForEmbeddedAbortSettle: async (
        params: Parameters<typeof actual.waitForEmbeddedAbortSettle>[0],
      ) => {
        await actual.waitForEmbeddedAbortSettle(params);
        const beforeCleanup = hoisted.beforeCleanup;
        if (params.reason === "sessions_yield" && beforeCleanup) {
          hoisted.beforeCleanup = undefined;
          await beforeCleanup(params.sessionId);
        }
      },
    };
  },
);

it(
  "completes a yielded turn when its command exits before the cleanup",
  { timeout: 120_000 },
  async () => {
    if (process.platform === "linux") {
      // The Linux relay and anchor must own children without source-loader hooks.
      const { prepareAndroidGatewayProcessOwner } =
        await import("../../scripts/lib/android-release-process-owner.js");
      await prepareAndroidGatewayProcessOwner(process.cwd(), tempDirs.make("yield-owner-"));
    }
    let workspace = "";
    let sessionKey = "";
    let sessionId = "";
    const requests: string[] = [];
    const count = (body: string | undefined, text: string) => (body?.split(text).length ?? 1) - 1;
    const rows = async () => {
      const events = await loadTranscriptEvents({
        agentId: "main",
        sessionId,
        sessionKey,
        storePath: resolveOpenClawAgentSqlitePath({ agentId: "main" }),
      });
      const messages = events.flatMap((event) =>
        isRecord(event) && isRecord(event.message) ? [event.message] : [],
      );
      return {
        aborted: messages.filter(
          ({ role, stopReason }) => role === "assistant" && stopReason === "aborted",
        ).length,
        exits: messages.filter(({ customType }) => customType === "openclaw:shell-approval-outcome")
          .length,
      };
    };
    const states: Awaited<ReturnType<typeof rows>>[] = [];
    hoisted.beforeCleanup = async (id) => {
      sessionId = id;
      states.push(await rows());
      await fs.writeFile(path.join(workspace, "release"), "");
      await vi.waitFor(async () => expect((await rows()).exits).toBe(1), {
        timeout: 30_000,
        interval: 50,
      });
      states.push(await rows());
    };
    const fixture = createChatFixture("yield-exit-race", {
      configure: (config) => {
        workspace = config.agents?.defaults?.workspace ?? "";
        return {
          ...config,
          plugins: { slots: { memory: "none" } },
          tools: {
            allow: ["exec", "process", "sessions_yield"],
            codeMode: false,
            toolSearch: false,
            exec: { host: "gateway", security: "full", ask: "off", notifyOnExit: true },
          },
        };
      },
      respond: async (body, _session, response) => {
        if (!body.includes('"tools"') || body.includes("conversationLabelSource")) {
          return "Background check";
        }
        requests.push(body);
        if (requests.length === 1) {
          writeToolCall(response, "exec", {
            command: nodeCommand(`const fs = require("node:fs");
              const timer = setInterval(() => {
                if (fs.existsSync("release")) { clearInterval(timer); console.log("check " + "finished"); }
              }, 50);`),
            yieldMs: 10,
            timeoutSeconds: 60,
          });
          return undefined;
        }
        if (requests.length === 2) {
          writeToolCall(response, "sessions_yield", {});
          return undefined;
        }
        return "The check is done.";
      },
    });
    await runQaGatewayFixture(
      async () => {
        await fixture.start();
        const created = await fixture.client.request<{ key: string }>("sessions.create", {
          agentId: "main",
        });
        sessionKey = created.key;
        const accepted = await fixture.client.request<{ runId: string }>("chat.send", {
          sessionKey,
          message: "Run the check in the background and wait for it.",
          deliver: false,
          idempotencyKey: randomUUID(),
        });
        const yielded = await waitForTestChatRun(
          fixture.client,
          accepted.runId,
          AbortSignal.timeout(60_000),
        );
        expect(states).toEqual([
          { aborted: 1, exits: 0 },
          { aborted: 1, exits: 1 },
        ]);
        expect(yielded.status).toBe("ok");
        await expect.poll(() => requests.length, { timeout: 30_000 }).toBe(3);
        expect(await rows()).toEqual({ aborted: 0, exits: 1 });
        expect(count(requests[1], "check finished")).toBe(0);
        expect(count(requests[2], "check finished")).toBe(1);
        expect(count(requests[2], "Exec completed (")).toBe(1);
        expect(fixture.errors).toEqual([]);
      },
      async () => {
        hoisted.beforeCleanup = undefined;
        if (workspace) {
          await fs.writeFile(path.join(workspace, "release"), "");
        }
      },
      () => fixture.close(),
    );
  },
);

import { AsyncLocalStorage } from "node:async_hooks";
import { expect, it, vi, type Mock } from "vitest";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.sqlite-entry.js";
import * as gatewayWorkAdmission from "../process/gateway-work-admission.js";
import * as asyncWork from "../shared/async-work-scope.js";
import {
  createToolSearchCatalogRef,
  registerHeadlessToolSearchCatalog,
} from "./tool-search-catalog.js";
import { resolveToolSearchConfig } from "./tool-search-config.js";
import { ToolSearchRuntime } from "./tool-search-runtime.js";
import type { AnyAgentTool } from "./tools/common.js";

type SessionsSendTimeoutFixtures = {
  getSessionTool: (
    name: "sessions_send",
    options: { agentSessionKey: string; agentChannel: string },
  ) => AnyAgentTool;
  callGatewayMock: Mock;
};
type GatewayRequest = {
  method?: string;
  params?: {
    sessionKey?: string;
    runId?: string;
    extraSystemPrompt?: string;
    message?: string;
    inputProvenance?: { sourceSessionKey?: string; sourceRole?: string };
  };
};
const requesterKey = "agent:main:main";
const sendInput = (sessionKey: string) => ({ sessionKey, message: "ping", timeoutSeconds: 1 });
const accepted = (runId: string, acceptedAt: number) => ({ runId, status: "accepted", acceptedAt });
const sendTool = ({ getSessionTool }: SessionsSendTimeoutFixtures) =>
  getSessionTool("sessions_send", { agentSessionKey: requesterKey, agentChannel: "discord" });

export function observeSessionSendContinuations(options: { trackAllWork?: boolean } = {}) {
  const completions = new Set<Promise<unknown>>();
  const continuationWork = new AsyncLocalStorage<boolean>();
  const originalTrack = asyncWork.trackAsyncWork;
  const workSpy = vi.spyOn(asyncWork, "trackAsyncWork").mockImplementation(function observeWork<T>(
    run: () => T | Promise<T>,
  ): Promise<T> {
    const completion = originalTrack(run);
    if (options.trackAllWork || continuationWork.getStore()) {
      completions.add(completion);
    }
    return completion;
  });
  const original = gatewayWorkAdmission.runWithGatewayDetachedWorkContinuation;
  const spy = vi
    .spyOn(gatewayWorkAdmission, "runWithGatewayDetachedWorkContinuation")
    .mockImplementation(function observe<T>(run: () => Promise<T>, origin?: string): Promise<T> {
      const completion = original(
        origin === "session:a2a-send" ? () => continuationWork.run(true, run) : run,
        origin,
      );
      if (options.trackAllWork || origin === "session:a2a-send") {
        completions.add(completion);
      }
      return completion;
    });
  let joining: Promise<void> | undefined;

  return {
    settle(): Promise<void> {
      return (joining ??= (async () => {
        const failures: unknown[] = [];
        while (completions.size > 0) {
          const batch = [...completions];
          const results = await Promise.allSettled(batch);
          batch.forEach((completion) => completions.delete(completion));
          for (const result of results) {
            if (result.status === "rejected") {
              failures.push(result.reason);
            }
          }
        }
        if (failures.length === 1 && failures[0] instanceof Error) {
          throw failures[0];
        }
        if (failures.length > 0) {
          throw new AggregateError(failures, "sessions_send continuation cleanup failed");
        }
      })().finally(() => {
        joining = undefined;
      }));
    },
    restore() {
      spy.mockRestore();
      workSpy.mockRestore();
      continuationWork.disable();
    },
  };
}

export function registerSessionsSendTimeoutTests(fixtures: SessionsSendTimeoutFixtures) {
  const { callGatewayMock } = fixtures;
  it("sessions_send preserves a provider-attributed terminal timeout without a diagnostic through Tool Search without starting A2A", async () => {
    const calls: GatewayRequest[] = [];
    const targetKey = "agent:director1:main";
    await upsertSessionEntryCore(
      { agentId: "director1", sessionKey: targetKey },
      { sessionId: "timeout-target", updatedAt: 1 },
    );
    callGatewayMock.mockImplementation(async (request: GatewayRequest) => {
      calls.push(request);
      if (request.method === "agent") {
        return accepted("run-terminal", 2000);
      }
      if (request.method === "agent.wait") {
        return {
          runId: "run-terminal",
          status: "ok",
          endedAt: 3000,
          timeoutPhase: "provider",
          providerStarted: true,
        };
      }
      return {};
    });

    const catalogRef = createToolSearchCatalogRef();
    registerHeadlessToolSearchCatalog({ catalogRef, tools: [sendTool(fixtures)] });
    const runtime = new ToolSearchRuntime(
      { catalogRef },
      resolveToolSearchConfig({ tools: { toolSearch: { enabled: true, mode: "tools" } } }),
      { validateInput: true },
    );

    const details = await runtime.callValue("sessions_send", sendInput(targetKey));
    expect(details).toEqual({
      runId: "run-terminal",
      status: "timeout",
      error: "agent run timed out",
      sentBeforeError: true,
      sessionKey: targetKey,
    });
    expect(gatewayWorkAdmission.getActiveGatewayRootWorkCount()).toBe(0);
    expect(calls.filter((call) => call.method === "agent")).toHaveLength(1);
    expect(calls.filter((call) => call.method === "agent.wait")).toHaveLength(1);
  });
}

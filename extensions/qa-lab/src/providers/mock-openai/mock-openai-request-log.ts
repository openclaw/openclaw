import type { ServerResponse } from "node:http";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { resolveQaDebugRequestCursor } from "../shared/debug-request-cursor.js";
import { writeJson } from "../shared/http-json.js";
import type { QaMockContinuationCheckpoint, QaMockContinuationHold } from "../shared/types.js";
import {
  MOCK_OPENAI_DEBUG_REQUEST_LIMIT,
  type MockOpenAiRequestSnapshot,
  type MockOpenAiRequestSnapshotInput,
  type MockToolPlan,
} from "./mock-openai-contracts.js";

function matchesCall(plan: MockToolPlan | undefined, id: string) {
  return Boolean(
    plan?.plannedToolCallId &&
    (plan.plannedToolCallId === id ||
      (plan.plannedToolItemId && `${plan.plannedToolCallId}|${plan.plannedToolItemId}` === id)),
  );
}

export function createMockOpenAiRequestLog() {
  const requests: MockOpenAiRequestSnapshot[] = [];
  const plansBySession = new Map<string | undefined, MockOpenAiRequestSnapshot[]>();
  let nextCursor = 1;
  let stopped = false;
  let hold:
    | {
        sessionId: string;
        captured: boolean;
        reached: ReturnType<typeof createDeferred<QaMockContinuationCheckpoint>>;
        resume: ReturnType<typeof createDeferred<void>>;
        finish(error?: Error): void;
      }
    | undefined;
  return {
    record(snapshot: MockOpenAiRequestSnapshotInput) {
      const recorded = { ...snapshot, cursor: nextCursor++ };
      requests.push(recorded);
      if (recorded.plannedToolCallId) {
        const plans = plansBySession.get(recorded.sessionId);
        if (plans) {
          plans.push(recorded);
        } else {
          plansBySession.set(recorded.sessionId, [recorded]);
        }
      }
      if (requests.length > MOCK_OPENAI_DEBUG_REQUEST_LIMIT) {
        const expired = requests.shift()!;
        if (expired.plannedToolCallId) {
          const plans = plansBySession.get(expired.sessionId)!;
          plans.shift();
          if (plans.length === 0) {
            plansBySession.delete(expired.sessionId);
          }
        }
      }
      return recorded;
    },
    findToolPlan(sessionId: string | undefined, callId: string, retained?: MockToolPlan) {
      // A result can arrive after the diagnostic log drops the originating call
      // or an earlier wait in the chain. The session keeps only the current pair.
      if (matchesCall(retained, callId) || matchesCall(retained?.wait, callId)) {
        return retained;
      }
      let pendingCallId = callId;
      let laterSpawn = false;
      const plans = plansBySession.get(sessionId) ?? [];
      for (let index = plans.length - 1; index >= 0; index--) {
        const request = plans[index];
        // Follow wait aliases to the original yield. A new batch starts with
        // a spawn, while multiple yields for the same workers remain valid.
        if (request?.outcome === "success" && request.plannedToolName === "sessions_spawn") {
          laterSpawn = true;
        }
        if (!request || !matchesCall(request, pendingCallId)) {
          continue;
        }
        if (request.plannedToolName !== "wait" || !request.toolOutputCallId) {
          return laterSpawn && request.plannedToolName === "sessions_yield"
            ? { ...request, supersededYield: true as const }
            : request;
        }
        pendingCallId = request.toolOutputCallId;
      }
      return undefined;
    },
    handleGet(url: URL, res: ServerResponse) {
      if (url.pathname === "/debug/last-request") {
        writeJson(res, 200, requests.at(-1) ?? { ok: false, error: "no request recorded" });
      } else if (url.pathname === "/debug/request-cursor") {
        writeJson(res, 200, { cursor: nextCursor - 1 });
      } else if (url.pathname === "/debug/requests") {
        const afterText = url.searchParams.get("after");
        if (afterText === null) {
          writeJson(res, 200, requests);
          return true;
        }
        const after = resolveQaDebugRequestCursor(
          afterText,
          requests[0]?.cursor ?? nextCursor,
          nextCursor - 1,
        );
        if (typeof after !== "number") {
          writeJson(res, after.status, after.body);
        } else {
          writeJson(
            res,
            200,
            requests.filter((request) => request.cursor > after),
          );
        }
      } else {
        return false;
      }
      return true;
    },
    holdNextContinuation(
      this: void,
      sessionId: string,
      signal: AbortSignal,
    ): QaMockContinuationHold {
      signal.throwIfAborted();
      if (stopped || hold || !sessionId.trim()) {
        throw new Error(
          "QA continuation hold requires a live provider, an idle hold and a sessionId",
        );
      }
      const current = {
        sessionId,
        captured: false,
        reached: createDeferred<QaMockContinuationCheckpoint>(),
        resume: createDeferred<void>(),
        finish(error?: Error) {
          if (hold !== current) {
            return;
          }
          hold = undefined;
          signal.removeEventListener("abort", onAbort);
          if (error) {
            current.reached.reject(error);
            current.resume.reject(error);
          } else {
            current.resume.resolve();
          }
        },
      };
      const onAbort = () => current.finish(new Error("QA continuation hold aborted"));
      void current.reached.promise.catch(() => {});
      void current.resume.promise.catch(() => {});
      hold = current;
      signal.addEventListener("abort", onAbort, { once: true });
      return {
        reached: current.reached.promise,
        release() {
          if (!current.captured) {
            throw new Error("QA continuation has not reached its checkpoint");
          }
          current.finish();
        },
        cancel: () => current.finish(new Error("QA continuation hold cancelled")),
      };
    },
    waitForContinuation(request: MockOpenAiRequestSnapshot) {
      if (
        !hold ||
        hold.captured ||
        request.sessionId !== hold.sessionId ||
        request.requestKind !== "tool-continuation" ||
        !request.toolOutputCallId
      ) {
        return undefined;
      }
      hold.captured = true;
      hold.reached.resolve(
        Object.freeze({
          cursor: request.cursor,
          sessionId: hold.sessionId,
          toolOutputCallId: request.toolOutputCallId,
        }),
      );
      return hold.resume.promise;
    },
    stop() {
      stopped = true;
      hold?.finish(new Error("QA continuation provider stopped"));
    },
  };
}

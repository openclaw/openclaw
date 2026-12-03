import type { ControlUiMockGateway } from "./control-ui-e2e-contract.ts";
import type { createControlUiSessionFixtures } from "./control-ui-session-fixtures.ts";

// Serialized into the page alongside the session fixture owner. Keep runtime
// dependencies explicit: imported types disappear before toString() injection.
export function createControlUiMockResponses(
  input: {
    methodResponses: Record<string, unknown>;
    defaultAgentId: string;
    agentModel?: string | null;
    startupPendingResponses?: number;
    sessions: Pick<ReturnType<typeof createControlUiSessionFixtures>, "list" | "listResponse">;
    groupRenames: () => readonly { from: string; to: string | null }[];
  },
  isRecord: (value: unknown) => value is Record<string, unknown>,
) {
  type BrowserMethodResponseCase = {
    match?: Record<string, unknown>;
    response?: unknown;
  };
  type BrowserMethodResponseCases = {
    cases?: BrowserMethodResponseCase[];
  };
  type BrowserMethodResponseSequence = {
    sequence?: unknown[];
  };
  const methodResponseSequenceIndexes = new Map<string, number>();
  const sessions = input.sessions;
  const sessionListReplies: { child: boolean; rows: number }[] = [];
  let sessionListRepliesTruncated = false;
  let unavailableSessionListReplies = 0;

  const startupPendingResponses = new Map(
    [
      "sessions.resolve",
      "sessions.describe",
      "sessions.catalog.list",
      "sessions.list",
      "models.list",
    ].map((method) => [method, input.startupPendingResponses ?? 0] as const),
  );

  function startupPending(method: string) {
    const pendingResponses = startupPendingResponses.get(method) ?? 0;
    if (pendingResponses > 0) {
      startupPendingResponses.set(method, pendingResponses - 1);
      const agentId = input.defaultAgentId;
      const reason = `Agent ${agentId} has not completed startup inspection and preparation. The 5 second foreground startup budget elapsed; inspection continues.`;
      const repairHint = "Stop the Gateway, run openclaw doctor --fix, and restart.";
      return {
        __mockError: {
          code: "UNAVAILABLE",
          retryable: true,
          retryAfterMs: 250,
          message: `${reason}\n${repairHint}`,
          details: {
            code: "agent-database-inspection-pending",
            agentId,
            paths: [`/mock/state/agents/${agentId}/openclaw-agent.sqlite`],
            reason,
            repairHint,
          },
        },
      };
    }
    return undefined;
  }

  function applyAgentModel(method: string, response: unknown): unknown {
    const value =
      method === "agents.list" && isRecord(response)
        ? { sessionPlacement: {}, ...response }
        : response;
    if (!input.agentModel || !isRecord(value)) {
      return value;
    }
    const applyAgentsList = (agentsList: unknown): unknown => {
      if (!isRecord(agentsList) || !Array.isArray(agentsList.agents)) {
        return agentsList;
      }
      return {
        ...agentsList,
        agents: agentsList.agents.map((agent) =>
          isRecord(agent) && !Object.hasOwn(agent, "model")
            ? { ...agent, model: { primary: input.agentModel } }
            : agent,
        ),
      };
    };
    if (method === "agents.list") {
      return applyAgentsList(value);
    }
    return value;
  }

  function applySessionPlacement(params: unknown, response: Record<string, unknown>) {
    return isRecord(params) && params.includeSessionPlacement === true
      ? { sessionPlacement: {}, ...response }
      : response;
  }

  function valuesEqual(actual: unknown, expected: unknown): boolean {
    if (Object.is(actual, expected)) {
      return true;
    }
    if (Array.isArray(expected)) {
      return (
        Array.isArray(actual) &&
        actual.length === expected.length &&
        expected.every((value, index) => valuesEqual(actual[index], value))
      );
    }
    return (
      isRecord(expected) &&
      isRecord(actual) &&
      Object.keys(actual).length === Object.keys(expected).length &&
      paramsMatch(actual, expected)
    );
  }

  function paramsMatch(params: unknown, match: Record<string, unknown> | undefined): boolean {
    if (!match) {
      return true;
    }
    const entries = Object.entries(match);
    if (entries.length === 0) {
      return true;
    }
    if (!isRecord(params)) {
      return false;
    }
    return entries.every(
      ([key, expected]) => Object.hasOwn(params, key) && valuesEqual(params[key], expected),
    );
  }

  function responseCases(value: unknown): BrowserMethodResponseCase[] | null {
    if (!isRecord(value)) {
      return null;
    }
    const maybeCases = (value as BrowserMethodResponseCases).cases;
    return Array.isArray(maybeCases) ? maybeCases : null;
  }

  function responseSequence(value: unknown): unknown[] | null {
    if (!isRecord(value)) {
      return null;
    }
    const maybeSequence = (value as BrowserMethodResponseSequence).sequence;
    return Array.isArray(maybeSequence) ? maybeSequence : null;
  }

  function configuredResponse(
    method: string,
    params: unknown,
    advanceSequence = true,
  ): { found: boolean; value?: unknown } {
    if (!Object.hasOwn(input.methodResponses, method)) {
      return { found: false };
    }
    const configured = input.methodResponses[method];
    const sequence = responseSequence(configured);
    if (sequence) {
      if (sequence.length === 0) {
        return { found: false };
      }
      const index = methodResponseSequenceIndexes.get(method) ?? 0;
      if (advanceSequence) {
        methodResponseSequenceIndexes.set(method, index + 1);
      }
      // Keep the final response stable so harmless UI retries remain deterministic.
      return { found: true, value: sequence[Math.min(index, sequence.length - 1)] };
    }
    const cases = responseCases(configured);
    if (!cases) {
      return { found: true, value: configured };
    }
    const matchingCase = cases.find((candidate) => paramsMatch(params, candidate.match));
    if (!matchingCase) {
      return { found: false };
    }
    return { found: true, value: matchingCase.response };
  }

  function sessionListResponse(
    payload?: Parameters<ControlUiMockGateway["setSessionsListResponse"]>[0],
  ) {
    const rows = payload?.sessions ?? sessions.list();
    const baseline = {
      count: rows.length,
      defaults: {
        contextTokens: null,
        model: "gpt-5.5",
        modelProvider: "openai",
      },
      path: "",
      sessions: rows,
      ts: Date.now(),
    };
    if (!payload) {
      return baseline;
    }
    const configured = configuredResponse("sessions.list", {}, false).value;
    const previous = isRecord(configured) && Array.isArray(configured.sessions) ? configured : {};
    return {
      ...baseline,
      ...previous,
      defaults: {
        ...baseline.defaults,
        ...(isRecord(previous.defaults) ? previous.defaults : {}),
      },
      count: rows.length,
      ...payload,
    };
  }

  /** Static transcript overrides also serve the startup read inside a subscription. */
  function historyTranscript(): Record<string, unknown> {
    const configured = input.methodResponses["chat.history"];
    if (!isRecord(configured) || responseCases(configured) || responseSequence(configured)) {
      return {};
    }
    const transcript: Record<string, unknown> = {};
    for (const field of [
      "messages",
      "activity",
      "sessionId",
      "sessionInfo",
      "inFlightRun",
      "thinkingLevel",
    ]) {
      if (Object.hasOwn(configured, field)) {
        transcript[field] = configured[field];
      }
    }
    return transcript;
  }

  function scopedSearchResponse(
    params: Record<string, unknown>,
    response: Record<string, unknown>,
  ) {
    const scope = isRecord(params.scope) ? params.scope : {};
    // Explicit search snapshots model matches outside a bounded roster. Otherwise
    // reuse the fixture's list-case selection without issuing a browser list RPC.
    const configuredList = Array.isArray(response.sessions)
      ? { sessions: response.sessions }
      : configuredResponse("sessions.list", scope, false).value;
    const selected = sessions.listResponse(configuredList ?? { sessions: sessions.list() }, scope, {
      renames: input.groupRenames(),
      archiveFiltering: true,
    });
    const configuredAgents = configuredResponse("agents.list", {}, false).value;
    const agentIds = new Set(
      isRecord(configuredAgents) && Array.isArray(configuredAgents.agents)
        ? configuredAgents.agents.flatMap((agent) =>
            isRecord(agent) && typeof agent.id === "string" ? [agent.id] : [],
          )
        : [input.defaultAgentId],
    );
    const rows = new Map<string, Record<string, unknown> & { key: string }>();
    if (isRecord(selected) && Array.isArray(selected.sessions)) {
      for (const row of selected.sessions) {
        if (!isRecord(row) || typeof row.key !== "string") {
          continue;
        }
        const key = row.key;
        const agentId = typeof row.agentId === "string" ? row.agentId : (key.split(":")[1] ?? "");
        const cron = /^(?:agent:[^:]+:)?cron:/u.test(key);
        const actor = isRecord(row.createdActor) ? row.createdActor : null;
        const system =
          !cron &&
          (actor?.type === "system" ||
            ((row.createdVia === "run" || row.createdVia === "internal") &&
              actor?.type !== "human" &&
              ![row.label, row.displayName, row.subject].some(
                (value) => typeof value === "string" && value.trim(),
              )));
        if (
          (key === "global" && scope.includeGlobal !== true) ||
          (key === "unknown" && scope.includeUnknown !== true) ||
          (scope.agentId && key !== "global" && agentId !== scope.agentId) ||
          (scope.configuredAgentsOnly === true &&
            key.startsWith("agent:") &&
            !agentIds.has(agentId)) ||
          (scope.excludeSubagents === true &&
            (key.includes(":subagent:") ||
              (row.spawnedBy && !(typeof row.category === "string" && row.category.trim())))) ||
          (cron && (scope.excludeCron === true || key.includes(":run:"))) ||
          (scope.excludeSystem === true && system) ||
          (scope.boardFace && row.boardFace !== scope.boardFace) ||
          (typeof scope.activeMinutes === "number" &&
            (typeof row.updatedAt === "number" ? row.updatedAt : 0) <
              Date.now() - scope.activeMinutes * 60_000)
        ) {
          continue;
        }
        rows.set(key, { ...row, key });
      }
    }
    // Fixture hits are already query-ranked; membership must precede LIMIT so
    // excluded high-ranking hits cannot crowd a visible session out of the page.
    const hits = Array.isArray(response.results)
      ? response.results.filter(
          (hit): hit is Record<string, unknown> & { sessionKey: string } =>
            isRecord(hit) && typeof hit.sessionKey === "string" && rows.has(hit.sessionKey),
        )
      : [];
    const limit = typeof params.limit === "number" ? params.limit : 10;
    const results = hits.slice(0, limit);
    // Semantic answers name sessions without message hits; apply the same membership.
    const semanticResults = Array.isArray(response.semanticResults)
      ? response.semanticResults
          .filter(
            (hit): hit is Record<string, unknown> & { sessionKey: string } =>
              isRecord(hit) && typeof hit.sessionKey === "string" && rows.has(hit.sessionKey),
          )
          .slice(0, limit)
      : undefined;
    const matchedKeys = new Set(
      [...results, ...(semanticResults ?? [])].map((hit) => hit.sessionKey),
    );
    return {
      ...response,
      results,
      ...(semanticResults ? { semanticResults } : {}),
      sessions: [...rows.values()].filter((row) => matchedKeys.has(row.key)),
      ...(hits.length > limit ? { truncated: true } : {}),
    };
  }

  return {
    get sessionListResponseFacts() {
      return {
        replies: sessionListReplies.map((reply) => ({ ...reply })),
        truncated: sessionListRepliesTruncated,
        unavailableReplies: unavailableSessionListReplies,
      };
    },
    deliver(
      request: { id: string; method: string; params: unknown },
      payload: unknown,
      client: {
        readyState: number;
        deliver: (frame: unknown) => void;
        sessionMessageSubscriptions: {
          recordRequest: (method: string, params: unknown, result?: unknown) => void;
        };
      },
      openState: number,
    ) {
      const mockError =
        isRecord(payload) && isRecord(payload["__mockError"]) ? payload["__mockError"] : null;
      if (!mockError) {
        client.sessionMessageSubscriptions.recordRequest(request.method, request.params, payload);
      }
      // A receiver may close synchronously during delivery; count that reply, never a closed one.
      const wasOpen = client.readyState === openState;
      client.deliver(
        mockError
          ? { id: request.id, ok: false, error: mockError, type: "res" }
          : { id: request.id, ok: true, payload, type: "res" },
      );
      if (wasOpen && !mockError && request.method === "sessions.list") {
        if (isRecord(payload) && Array.isArray(payload.sessions)) {
          sessionListReplies.push({
            child:
              isRecord(request.params) &&
              typeof request.params.spawnedBy === "string" &&
              request.params.spawnedBy.trim().length > 0,
            rows: payload.sessions.length,
          });
          if (sessionListReplies.length > 8) {
            sessionListReplies.shift();
            sessionListRepliesTruncated = true;
          }
        } else {
          unavailableSessionListReplies++;
        }
      }
      return mockError;
    },
    select: configuredResponse,
    startupPending,
    applyAgentModel,
    applySessionPlacement,
    sessionList: sessionListResponse,
    historyTranscript,
    cases: responseCases,
    sequence: responseSequence,
    matches: paramsMatch,
    matchesExact: valuesEqual,
    search: scopedSearchResponse,
    resetSequence: (method: string) => methodResponseSequenceIndexes.delete(method),
  };
}

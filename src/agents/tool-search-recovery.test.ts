import { describe, expect, it } from "vitest";
import { formatUnknownToolIdError } from "./tool-search-recovery.js";
import type { ToolSearchCatalogEntry } from "./tool-search-types.js";
import {
  bindAutomationsInRunCapability,
  type AutomationsInRunCapability,
} from "./tools/automations-in-run-capability.js";
import { readToolStringParam } from "./tools/common.js";

/**
 * The recovery-side selector rule the bound `automations` tool applies via
 * `isCurrentJobCall` (backed by `isRecoverySafeCallForCurrentJob`): every
 * selector that is present (`jobId`, `id`, `job_id`) must name the bound job,
 * and an omitted selector targets the current job. This is intentionally
 * stricter than the executor predicate (`isCronSelfRemoveCallTargetingCurrentJob`,
 * which keeps main's `jobId ?? id` precedence): recovery is a conservative
 * "should we offer a hint" decision, so a conflicting selector pair like
 * `{jobId: "current", job_id: "other"}` withholds the hint.
 */
function currentJobMatcher(jobId: string) {
  return (input: unknown): boolean => {
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
      return true;
    }
    const params = input as Record<string, unknown>;
    const selectors = [
      readToolStringParam(params, "jobId"),
      readToolStringParam(params, "id"),
      readToolStringParam(params, "job_id"),
    ].filter((v): v is string => v !== undefined);
    if (selectors.length === 0) {
      return true;
    }
    return selectors.every((s) => s === jobId);
  };
}

/**
 * Builds a catalog entry shaped like the bound `automations` cron tool, with
 * its in-run action availability declared by the tool itself (not inferred
 * from the schema's action enum). The capability mirrors what the real
 * `createCronTool` binds: a job id and a live reader returning the actions
 * the executor accepts right now.
 */
function boundAutomationEntry(
  capability: AutomationsInRunCapability,
  overrides: Partial<ToolSearchCatalogEntry> = {},
): ToolSearchCatalogEntry {
  const tool = {} as never;
  bindAutomationsInRunCapability(tool, capability);
  return {
    id: "openclaw:core:automations",
    source: "openclaw",
    sourceName: "core",
    name: "automations",
    description: "Inspect and manage scheduled automations.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["status", "list", "get", "plan", "record_result", "scratch_get", "next_check"],
        },
      },
    },
    tool,
    ...overrides,
  };
}

/** A capability whose executor accepts the core in-run actions right now. */
const activeRunCapability: AutomationsInRunCapability = {
  jobId: "job-current",
  readAvailableActions: () => new Set(["scratch_get", "scratch_set", "record_result"]),
  readVisibleActions: () => new Set(["scratch_get", "scratch_set", "record_result"]),
  isCurrentJobCall: currentJobMatcher("job-current"),
};

/** A capability whose executor also accepts `next_check` (pacing enabled). */
const pacedRunCapability: AutomationsInRunCapability = {
  jobId: "job-current",
  readAvailableActions: () =>
    new Set(["scratch_get", "scratch_set", "record_result", "next_check"]),
  readVisibleActions: () => new Set(["scratch_get", "scratch_set", "record_result", "next_check"]),
  isCurrentJobCall: currentJobMatcher("job-current"),
};

/** A capability whose run has closed: the executor would refuse everything. */
const closedRunCapability: AutomationsInRunCapability = {
  jobId: "job-current",
  readAvailableActions: () => new Set(),
  readVisibleActions: () => new Set(),
  isCurrentJobCall: currentJobMatcher("job-current"),
};

/** A capability whose result was already accepted: write retries drop
 * `record_result`, but inspection still sees it in the visible contract. */
const acceptedResultCapability: AutomationsInRunCapability = {
  jobId: "job-current",
  readAvailableActions: () => new Set(["scratch_get", "scratch_set"]),
  readVisibleActions: () => new Set(["scratch_get", "scratch_set", "record_result"]),
  isCurrentJobCall: currentJobMatcher("job-current"),
};

describe("formatUnknownToolIdError — in-run action recovery", () => {
  it("names the owning tool and the corrected call for an available in-run action", () => {
    const entry = boundAutomationEntry(activeRunCapability);
    const message = formatUnknownToolIdError("record_result", [entry]);
    expect(message).toContain("Unknown tool id: record_result");
    expect(message).toContain("automations");
    expect(message).toContain("args.action");
    expect(message).toContain("record_result");
    expect(message).toContain("dispatch_action");
  });

  it("tells the model to keep existing arguments and omit job selectors", () => {
    const entry = boundAutomationEntry(activeRunCapability);
    const message = formatUnknownToolIdError("record_result", [entry]);
    expect(message).toContain("move your existing arguments into args");
    expect(message).toContain("omit all job selectors");
  });

  it("offers next_check only when pacing is enabled on the bound run", () => {
    const paced = boundAutomationEntry(pacedRunCapability);
    const pacedMessage = formatUnknownToolIdError("next_check", [paced]);
    expect(pacedMessage).toContain("args.action");
    expect(pacedMessage).toContain("next_check");

    const unpaced = boundAutomationEntry(activeRunCapability);
    const unpacedMessage = formatUnknownToolIdError("next_check", [unpaced]);
    expect(unpacedMessage).toContain("Unknown tool id: next_check");
    expect(unpacedMessage).not.toContain("args.action");
    expect(unpacedMessage).toContain("Use tool_search to find a tool");
  });

  it("does not recommend status or list as in-run retries", () => {
    // status/list are management actions: the executor can refuse them under a
    // management-only grant even though the schema lists them and the
    // self-scope guard exempts them. They must never appear in in-run recovery.
    const entry = boundAutomationEntry(activeRunCapability);
    for (const action of ["status", "list"] as const) {
      const message = formatUnknownToolIdError(action, [entry]);
      expect(message).toContain(`Unknown tool id: ${action}`);
      expect(message).not.toContain(`"action": "${action}"`);
      expect(message).toContain("Use tool_search to find a tool");
    }
  });

  it("withholds in-run recovery when the run has closed (no available actions)", () => {
    const entry = boundAutomationEntry(closedRunCapability);
    const message = formatUnknownToolIdError("record_result", [entry]);
    expect(message).toContain("Unknown tool id: record_result");
    expect(message).not.toContain("args.action");
    expect(message).toContain("Use tool_search to find a tool");
  });

  it("withholds in-run recovery when the failed call explicitly named a different job via jobId", () => {
    const entry = boundAutomationEntry(activeRunCapability);
    const message = formatUnknownToolIdError("record_result", [entry], {
      failedCallInput: { jobId: "job-other" },
    });
    expect(message).toContain("Unknown tool id: record_result");
    expect(message).not.toContain("args.action");
    expect(message).toContain("Use tool_search to find a tool");
  });

  it("withholds in-run recovery when the failed call explicitly named a different job via args.id", () => {
    // The Automations scope check reads `args.id` as a job selector alias.
    // Recovery must treat an explicit `id` pointing elsewhere the same as a
    // cross-job `jobId`: no in-run hint, only generic discovery.
    const entry = boundAutomationEntry(activeRunCapability);
    const message = formatUnknownToolIdError("record_result", [entry], {
      failedCallInput: { id: "job-other" },
    });
    expect(message).not.toContain('"action":"record_result"');
    expect(message).not.toContain("args.action");
  });

  it("withholds in-run recovery when the failed call named a different job via the job_id snake_case alias", () => {
    // readToolStringParam matches snake_case aliases, so `job_id` is read
    // the same as `jobId`. Recovery must treat it as a cross-job selector.
    const entry = boundAutomationEntry(activeRunCapability);
    const message = formatUnknownToolIdError("record_result", [entry], {
      failedCallInput: { job_id: "job-other" },
    });
    expect(message).not.toContain("args.action");
    expect(message).toContain("Use tool_search to find a tool");
  });

  it("still gives in-run recovery when the selector matches the bound job", () => {
    const entry = boundAutomationEntry(activeRunCapability);
    const message = formatUnknownToolIdError("record_result", [entry], {
      failedCallInput: { jobId: "job-current" },
    });
    expect(message).toContain("args.action");
    expect(message).toContain("record_result");
  });

  it("does not treat external (MCP/client) entries as action owners", () => {
    // MCP and client tools do not declare AutomationsInRunCapability, so they
    // can never be named as an in-run action owner even if their schema
    // happens to list the same action names.
    const tool = {} as never;
    const entry = boundAutomationEntry(activeRunCapability, {
      id: "mcp:my-server:automations",
      source: "mcp",
      sourceName: "my-server",
      tool,
    });
    const message = formatUnknownToolIdError("record_result", [entry]);
    expect(message).toContain("Unknown tool id: record_result");
    expect(message).not.toContain("args.action");
    expect(message).toContain("Use tool_search to find a tool");
  });

  it("falls back to generic discovery when more than one tool owns the action", () => {
    const a = boundAutomationEntry(activeRunCapability, {
      id: "openclaw:core:automations",
      name: "automations",
    });
    const b = boundAutomationEntry(activeRunCapability, {
      id: "openclaw:core:nodes",
      name: "nodes",
    });
    const message = formatUnknownToolIdError("record_result", [a, b]);
    expect(message).toContain("Unknown tool id: record_result");
    expect(message).not.toContain("args.action");
    expect(message).toContain("Use tool_search to find a tool");
  });

  it("does not claim an action when the needle only matches a tool name", () => {
    const entry = boundAutomationEntry(activeRunCapability);
    const message = formatUnknownToolIdError("automations", [entry]);
    expect(message).not.toContain('"action": "automations"');
  });

  it("uses tool_describe guidance for schema inspection without execution advice", () => {
    const entry = boundAutomationEntry(activeRunCapability);
    const message = formatUnknownToolIdError("record_result", [entry], {
      lookupPurpose: "inspection",
    });
    expect(message).toContain("Unknown tool id: record_result");
    expect(message).toContain("tool_describe");
    expect(message).not.toContain("dispatch_action");
    expect(message).not.toContain("args.action");
  });

  it("points tool_describe at the owning schema after a result was accepted", () => {
    // After record_result is accepted, readAvailableActions drops it (write
    // retry refused), but readVisibleActions still includes it (the action is
    // still part of the tool's contract). Inspection must point to the schema,
    // not fall back to generic dispatch advice.
    const entry = boundAutomationEntry(acceptedResultCapability);
    const message = formatUnknownToolIdError("record_result", [entry], {
      lookupPurpose: "inspection",
    });
    expect(message).toContain("Unknown tool id: record_result");
    expect(message).toContain("tool_describe");
    expect(message).not.toContain("dispatch_action");
    // A write retry must NOT be suggested after acceptance.
    const retryMessage = formatUnknownToolIdError("record_result", [entry]);
    expect(retryMessage).not.toContain("args.action");
    expect(retryMessage).toContain("Use tool_search to find a tool");
  });

  it("offers catalog.search guidance when the recovery surface is catalog", () => {
    const entry = boundAutomationEntry(activeRunCapability);
    const message = formatUnknownToolIdError("record_result", [entry], {
      recoverySurface: "catalog",
    });
    expect(message).toContain("catalog.search");
    expect(message).toContain("args.action");
  });

  it("falls back to generic discovery when entries is empty", () => {
    const message = formatUnknownToolIdError("record_result", []);
    expect(message).toContain("Unknown tool id: record_result");
    expect(message).toContain("Use tool_search to find a tool");
  });

  it("falls back to generic discovery when no entry declares the action", () => {
    // An entry with a schema enum but no bound capability is not an owner.
    const entry: ToolSearchCatalogEntry = {
      id: "openclaw:core:automations",
      source: "openclaw",
      sourceName: "core",
      name: "automations",
      description: "Inspect and manage scheduled automations.",
      parameters: {
        type: "object",
        properties: { action: { type: "string", enum: ["record_result"] } },
      },
      tool: {} as never,
    };
    const message = formatUnknownToolIdError("record_result", [entry]);
    expect(message).toContain("Unknown tool id: record_result");
    expect(message).not.toContain("args.action");
    expect(message).toContain("Use tool_search to find a tool");
  });
});

/** A capability bound to `jobId` whose executor accepts `record_result`. */
function makeCap(jobId: string): AutomationsInRunCapability {
  return {
    jobId,
    readAvailableActions: () => new Set(["record_result"]),
    readVisibleActions: () => new Set(["record_result"]),
    isCurrentJobCall: currentJobMatcher(jobId),
  };
}

describe("capability isCurrentJobCall — selector and self-scope rule", () => {
  it("targets the current job when jobId matches the bound job", () => {
    expect(makeCap("job-a").isCurrentJobCall({ jobId: "job-a", action: "record_result" })).toBe(
      true,
    );
  });

  it("targets the current job when args.id matches the bound job", () => {
    expect(makeCap("job-a").isCurrentJobCall({ id: "job-a", action: "record_result" })).toBe(true);
  });

  it("targets the current job when job_id (snake_case) matches the bound job", () => {
    expect(makeCap("job-a").isCurrentJobCall({ job_id: "job-a" })).toBe(true);
  });

  it("does not target the current job when job_id names a different job", () => {
    const cap = makeCap("job-a");
    expect(cap.isCurrentJobCall({ job_id: "job-other" })).toBe(false);
  });

  it("does not target the current job when jobId names a different job", () => {
    const cap = makeCap("job-a");
    expect(cap.isCurrentJobCall({ jobId: "job-other" })).toBe(false);
  });

  it("does not target the current job when args.id names a different job", () => {
    const cap = makeCap("job-a");
    expect(cap.isCurrentJobCall({ id: "job-other" })).toBe(false);
  });

  it("does not target the current job when jobId matches but job_id names a different job", () => {
    // A conflicting selector pair: jobId points at the current job but job_id
    // points elsewhere. The conservative `every` rule treats this as not the
    // current job so the retry hint is withheld — following it would forward
    // the mismatched job_id to another job.
    const cap = makeCap("job-a");
    expect(cap.isCurrentJobCall({ jobId: "job-a", job_id: "job-other" })).toBe(false);
  });

  it("does not target the current job when job_id matches but jobId names a different job", () => {
    const cap = makeCap("job-a");
    expect(cap.isCurrentJobCall({ job_id: "job-a", jobId: "job-other" })).toBe(false);
  });

  it("targets the current job when neither selector is present (omitted = current)", () => {
    const cap = makeCap("job-a");
    expect(cap.isCurrentJobCall({ action: "record_result", outcome: "done" })).toBe(true);
  });

  it("targets the current job for non-object input (treated as no selector)", () => {
    const cap = makeCap("job-a");
    expect(cap.isCurrentJobCall(null)).toBe(true);
    expect(cap.isCurrentJobCall("record_result")).toBe(true);
    expect(cap.isCurrentJobCall(undefined)).toBe(true);
    expect(cap.isCurrentJobCall([])).toBe(true);
  });

  it("targets the current job when the selector value is not a string", () => {
    const cap = makeCap("job-a");
    expect(cap.isCurrentJobCall({ jobId: 42 })).toBe(true);
    expect(cap.isCurrentJobCall({ id: { nested: true } })).toBe(true);
  });
});

import type { SchemaContract } from "../../gateway-protocol/src/schema-contract.js";
import type { SessionPerson } from "../../gateway-protocol/src/schema/session-participant.js";
import type { SessionsListParams } from "../../gateway-protocol/src/schema/sessions-list.js";
import type { WorkboardBoardMetadata, WorkboardChange } from "./index.js";

const OBSERVER_HEALTH = [
  "on-track",
  "grinding",
  "stuck",
  "waiting-on-user",
  "wrapping-up",
  "done",
  "failed",
] as const;
const RUN_STATES = ["active", "idle", "failed"] as const;
const PULL_REQUEST_STATES = ["none", "open", "draft", "merged", "closed"] as const;
const COLUMN_COLORS = new Set([
  "red",
  "blue",
  "green",
  "yellow",
  "purple",
  "orange",
  "pink",
  "cyan",
]);

export type WorkboardSessionsObserverHealth = (typeof OBSERVER_HEALTH)[number];
export type WorkboardSessionsColumnMatch = SchemaContract<ReturnType<typeof normalizeMatch>>;
export type WorkboardSessionsColumn = SchemaContract<ReturnType<typeof normalizeColumn>>;
export type WorkboardSessionsBoardSpec = {
  columns: WorkboardSessionsColumn[];
  scope?: SchemaContract<ReturnType<typeof normalizeScope>>;
  agentSessionKey?: string;
};
export type WorkboardSessionsBoard = WorkboardBoardMetadata & {
  kind: "sessions";
  sessions: WorkboardSessionsBoardSpec;
};
export type WorkboardSessionFacts = {
  key: string;
  sessionId: string;
  lifecycleRevision?: string;
  agentId: string;
  label?: string;
  derivedTitle?: string;
  lastMessagePreview?: string;
  run: "active" | "idle" | "failed";
  observerDigest?: {
    health: WorkboardSessionsObserverHealth;
    headline: string;
    assessment?: string;
    revision: number;
  };
  pullRequests: Array<{
    number: number;
    state: "open" | "draft" | "merged" | "closed";
    url?: string;
    title?: string;
  }>;
  pullRequestsUnavailable?: boolean;
  pullRequestsRateLimited?: true;
  archived: boolean;
  lastActivityAt: number;
};
export type WorkboardSessionPlacement = {
  sessionKey: string;
  columnId: string;
  source: "state" | "operator";
  reason: string;
  factsHash: string;
  updatedAt: number;
};
export type WorkboardSessionsBoardView = Pick<
  SessionsListParams,
  "agentId" | "involvingMe" | "involvingProfileId" | "includePeople"
>;
export type WorkboardSessionsBoardRevision = WorkboardChange & { boardId: string; scope: string };
export type WorkboardSessionsBoardRead = {
  revision?: WorkboardSessionsBoardRevision;
  board: WorkboardSessionsBoard;
  columns: WorkboardSessionsColumn[];
  sessions: Array<
    WorkboardSessionFacts & Pick<WorkboardSessionPlacement, "columnId" | "source" | "reason">
  >;
  nextCursor?: string;
  total?: number;
  people?: SessionPerson[];
  warning?: string;
};
export type WorkboardSessionsBoardMoveResult = WorkboardSessionsBoardRead & {
  placement?: Pick<
    WorkboardSessionsBoardRead["sessions"][number],
    "key" | "sessionId" | "columnId" | "source" | "reason"
  >;
};

export function createDefaultWorkboardSessionsBoardSpec(
  scope?: unknown,
): WorkboardSessionsBoardSpec {
  return {
    ...(scope === undefined ? {} : { scope: normalizeScope(scope) }),
    columns: [
      {
        id: "needs-input",
        label: "Needs input",
        color: "yellow",
        description: "Observer health is waiting-on-user.",
        match: { health: ["waiting-on-user"] },
      },
      {
        id: "stuck",
        label: "Stuck",
        color: "red",
        description: "Observer health is stuck or failed, or the run failed.",
        match: [{ health: ["stuck", "failed"] }, { run: ["failed"] }],
      },
      {
        id: "working",
        label: "Working",
        color: "blue",
        description: "The run is active.",
        match: { run: ["active"] },
      },
      {
        id: "in-review",
        label: "In review",
        color: "orange",
        description: "A pull request is open or draft.",
        match: { pullRequest: ["open", "draft"] },
      },
      {
        id: "merged",
        label: "Merged",
        color: "purple",
        description: "A pull request is merged.",
        match: { pullRequest: ["merged"] },
      },
      {
        id: "done",
        label: "Done",
        color: "green",
        description: "Observer health is done, or no earlier column rule matches.",
        match: { health: ["done"] },
        fallback: true,
      },
    ],
  };
}

function record(value: unknown, name: string, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${name} must be an object.`);
  }
  const result: Record<string, unknown> = Object.fromEntries(Object.entries(value));
  const unexpected = Object.keys(result).find((key) => !keys.includes(key));
  if (unexpected) {
    throw new Error(`Unknown ${name} field: ${unexpected}.`);
  }
  return result;
}

function text(value: unknown, name: string, min: number, max = Number.MAX_SAFE_INTEGER): string {
  const trimmed = typeof value === "string" ? value.trim() : undefined;
  if (trimmed === undefined || trimmed.length < min || trimmed.length > max) {
    throw new Error(`${name} must be a string with ${min}..${max} characters.`);
  }
  return trimmed;
}

function boolean(value: unknown, name: string): boolean {
  if (typeof value !== "boolean") {
    throw new Error(`${name} must be a boolean.`);
  }
  return value;
}

function choices<T extends string>(value: unknown, name: string, allowed: readonly T[]): T[] {
  if (!Array.isArray(value)) {
    throw new Error(`${name} must be an array.`);
  }
  return [
    ...new Set(
      value.map((entry: unknown) => {
        const selected = allowed.find((candidate) => candidate === entry);
        if (selected === undefined) {
          throw new Error(`${name} contains an unsupported value.`);
        }
        return selected;
      }),
    ),
  ];
}

function normalizeMatch(value: unknown) {
  const input = record(value, "column match", ["health", "run", "pullRequest", "archived"]);
  return {
    ...(input.health !== undefined
      ? { health: choices(input.health, "match.health", OBSERVER_HEALTH) }
      : {}),
    ...(input.run !== undefined ? { run: choices(input.run, "match.run", RUN_STATES) } : {}),
    ...(input.pullRequest !== undefined
      ? { pullRequest: choices(input.pullRequest, "match.pullRequest", PULL_REQUEST_STATES) }
      : {}),
    ...(input.archived !== undefined
      ? { archived: boolean(input.archived, "match.archived") }
      : {}),
  };
}

function normalizeColumn(value: unknown) {
  const input = record(value, "column", [
    "id",
    "label",
    "color",
    "description",
    "match",
    "fallback",
  ]);
  const id = text(input.id, "column id", 1, 48);
  if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(id)) {
    throw new Error("column id must be a lowercase slug with 1..48 characters.");
  }
  const color = input.color === undefined ? undefined : text(input.color, "column color", 1, 40);
  if (color !== undefined && !COLUMN_COLORS.has(color)) {
    throw new Error("column color must be an existing board color token.");
  }
  const rules =
    input.match === undefined
      ? undefined
      : (Array.isArray(input.match) ? input.match : [input.match]).map(normalizeMatch);
  if (rules?.length === 0) {
    throw new Error("column match must contain at least one rule.");
  }
  return {
    id,
    label: text(input.label, "column label", 1, 60),
    ...(color !== undefined ? { color } : {}),
    description: text(input.description, "column description", 1, 400),
    ...(rules !== undefined ? { match: rules.length === 1 ? rules[0] : rules } : {}),
    ...(input.fallback !== undefined
      ? { fallback: boolean(input.fallback, "column fallback") }
      : {}),
  };
}

/** Hidden keys outlive their sessions, so the list is capped rather than left to grow. */
const MAX_HIDDEN_SESSIONS = 500;

const SCOPE_KEYS = [
  "agentIds",
  "includeSessionKeys",
  "group",
  "projectId",
  "titleContains",
  "includeArchived",
  "includeAutomation",
  "includeHome",
  "includeSubagents",
  "maxAgeHours",
];

function normalizeScope(value: unknown) {
  const input = record(value, "scope", [...SCOPE_KEYS, "hiddenSessionKeys"]);
  let agentIds: string[] | undefined;
  if (input.agentIds !== undefined) {
    if (!Array.isArray(input.agentIds)) {
      throw new Error("scope.agentIds must be an array.");
    }
    agentIds = [...new Set(input.agentIds.map((id: unknown) => text(id, "agent id", 1)))];
  }
  let hiddenSessionKeys: string[] | undefined;
  if (input.hiddenSessionKeys !== undefined) {
    if (!Array.isArray(input.hiddenSessionKeys)) {
      throw new Error("scope.hiddenSessionKeys must be an array.");
    }
    hiddenSessionKeys = [
      ...new Set(input.hiddenSessionKeys.map((key: unknown) => text(key, "hidden session key", 1))),
    ];
    if (hiddenSessionKeys.length > MAX_HIDDEN_SESSIONS) {
      throw new Error(
        `scope.hiddenSessionKeys must contain at most ${MAX_HIDDEN_SESSIONS} sessions.`,
      );
    }
  }
  const maxAgeHours = input.maxAgeHours;
  let includeSessionKeys: string[] | undefined;
  if (input.includeSessionKeys !== undefined) {
    if (!Array.isArray(input.includeSessionKeys)) {
      throw new Error("scope.includeSessionKeys must be an array.");
    }
    includeSessionKeys = [
      ...new Set(input.includeSessionKeys.map((key: unknown) => text(key, "session key", 1, 512))),
    ];
  }
  if (
    maxAgeHours !== undefined &&
    (typeof maxAgeHours !== "number" || !Number.isFinite(maxAgeHours) || maxAgeHours <= 0)
  ) {
    throw new Error("scope.maxAgeHours must be a positive finite number.");
  }
  return {
    ...(agentIds !== undefined ? { agentIds } : {}),
    ...(hiddenSessionKeys?.length ? { hiddenSessionKeys } : {}),
    ...(includeSessionKeys !== undefined ? { includeSessionKeys } : {}),
    ...(input.group !== undefined ? { group: text(input.group, "scope.group", 0) } : {}),
    ...(input.projectId !== undefined
      ? { projectId: text(input.projectId, "scope.projectId", 1) }
      : {}),
    ...(input.titleContains !== undefined
      ? { titleContains: text(input.titleContains, "scope.titleContains", 1) }
      : {}),
    ...(input.includeArchived !== undefined
      ? { includeArchived: boolean(input.includeArchived, "scope.includeArchived") }
      : {}),
    ...(input.includeAutomation !== undefined
      ? { includeAutomation: boolean(input.includeAutomation, "scope.includeAutomation") }
      : {}),
    ...(input.includeHome !== undefined
      ? { includeHome: boolean(input.includeHome, "scope.includeHome") }
      : {}),
    ...(input.includeSubagents !== undefined
      ? { includeSubagents: boolean(input.includeSubagents, "scope.includeSubagents") }
      : {}),
    ...(maxAgeHours !== undefined ? { maxAgeHours } : {}),
  };
}

const SPEC_KEYS = ["columns", "scope", "agentSessionKey"];

/** Shared validation for durable specifications, agent tools, and the board editor. */
export function normalizeWorkboardSessionsBoardSpec(value: unknown): WorkboardSessionsBoardSpec {
  const input = record(value, "sessions board specification", [...SPEC_KEYS, "instructions"]);
  if (!Array.isArray(input.columns) || input.columns.length < 2 || input.columns.length > 12) {
    throw new Error("sessions board columns must contain 2..12 columns.");
  }
  const columns = input.columns.map(normalizeColumn);
  if (new Set(columns.map((column) => column.id)).size !== columns.length) {
    throw new Error("sessions board column ids must be unique.");
  }
  if (columns.filter((column) => column.fallback).length !== 1) {
    throw new Error("sessions board must have exactly one fallback column.");
  }
  return {
    columns,
    ...(input.scope !== undefined ? { scope: normalizeScope(input.scope) } : {}),
    ...(input.agentSessionKey !== undefined
      ? { agentSessionKey: text(input.agentSessionKey, "agentSessionKey", 1) }
      : {}),
  };
}

/** Full scope replacement remains available; board controls change only their own fields. */
export function patchWorkboardSessionsBoardSpec(
  current: WorkboardSessionsBoardSpec,
  value: unknown,
): WorkboardSessionsBoardSpec {
  const { scopeChanges, ...patch } = record(value, "sessions board patch", [
    ...SPEC_KEYS,
    "scopeChanges",
  ]);
  if (scopeChanges === undefined) {
    return normalizeWorkboardSessionsBoardSpec({ ...current, ...patch });
  }
  if (patch.scope !== undefined) {
    throw new Error("A Sessions board patch cannot replace and edit scope together.");
  }
  const { hideSessionKey, ...options } = record(scopeChanges, "scopeChanges", [
    ...SCOPE_KEYS,
    "hideSessionKey",
  ]);
  const scope = { ...current.scope, ...options };
  if (hideSessionKey !== undefined) {
    scope.hiddenSessionKeys = [
      ...(current.scope?.hiddenSessionKeys ?? []),
      text(hideSessionKey, "hidden session key", 1),
    ];
  }
  // Merge in the existing write transaction, not against the snapshot from when the editor opened.
  return normalizeWorkboardSessionsBoardSpec({
    ...current,
    ...patch,
    scope: Object.fromEntries(Object.entries(scope).filter(([, entry]) => entry !== null)),
  });
}

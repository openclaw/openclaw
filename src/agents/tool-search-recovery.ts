import { asOptionalObjectRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeStringEntries,
  uniqueStrings,
} from "@openclaw/normalization-core/string-normalization";
import { redactRegisteredSecretValues } from "../logging/secret-redaction-registry.js";
import type { JsonSchemaValidationError } from "../plugins/schema-validator.js";
import { levenshteinDistance } from "../shared/levenshtein-distance.js";
import { truncateUtf8Prefix } from "../utils/utf8-truncate.js";
import {
  isAgentToolExecutionAvailable,
  resolveAgentToolExecutionSchema,
} from "./agent-tool-availability.js";
import { markToolContractFailure } from "./tool-contract-error.js";
import { ToolInputError } from "./tool-input-error.js";
import { compactToolInputHint } from "./tool-schema-hints.js";
import type { UnknownToolErrorOptions } from "./tool-search-protocol.js";
import type { ToolSearchCatalogEntry, ToolSearchToolContext } from "./tool-search-types.js";
import { readAutomationsInRunCapability } from "./tools/automations-in-run-capability.js";

function tokenizeLookupValue(input: string): Set<string> {
  return new Set(normalizeStringEntries(input.toLowerCase().split(/[^a-z0-9]+/u)));
}

/**
 * Finds the single catalog entry whose bound tool declares `needle` as an
 * in-run action it can execute right now, so the unknown-id recovery can
 * explain that `needle` is an action of that tool rather than a callable
 * tool id.
 *
 * Availability comes only from the bound tool's own run context (the same
 * invocation guard and pacing fact its executor checks), never from the
 * schema's `action` enum shape or a separate run scan: schema visibility is
 * stable across turns while execution is grant-dependent, so an action listed
 * in a schema (e.g. `status` under a management-only grant) may still be
 * refused. Tools that do not declare the capability — including every MCP and
 * client entry — are not action owners, and neither are entries whose
 * execution is gated for this turn.
 *
 * A failed call that explicitly named a different job (`jobId` or its `id`
 * alias) is not recoverable as an in-run call: the bound tool's scope check
 * refuses other jobs, so the hint would only lead to a second refusal. The
 * bound tool answers this through its own selector and self-scope rule
 * (`isCurrentJobCall`), reusing the same logic `assertCronSelfRemoveScope`
 * applies — Tool Search passes the raw input and does not define Automations
 * targeting rules. Ownership is ambiguous when more than one distinct tool
 * declares the same action; in that case no single owner is named.
 */
function findInRunActionOwner(
  needle: string,
  entries: readonly ToolSearchCatalogEntry[],
  failedCallInput: unknown,
  lookupPurpose?: "execution" | "inspection",
): ToolSearchCatalogEntry | undefined {
  const owners = entries.filter((entry) => {
    const capability = readAutomationsInRunCapability(entry.tool);
    if (!capability || !isAgentToolExecutionAvailable(entry.tool)) {
      return false;
    }
    if (!capability.isCurrentJobCall(failedCallInput)) {
      return false;
    }
    // Inspection (tool_describe) only needs the action to be visible in the
    // bound tool's contract; write retries need it to be live for this run.
    // A `record_result` that was already accepted is no longer executable but
    // is still an action of this tool — inspection should point to the schema.
    const actions =
      lookupPurpose === "inspection"
        ? capability.readVisibleActions()
        : capability.readAvailableActions();
    return actions.has(needle);
  });
  const distinctIds = new Set(owners.map((entry) => entry.id));
  return distinctIds.size === 1 ? owners[0] : undefined;
}

function scoreUnknownToolSuggestion(
  normalizedNeedle: string,
  needleTokens: ReadonlySet<string>,
  entry: ToolSearchCatalogEntry,
): number {
  const name = entry.name.toLowerCase();
  const id = entry.id.toLowerCase();
  const label = (entry.label ?? "").toLowerCase();
  const description = entry.description.toLowerCase();
  const entryTokens = tokenizeLookupValue(
    `${entry.name} ${entry.id} ${entry.label ?? ""} ${entry.description}`,
  );
  let score = 0;
  if ((name && normalizedNeedle.includes(name)) || id.includes(normalizedNeedle)) {
    score += 40;
  }
  if (name && needleTokens.has(name)) {
    score += 40;
  }
  for (const token of needleTokens) {
    if (entryTokens.has(token)) {
      score += 12;
    }
  }
  if (label.includes(normalizedNeedle) || description.includes(normalizedNeedle)) {
    score += 8;
  }
  return score;
}

export type ToolLookupErrorOptions = UnknownToolErrorOptions &
  Pick<ToolSearchToolContext, "codeModeSkills">;

export function formatUnknownToolIdError(
  needle: string,
  entries: readonly ToolSearchCatalogEntry[],
  options: ToolLookupErrorOptions = {},
): string {
  const skill = options.codeModeSkills?.find((candidate) => candidate.name === needle);
  const canReadSkills = entries.some(
    (entry) =>
      entry.source === "openclaw" &&
      entry.sourceName === "core" &&
      (entry.name === "read" || entry.name === "skills_read"),
  );
  if (skill && canReadSkills) {
    const quotedLocation = JSON.stringify(skill.location);
    const location = quotedLocation.length <= 1_024 ? quotedLocation : "its listed location";
    return `This id names a skill, not a callable tool. Load its complete instructions from ${location} using the skill-loading guidance in your system prompt.`;
  }
  // A scheduled automation run exposes in-run commands (`record_result`,
  // `scratch_get`, ...) as actions on the bound `automations` tool. When a
  // model mistakes one for a standalone tool id, name the owning tool and the
  // corrected call shape so it can recover instead of failing the run with a
  // bare "Unknown tool id". The call stays invalid — we never auto-route an
  // unknown id into a state-changing action. Only the bound tool's own run
  // context decides which actions are offered, and the retry deliberately
  // names no job selector: omitting one targets the running job, while a call
  // that explicitly named a different job falls through to generic discovery.
  const actionOwner = findInRunActionOwner(
    needle,
    entries,
    options.failedCallInput,
    options.lookupPurpose,
  );
  if (actionOwner) {
    const ownerName = actionOwner.name;
    if (options.lookupPurpose === "inspection") {
      // Schema inspection (tool_describe) — do not encourage execution.
      // Point the model to the owning tool's schema instead.
      const recoveryText =
        options.recoverySurface === "catalog"
          ? `It is an action of the "${ownerName}" tool; use catalog.search on ${ownerName} for its input schema.`
          : `It is an action of the "${ownerName}" tool; use tool_describe with id ${JSON.stringify(actionOwner.id)} for its input schema, or use tool_search to find a tool.`;
      return `Unknown tool id: ${needle}. ${recoveryText}`;
    }
    const selectorNote =
      "Move every argument you already had into args (a flattened call like id plus outcome/summary must become args.outcome and args.summary), add args.action, and omit all job selectors (jobId, id, job_id): without any the call targets the job running now.";
    const recoveryText =
      options.recoverySurface === "catalog"
        ? `It is an action of the "${ownerName}" tool; call ${ownerName} with args.action ${JSON.stringify(needle)} and your existing arguments moved inside args, and use catalog.search on ${ownerName} for its full input schema. ${selectorNote}`
        : `It is an action of the "${ownerName}" tool; retry dispatch_action with id ${JSON.stringify(actionOwner.id)}, move your existing arguments into args and add args.action ${JSON.stringify(needle)}, or use tool_search to find a tool. ${selectorNote}`;
    return `Unknown tool id: ${needle}. ${recoveryText}`;
  }
  const nameCounts = new Map<string, number>();
  for (const entry of entries) {
    nameCounts.set(entry.name, (nameCounts.get(entry.name) ?? 0) + 1);
  }
  const normalizedNeedle = needle.toLowerCase();
  const needleTokens = tokenizeLookupValue(needle);
  const suggestions = uniqueStrings(
    entries
      .map((entry) => ({
        value:
          options.exactIdOnly || entry.requiresExactId || (nameCounts.get(entry.name) ?? 0) > 1
            ? entry.id
            : entry.name,
        score: scoreUnknownToolSuggestion(normalizedNeedle, needleTokens, entry),
      }))
      .filter((candidate) => candidate.score > 0)
      .toSorted((a, b) => b.score - a.score || a.value.localeCompare(b.value))
      .map((candidate) => candidate.value),
  ).slice(0, 3);
  const recoveryText =
    options.recoverySurface === "catalog"
      ? "Use catalog.search to find a callable tool handle, then call the handle or use its describe method."
      : "Use tool_search to find a tool, then dispatch_action with the exact id or name.";
  if (suggestions.length === 0) {
    return `Unknown tool id: ${needle}. ${recoveryText}`;
  }
  return `Unknown tool id: ${needle}. Did you mean: ${suggestions.join(", ")}? ${recoveryText}`;
}

const MAX_INPUT_ERROR_DETAILS = 5;
const MAX_INPUT_ERROR_SCHEMA_CHARS = 8_192;
const SENSITIVE_INPUT_PATH =
  /(?:auth|card|code|cookie|credential|cvc|cvv|key|pass|pin|secret|session|signature|token)/iu;
const SCALAR_STRING = /^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)$/u;

function receivedInputHint(value: unknown, path: readonly string[]): string {
  let received = value;
  for (const segment of path) {
    const record = asOptionalObjectRecord(received);
    received = record && Object.hasOwn(record, segment) ? record[segment] : undefined;
  }
  const type = received === null ? "null" : Array.isArray(received) ? "array" : typeof received;
  let preview = "[redacted]";
  if (!path.some((segment) => SENSITIVE_INPUT_PATH.test(segment))) {
    if (typeof received === "string") {
      if (received.length <= 64 && SCALAR_STRING.test(received)) {
        preview = JSON.stringify(received);
      }
    } else if (received === null || ["number", "boolean", "undefined"].includes(type)) {
      preview = String(received);
    } else if (type === "array" || type === "object") {
      preview = `[${type}]`;
    }
  }
  if (redactRegisteredSecretValues(preview, () => "[redacted]") !== preview) {
    preview = "[redacted]";
  }
  return `received ${preview} (${type})`;
}

export function createCatalogInputError(
  entry: ToolSearchCatalogEntry,
  errors: JsonSchemaValidationError[],
  value: unknown,
  recoverySurface?: ToolLookupErrorOptions["recoverySurface"],
): ToolInputError {
  const executionSchema = resolveAgentToolExecutionSchema(entry.tool, entry.parameters);
  const schema = isRecord(executionSchema) ? executionSchema : undefined;
  const propertyNames = isRecord(schema?.properties) ? Object.keys(schema.properties) : [];
  const knownProperties = new Set(propertyNames);
  const unexpectedProperties =
    schema?.additionalProperties === false && isRecord(value)
      ? Object.keys(value).filter((name) => !knownProperties.has(name))
      : errors.flatMap((error) => (error.additionalProperty ? [error.additionalProperty] : []));
  const suggestions = uniqueStrings(
    unexpectedProperties.slice(0, MAX_INPUT_ERROR_DETAILS).flatMap((unexpected) => {
      if (unexpected.length > 128) {
        return [];
      }
      const maxDistance = Math.min(3, Math.max(1, Math.ceil(unexpected.length / 3)));
      const nearest = propertyNames
        .filter((name) => name.length <= 128)
        .map((name) => ({
          name,
          distance: levenshteinDistance(unexpected, name, maxDistance) ?? Number.POSITIVE_INFINITY,
        }))
        .filter(({ distance }) => distance <= maxDistance)
        .toSorted(
          (left, right) => left.distance - right.distance || left.name.localeCompare(right.name),
        )[0];
      return nearest ? [nearest.name] : [];
    }),
  ).slice(0, 3);
  const details = errors.slice(0, MAX_INPUT_ERROR_DETAILS).map((error) => {
    const expected = error.text.replace(
      /: must be (integer|string|number|boolean|object|array|null)$/u,
      ": expected $1",
    );
    const received = error.valuePath ? `; ${receivedInputHint(value, error.valuePath)}` : "";
    const detail = redactRegisteredSecretValues(`${expected}${received}`, () => "[redacted]");
    const prefix = truncateUtf8Prefix(detail, 256);
    return prefix === detail ? detail : `${prefix} [truncated]`;
  });
  if (errors.length > details.length) {
    details.push(`${errors.length - details.length} additional validation issues omitted`);
  }
  const hint = suggestions.length > 0 ? ` Did you mean: ${suggestions.join(", ")}?` : "";
  const schemaText = recoverySurface !== "catalog" && schema ? JSON.stringify(schema) : undefined;
  const input = compactToolInputHint(schema);
  const signature = input === "unknown" ? "" : ` Expected input: ${input}.`;
  const recovery =
    recoverySurface === "catalog"
      ? `Find ${JSON.stringify(entry.id)} with catalog.search, then call the tool handle's describe() for its input schema.`
      : `Use tool_describe with id ${JSON.stringify(entry.id)} for its input schema.`;
  const guidance =
    schemaText && schemaText.length <= MAX_INPUT_ERROR_SCHEMA_CHARS
      ? ` Input schema: ${schemaText}`
      : `${signature} ${recovery}`;
  const issue = errors[0];
  let location = "";
  let owner: unknown = schema;
  let supplied: unknown = value;
  for (const key of issue?.valuePath ?? []) {
    if (
      !isRecord(owner) ||
      !isRecord(owner.properties) ||
      !Object.hasOwn(owner.properties, key) ||
      !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key) ||
      location.length + key.length + 1 > 80
    ) {
      break;
    }
    location = location ? `${location}.${key}` : key;
    owner = owner.properties[key];
    supplied = isRecord(supplied) && Object.hasOwn(supplied, key) ? supplied[key] : undefined;
  }
  const choiceGuidance =
    issue?.allowedValues &&
    location === issue.valuePath?.join(".") &&
    isRecord(owner) &&
    typeof owner.description === "string"
      ? ` ${owner.description}`
      : "";
  return markToolContractFailure(
    new ToolInputError(
      `Invalid arguments for tool "${entry.id}": ${details.join("; ")}.${choiceGuidance}${hint}${guidance}`,
    ),
    "input_contract",
    {
      schemaField: location || "<root>",
      validationReason:
        location && supplied === undefined
          ? "missing_field"
          : issue?.additionalProperty || (!location && unexpectedProperties.length)
            ? "unexpected_field"
            : "invalid_value",
    },
  );
}

export function formatCatalogOutputError(
  entry: ToolSearchCatalogEntry,
  errors: import("../plugins/schema-validator.js").JsonSchemaValidationError[],
): string {
  const details = errors.slice(0, 5).map(({ text }) => {
    const prefix = truncateUtf8Prefix(text, 256);
    return prefix === text ? text : `${prefix} [truncated]`;
  });
  if (errors.length > details.length) {
    details.push(`${errors.length - details.length} additional validation issues omitted`);
  }
  return (
    `Tool "${entry.id}" returned details that do not match its declared outputSchema. ` +
    "Check current state before retrying; the tool returned and side effects may already have occurred. " +
    `Validation: ${details.join("; ")}.`
  );
}

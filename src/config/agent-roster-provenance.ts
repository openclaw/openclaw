import { hasAgentRosterProperty, listAgentEntries } from "../agents/agent-scope-config.js";
import { isRecord } from "../utils.js";
import { INCLUDE_KEY } from "./includes.js";
import type { ConfigFileSnapshot } from "./types.openclaw.js";

function rosterEntryBoundaryContainsInclude(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }
  if (Object.hasOwn(value, INCLUDE_KEY)) {
    return true;
  }
  return [value.id, value.default].some(
    (field) => isRecord(field) && Object.hasOwn(field, INCLUDE_KEY),
  );
}

function authoredRosterBoundaryContainsInclude(value: unknown): boolean {
  if (isRecord(value) && Object.hasOwn(value, INCLUDE_KEY)) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.some(rosterEntryBoundaryContainsInclude);
  }
  if (!isRecord(value)) {
    return false;
  }
  return Object.values(value).some(rosterEntryBoundaryContainsInclude);
}

function readRosterValue(raw: unknown): unknown {
  if (!isRecord(raw) || !isRecord(raw.agents)) {
    return undefined;
  }
  if (Object.hasOwn(raw.agents, "entries")) {
    return raw.agents.entries;
  }
  return Object.hasOwn(raw.agents, "list") ? raw.agents.list : undefined;
}

export function includeContributionOwnsAgentRoster(event: {
  path: readonly string[];
  value: unknown;
}): boolean {
  if (event.path.length === 0) {
    return hasAgentRosterProperty(event.value);
  }
  if (event.path.length === 1 && event.path[0] === "agents") {
    return (
      isRecord(event.value) &&
      (Object.hasOwn(event.value, "entries") || Object.hasOwn(event.value, "list"))
    );
  }
  if (event.path[0] !== "agents") {
    return false;
  }
  if (event.path[1] === "entries") {
    return event.path.length <= 3 || event.path[3] === "default";
  }
  if (event.path[1] === "list") {
    return event.path.length <= 3 || event.path[3] === "id" || event.path[3] === "default";
  }
  return false;
}

export function includeContributionOwnsBindings(event: {
  path: readonly string[];
  value: unknown;
}): boolean {
  if (event.path.length === 0) {
    return isRecord(event.value) && Object.hasOwn(event.value, "bindings");
  }
  return event.path[0] === "bindings";
}

export function hasResolvedRosterBeforeMigrations(snapshot: ConfigFileSnapshot): boolean {
  return listAgentEntries(snapshot.sourceConfigBeforeMigrations ?? {}).length > 0;
}

export function configIncludeOwnsAgentRosterValues(params: {
  parsed: unknown;
  sourceConfigBeforeMigrations: unknown;
  includeContributesRoster?: boolean;
}): boolean {
  const resolved = params.sourceConfigBeforeMigrations;
  if (!hasAgentRosterProperty(resolved)) {
    return false;
  }
  const authoredRoster = readRosterValue(params.parsed);
  if (authoredRosterBoundaryContainsInclude(authoredRoster)) {
    return true;
  }
  return params.includeContributesRoster === true;
}

export function configIncludeOwnsAgentRoster(snapshot: ConfigFileSnapshot): boolean {
  return configIncludeOwnsAgentRosterValues({
    parsed: snapshot.parsed,
    sourceConfigBeforeMigrations: snapshot.sourceConfigBeforeMigrations,
    includeContributesRoster: snapshot.agentRosterIncludeOwned,
  });
}

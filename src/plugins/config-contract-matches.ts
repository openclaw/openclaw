import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
import { appendConfigPathSegment } from "../shared/dot-path.js";
import { parseConfigPathArrayIndex } from "../shared/path-array-index.js";
import { isRecord } from "../utils.js";

type PluginConfigContractMatch = {
  path: string;
  value: unknown;
  parent: Record<string, unknown> | unknown[];
  key: string;
};

type TraversalState = {
  segments: Array<string | number>;
  value: unknown;
  parent?: Record<string, unknown> | unknown[];
};

function normalizePathPattern(pathPattern: string): string[] {
  return normalizeStringEntries(pathPattern.split("."));
}

export function hasPluginConfigMigrationSource(params: {
  root: unknown;
  pathPatterns?: readonly string[];
  touchedPaths?: ReadonlyArray<ReadonlyArray<string>>;
}): boolean {
  return (
    params.pathPatterns?.some((pathPattern) => {
      const pattern = normalizePathPattern(pathPattern);
      const touched =
        !params.touchedPaths ||
        params.touchedPaths.some((parts) =>
          pattern
            .slice(0, parts.length)
            .every((segment, index) => segment === "*" || segment === parts[index]),
        );
      return (
        touched && collectPluginConfigContractMatches({ root: params.root, pathPattern }).length > 0
      );
    }) ?? false
  );
}

function parseCanonicalArrayIndex(segment: string, length: number): number | null {
  const index = parseConfigPathArrayIndex(segment);
  return index !== undefined && index < length ? index : null;
}

export function collectPluginConfigContractMatches(params: {
  root: unknown;
  pathPattern: string;
}): PluginConfigContractMatch[] {
  const pattern = normalizePathPattern(params.pathPattern);
  if (pattern.length === 0) {
    return [];
  }

  let states: TraversalState[] = [{ segments: [], value: params.root }];
  for (const segment of pattern) {
    const nextStates: TraversalState[] = [];
    for (const state of states) {
      if (segment === "*") {
        if (Array.isArray(state.value) || isRecord(state.value)) {
          const entries = Array.isArray(state.value)
            ? state.value.entries()
            : Object.entries(state.value);
          for (const [key, value] of entries) {
            nextStates.push({
              segments: [...state.segments, key],
              value,
              parent: state.value,
            });
          }
        }
        continue;
      }
      if (Array.isArray(state.value)) {
        const index = parseCanonicalArrayIndex(segment, state.value.length);
        if (index !== null) {
          nextStates.push({
            segments: [...state.segments, index],
            value: state.value[index],
            parent: state.value,
          });
        }
        continue;
      }
      if (!isRecord(state.value) || !Object.hasOwn(state.value, segment)) {
        continue;
      }
      nextStates.push({
        segments: [...state.segments, segment],
        value: state.value[segment],
        parent: state.value,
      });
    }
    states = nextStates;
    if (states.length === 0) {
      break;
    }
  }

  return states.map((state) => ({
    path: state.segments.reduce(appendConfigPathSegment, ""),
    value: state.value,
    parent: state.parent!,
    key: String(state.segments.at(-1)!),
  }));
}

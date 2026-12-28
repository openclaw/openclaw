import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  collectChangedConfigPaths,
  resolveIncludeWriteBoundary,
  resolveKeyedAgentEntryIncludePreservation,
} from "../../../config/include-write-boundary.js";
import { INCLUDE_KEY, isInternalIncludeWriteTarget } from "../../../config/includes.js";
import {
  normalizeConfigIoDeps,
  resolveConfigIncludesForRead,
} from "../../../config/io.read-helpers.js";
import { resolvePersistCandidateForWrite } from "../../../config/io.write-prepare.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "../../../config/types.openclaw.js";
import { isRootFileMissingFailure, openRootFileSync } from "../../../infra/boundary-file-read.js";
import { readObjectPath } from "../../../shared/dot-path.js";
import { isRecord } from "../../../utils.js";

export function canRepairMainConfig(
  snapshot: ConfigFileSnapshot,
  nextConfig: OpenClawConfig,
): boolean {
  const { parsed, path: configPath, sourceConfig, includeProvenance: provenance } = snapshot;
  const { paths } = collectChangedConfigPaths(sourceConfig, nextConfig);
  const pick = (root: unknown) =>
    paths.map((segments) => readObjectPath(root, segments, "bounded"));
  const keyed = resolveKeyedAgentEntryIncludePreservation({ configPath, provenance });
  const deps = normalizeConfigIoDeps({ configPath, observe: false });
  try {
    const written = resolvePersistCandidateForWrite({
      ...snapshot,
      inputBasis: { kind: "source", config: sourceConfig },
      nextConfig,
      rootAuthoredConfig: parsed,
      keyedAgentEntryIncludePaths: keyed?.includePaths,
      persistCanonicalAgentRoster: true,
    });
    const reloaded = resolveConfigIncludesForRead(written, configPath, deps);
    const authored = pick(parsed);
    const owned = pick(sourceConfig).every((v, i) => v === undefined || authored[i] !== undefined);
    return owned && isDeepStrictEqual(pick(reloaded), pick(nextConfig));
  } catch {
    return false;
  }
}

export function containsAuthoredInclude(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some(containsAuthoredInclude);
  }
  if (!isRecord(value)) {
    return false;
  }
  return Object.hasOwn(value, INCLUDE_KEY) || Object.values(value).some(containsAuthoredInclude);
}

type ConfigPathMigrationOwnership =
  | { kind: "direct" }
  | { kind: "single-include"; targetPath: string }
  | { kind: "manual"; targetPaths: string[] };

type OtelGrpcMigrationOwnership = ConfigPathMigrationOwnership | { kind: "resolved-only" };

function classifyConfigPathMigrationOwnership(params: {
  snapshot: Pick<ConfigFileSnapshot, "path" | "includeProvenance">;
  configPath: readonly string[];
}): ConfigPathMigrationOwnership {
  const owners = (params.snapshot.includeProvenance ?? []).filter(
    (entry) =>
      entry.path.length <= params.configPath.length &&
      entry.path.every((segment, index) => segment === params.configPath[index]),
  );
  if (owners.length === 0) {
    return { kind: "direct" };
  }

  const targetPaths = [
    ...new Set(
      owners.flatMap((owner) => owner.targetPaths ?? (owner.targetPath ? [owner.targetPath] : [])),
    ),
  ].toSorted();
  const boundary = resolveIncludeWriteBoundary({
    provenance: params.snapshot.includeProvenance,
    changed: { paths: [params.configPath], rootChanged: false },
  });
  if (
    boundary &&
    isInternalIncludeWriteTarget({
      configPath: params.snapshot.path,
      includePath: boundary.includePath,
    })
  ) {
    return { kind: "single-include", targetPath: boundary.includePath };
  }

  return { kind: "manual", targetPaths };
}

function readOtelProtocol(config: unknown): unknown {
  const root = isRecord(config) ? config : null;
  const diagnostics = isRecord(root?.diagnostics) ? root.diagnostics : null;
  const otel = isRecord(diagnostics?.otel) ? diagnostics.otel : null;
  return otel?.protocol;
}

export function classifyOtelGrpcMigrationOwnership(params: {
  snapshot: Pick<ConfigFileSnapshot, "path" | "includeProvenance">;
  authoredConfig: unknown;
  resolvedConfig: unknown;
}): OtelGrpcMigrationOwnership | null {
  if (readOtelProtocol(params.resolvedConfig) !== "grpc") {
    return null;
  }
  const ownership = classifyConfigPathMigrationOwnership({
    snapshot: params.snapshot,
    configPath: ["diagnostics", "otel", "protocol"],
  });
  if (ownership.kind !== "direct") {
    return ownership;
  }
  return readOtelProtocol(params.authoredConfig) === "grpc" ? ownership : { kind: "resolved-only" };
}

export function readDoctorConfigBackup(backupPath: string): string | undefined {
  const opened = openRootFileSync({
    absolutePath: backupPath,
    rootPath: path.dirname(backupPath),
    boundaryLabel: "config backup directory",
  });
  if (!opened.ok) {
    if (isRootFileMissingFailure(opened)) {
      return undefined;
    }
    throw new Error("Config backup could not be read safely");
  }
  try {
    return fs.readFileSync(opened.fd, "utf8");
  } finally {
    fs.closeSync(opened.fd);
  }
}

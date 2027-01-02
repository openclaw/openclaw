#!/usr/bin/env node

import { readFileSync } from "node:fs";
import path from "node:path";
import * as ts from "typescript/ast";
import type { Expression, ImportDeclaration, Node, SourceFile } from "typescript/ast";
import { resolveRepoRoot } from "./lib/repo-root.mjs";
import {
  collectFileViolations,
  getPropertyNameText,
  isTestLikeTypeScriptFile,
  runAsScript,
  toLine,
  unwrapExpression,
} from "./lib/ts-guard-utils.mts";

const repoRoot = resolveRepoRoot(import.meta.url);
const sourceRoots = [path.join(repoRoot, "src")];
const additionalSqliteBoundaryRoots = [
  path.join(repoRoot, "extensions"),
  path.join(repoRoot, "packages"),
];

const nodeSqliteConstructorOwnerPaths = new Set([
  "src/infra/bun-sqlite-close-probe.worker.ts",
  "src/infra/node-sqlite.ts",
  "src/infra/sqlite-native-runtime.ts",
  "src/infra/sqlite-runtime-version.ts",
]);

const kyselyRawAllowPaths = new Set(["src/infra/kysely-sync.ts"]);

const compiledRawAllowPaths = new Set(["src/infra/kysely-node-sqlite.ts"]);

const rawSqliteAllowPathGroups = {
  "offline canonical port preserves native cell bytes and 64-bit allocation state": [
    "src/infra/database-engine/port.worker.ts",
    "src/infra/database-engine/port-allocation-fact.ts",
  ],
  "native close conformance on disposable probe databases": [
    "src/infra/bun-sqlite-close-probe.worker.ts",
  ],
  "immutable inspection reader cache/mmap PRAGMAs are connection-local SQLite primitives": [
    "src/infra/sqlite-snapshot.ts",
  ],
  "native Kysely adapter and sync execution": [
    "src/infra/kysely-node-sqlite.ts",
    "src/infra/kysely-sync-cache-state.ts",
    "src/infra/kysely-sync.ts",
  ],
  "admitted search indexes own native FTS schema, triggers, and rebuilds": [
    "src/infra/database-engine/sqlite-search-schema.ts",
  ],
  "sqlite-vec native extension probe, candidate queries, and index writes": [
    "src/infra/database-engine/sqlite-vec.ts",
    "src/infra/database-engine/sqlite-vector-query.ts",
    "src/infra/database-engine/sqlite-vector.ts",
  ],
  "isolated vector reader owns connection-local query-only and busy-timeout pragmas": [
    "src/infra/database-engine/sqlite-vector.child.ts",
  ],
  "SQLite database lifecycle, schema, transactions, and pragmas": [
    "src/daemon/runtime-pin-store.ts",
    "src/infra/database-engine/adapters.ts",
    "src/infra/database-engine/open.ts",
    "src/infra/node-sqlite.ts",
    "src/infra/sqlite-index-schema.ts",
    "src/infra/sqlite-integrity.ts",
    "src/infra/sqlite-pragma.test-support.ts",
    "src/infra/sqlite-schema-catalog.ts",
    "src/infra/sqlite-schema-contract.ts",
    "src/infra/sqlite-source-fence.ts",
    "src/infra/sqlite-staging-token.ts",
    "src/infra/sqlite-strict.ts",
    "src/infra/sqlite-transaction.ts",
    "src/infra/sqlite-user-version.ts",
    "src/infra/sqlite-wal.ts",
    "src/state/openclaw-agent-storage-migration.ts",
    "src/state/openclaw-agent-canonical-validation-migration.ts",
    "src/state/openclaw-agent-db-legacy-schema.ts",
    "src/state/openclaw-agent-db-maintenance.ts",
    "src/state/openclaw-agent-db-registry.ts",
    "src/state/openclaw-agent-db-registry-listing.ts",
    "src/state/openclaw-agent-db-schema-helpers.ts",
    "src/state/openclaw-agent-db-schema-read.ts",
    "src/state/openclaw-agent-db-metadata.ts",
    "src/state/openclaw-agent-db-schema.ts",
    "src/state/openclaw-agent-db-session-nodes-migration.ts",
    "src/state/openclaw-agent-db-session-migrations.ts",
    "src/state/openclaw-agent-db-session-provenance.ts",
    "src/state/openclaw-agent-db.ts",
    "src/state/openclaw-agent-outbox-sequence-migration.ts",
    "src/state/openclaw-agent-transcript-payload-migration.ts",
    "src/state/openclaw-agent-trajectory-storage-migration.ts",
    "src/state/openclaw-agent-transcript-fts-schema.ts",
    "src/state/openclaw-agent-write-layout-migration.ts",
    "src/state/sqlite-table-layout-migration.ts",
    "src/state/openclaw-state-db-audit-migration.ts",
    "src/state/openclaw-state-db-delivery-queue-backfill.ts",
    "src/state/openclaw-state-db-legacy-backfills.ts",
    "src/state/openclaw-state-db-maintenance.ts",
    "src/state/openclaw-state-db-meeting-chronology-migration.ts",
    "src/state/openclaw-state-db-operator-approval-migration.ts",
    "src/state/openclaw-state-db-schema-additive.ts",
    "src/state/openclaw-state-db-schema-helpers.ts",
    "src/state/openclaw-state-db-schema-repair.ts",
    "src/state/openclaw-state-db-schema-v12-foldin.ts",
    "src/state/openclaw-state-db-schema-v13-widerow.ts",
    "src/state/openclaw-state-db-schema-v40-worker-provision-source.ts",
    "src/state/openclaw-state-db-startup-checkpoint.ts",
    "src/state/openclaw-state-db-table-retirements.ts",
    "src/state/openclaw-state-db-withdrawn-schema.ts",
    "src/state/openclaw-state-db-fast-path.ts",
    "src/state/openclaw-state-db.ts",
    "src/state/openclaw-state-ownership-operations.ts",
    "src/transcripts/sqlite-schema.ts",
    "src/state/sqlite-schema-shape.test-support.ts",
  ],
  "schema-less ownership token: lock only, no data queries; Kysely has no lock primitive": [
    "src/infra/sqlite-snapshot-staging.ts",
  ],
  "backup snapshot maintenance": [
    "src/commands/backup-verify.ts",
    "src/infra/backup-create.ts",
    "src/infra/sqlite-migration-scoped-snapshot.ts",
    "src/snapshot/git-backup-codec.ts",
    "src/snapshot/local-repository.ts",
  ],
  "startup in-place migration and restore preimage maintenance": ["src/state/state-upgrade.ts"],
  "read-only shared state database access": [
    "src/state/openclaw-agent-db-readonly.ts",
    "src/state/openclaw-state-db-readonly.ts",
  ],
  "cold-process read-only relay lookup avoids the shared state writer lifecycle": [
    "src/agents/harness/native-hook-relay-client-read.ts",
  ],
  "read-only schema preflight and integrity verification access": [
    "src/infra/state-legacy-cron-presence.ts",
    "src/state/openclaw-database-preflight.ts",
    "src/state/openclaw-database-verify.worker.ts",
    "src/state/openclaw-state-ownership.ts",
  ],
  "quarantine store must work when other databases are damaged": [
    "src/state/openclaw-quarantine-store.ts",
  ],
  "read-only SQLite status probes": [
    "src/agents/session-dirs.ts",
    "src/commands/doctor-db-bloat.read.ts",
    "extensions/memory-core/src/memory/manager-status-presence.ts",
  ],
  "doctor SQLite maintenance and legacy state migration": [
    "src/infra/state-migrations.daemon-runtime-pins.ts",
    "src/commands/doctor-agent-memory-schema.ts",
    "src/commands/doctor-sqlite-compact.ts",
    "src/commands/doctor-sqlite-reclamation.ts",
    "src/commands/doctor-session-sqlite.ts",
    "src/infra/session-sqlite-migration-readers.ts",
    "src/commands/doctor-session-sqlite-transcript-readers.ts",
    "src/commands/doctor-session-sqlite-recover-report.ts",
    "src/commands/doctor-state-sqlite-compact.ts",
    "src/config/sessions/session-accessor.sqlite-import-stage.ts",
    "src/infra/state-migrations.storage.ts",
    "src/infra/state-migrations.cron-run-logs.ts",
    "src/infra/state-migrations.debug-proxy.ts",
    "src/infra/state-migrations.meeting-transcripts-detection.ts",
    "src/infra/state-migrations.meeting-transcripts-files.ts",
    "src/infra/state-migrations.media-persistence.ts",
    "src/state/openclaw-agent-session-window-repair.ts",
    "src/infra/state-migrations.transcript-directives-archives.ts",
    "src/infra/state-migrations.transcript-directives.ts",
    "src/state/openclaw-state-db-task-delivery-recovery-preservation.ts",
  ],
  "session entry cache connection-local validity counters": [
    "src/config/sessions/session-accessor.sqlite-entry-cache.ts",
  ],
  "device pairing cache connection-local validity counters": ["src/infra/device-pairing-store.ts"],
  "Kysely-backed stores that own a DatabaseSync boundary": [
    "src/acp/event-ledger.ts",
    "src/state/user-profiles.ts",
    "src/cron/store.ts",
    "src/infra/outbound/current-conversation-bindings.ts",
    "src/media/store.ts",
    "src/plugin-sdk/memory-core-host-engine-storage.ts",
    "src/plugins/installed-plugin-index-record-reader.ts",
    "src/plugins/installed-plugin-index-store-write.ts",
    "src/plugin-state/plugin-state-store.sqlite.ts",
    "src/proxy-capture/store.sqlite.ts",
  ],
};

const storedTranscriptTables = [
  "transcript_events",
  "transcript_event_identities",
  "session_transcript_active_events",
  "session_transcript_active_event_facts",
];

const storedTranscriptAllowPathGroups: Record<string, string[]> = {
  "shared fork storage owns range resolution and physical row transfer": [
    "src/config/sessions/transcript-v2-convert.worker.ts",
    "src/config/sessions/transcript-v2-ranges.ts",
    "src/config/sessions/transcript-v2-read.ts",
    "src/state/openclaw-agent-transcript-v2-schema.ts",
  ],
  "search indexes stored messages once and resolves the forks that contain them": [
    "src/config/sessions/session-transcript-search.worker.ts",
  ],
  "bounded maintenance deletes a session's own stored rows by row ID": [
    "src/config/sessions/session-transcript-index-scan.worker.ts",
    "src/config/sessions/session-transcript-index-status.worker.ts",
    "src/config/sessions/session-transcript-projection-rebuild.ts",
  ],
  "one-time migrations repair every stored row before shared forks can be created": [
    "src/infra/state-migrations.cold-navigation.ts",
    "src/infra/state-migrations.media-persistence-database.ts",
    "src/infra/state-migrations.transcript-directives-rows.ts",
    "src/infra/state-migrations.transcript-directives.ts",
    "src/state/openclaw-agent-db-session-migrations.ts",
    "src/state/openclaw-agent-db-session-provenance.ts",
    "src/state/openclaw-agent-session-snapshots-migration.ts",
    "src/state/openclaw-agent-transcript-payload-migration.ts",
    "src/state/openclaw-migration-witness.ts",
  ],
  "storage statistics, page warming, and exports count each stored row once": [
    "src/infra/session-sqlite-migration-readers.ts",
    "src/infra/sqlite-page-cache.worker.ts",
    "src/plugin-sdk/qa-runtime.ts",
  ],
  "PostgreSQL stores have no shared fork ranges": [
    "src/infra/database-engine/agent-port-projections.ts",
  ],
};

const storedTranscriptAllowPaths = new Set(Object.values(storedTranscriptAllowPathGroups).flat());

type GuardViolation = { line: number; message: string };

const rawSqliteAllowPathReasons = new Map<string, string>();
for (const [reason, paths] of Object.entries(rawSqliteAllowPathGroups)) {
  for (const allowedPath of paths) {
    if (rawSqliteAllowPathReasons.has(allowedPath)) {
      throw new Error(`Duplicate raw SQLite allowlist path: ${allowedPath}`);
    }
    rawSqliteAllowPathReasons.set(allowedPath, reason);
  }
}

function lineText(sourceFile: SourceFile, node: Node) {
  const line = toLine(sourceFile, node);
  return sourceFile.text.split("\n")[line - 1] ?? "";
}

function hasAllowComment(sourceFile: SourceFile, node: Node, token: string) {
  const line = lineText(sourceFile, node);
  if (line.includes(token)) {
    return true;
  }
  const leading = ts.getLeadingCommentRanges(sourceFile.text, node.pos) ?? [];
  return leading.some((range) => sourceFile.text.slice(range.pos, range.end).includes(token));
}

function importSource(node: ImportDeclaration) {
  const moduleSpecifier = node.moduleSpecifier;
  return ts.isStringLiteral(moduleSpecifier) ? moduleSpecifier.text : "";
}

function collectImports(sourceFile: SourceFile) {
  const kyselySqlNames = new Set<string>();
  const compiledQueryNames = new Set<string>();
  const syncHelperNames = new Set<string>();
  let hasKyselyContext = false;
  let hasSqliteContext = false;

  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement)) {
      continue;
    }
    const source = importSource(statement);
    const clause = statement.importClause;
    const namedBindings = clause?.namedBindings;

    if (source === "kysely") {
      hasKyselyContext = true;
      if (namedBindings && ts.isNamedImports(namedBindings)) {
        for (const element of namedBindings.elements) {
          const importedName = element.propertyName?.text ?? element.name.text;
          if (importedName === "sql") {
            kyselySqlNames.add(element.name.text);
          }
          if (importedName === "CompiledQuery") {
            compiledQueryNames.add(element.name.text);
          }
        }
      }
    }

    if (source.endsWith("kysely-sync.js") || source.endsWith("kysely-node-sqlite.js")) {
      hasKyselyContext = true;
      if (namedBindings && ts.isNamedImports(namedBindings)) {
        for (const element of namedBindings.elements) {
          const importedName = element.propertyName?.text ?? element.name.text;
          if (
            importedName === "executeSqliteQuerySync" ||
            importedName === "executeSqliteQueryTakeFirstSync"
          ) {
            syncHelperNames.add(element.name.text);
          }
          if (importedName === "getNodeSqliteKysely") {
            hasKyselyContext = true;
            hasSqliteContext = true;
          }
        }
      }
    }

    if (
      source === "node:sqlite" ||
      source.endsWith("node-sqlite.js") ||
      source.endsWith("sqlite-transaction.js") ||
      source.endsWith("sqlite-wal.js") ||
      source.endsWith("openclaw-state-db.js")
    ) {
      hasSqliteContext = true;
    }
  }

  return {
    compiledQueryNames,
    hasKyselyContext,
    hasSqliteContext,
    kyselySqlNames,
    syncHelperNames,
  };
}

function addViolation(
  violations: GuardViolation[],
  sourceFile: SourceFile,
  node: Node,
  message: string,
) {
  violations.push({
    line: toLine(sourceFile, node),
    message,
  });
}

function isIdentifierNamed(node: Expression, names: Set<string>) {
  const unwrapped = unwrapExpression(node);
  return ts.isIdentifier(unwrapped) && names.has(unwrapped.text);
}

function isTestPath(relativePath: string) {
  return (
    /\.(?:test|spec|e2e)\.ts$/u.test(relativePath) ||
    relativePath.includes(".test-helpers.") ||
    relativePath.includes(".test-support.")
  );
}

function isSqliteStorePath(relativePath: string) {
  return relativePath.endsWith(".sqlite.ts") || relativePath.includes(".store.sqlite.ts");
}

function collectNodeSqliteBoundaryViolations(sourceFile: SourceFile, relativePath: string) {
  if (isTestPath(relativePath) || nodeSqliteConstructorOwnerPaths.has(relativePath)) {
    return [];
  }
  const constructorNames = new Set<string>();
  const constructors: ts.NewExpression[] = [];

  function collectConstructors(node: Node) {
    if (ts.isImportDeclaration(node) && importSource(node) === "node:sqlite") {
      const namedBindings = node.importClause?.namedBindings;
      if (namedBindings && ts.isNamedImports(namedBindings)) {
        for (const element of namedBindings.elements) {
          if ((element.propertyName?.text ?? element.name.text) === "DatabaseSync") {
            constructorNames.add(element.name.text);
          }
        }
      }
    }
    if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name)) {
      for (const element of node.name.elements) {
        if (
          !element.dotDotDotToken &&
          element.name &&
          ts.isIdentifier(element.name) &&
          (element.propertyName ? getPropertyNameText(element.propertyName) : element.name.text) ===
            "DatabaseSync"
        ) {
          constructorNames.add(element.name.text);
        }
      }
    }
    if (ts.isNewExpression(node)) {
      constructors.push(node);
    }
    node.forEachChild(collectConstructors);
  }

  collectConstructors(sourceFile);
  const violations: GuardViolation[] = [];
  for (const node of constructors) {
    const expression = unwrapExpression(node.expression);
    const isRawConstructor =
      (ts.isIdentifier(expression) && constructorNames.has(expression.text)) ||
      (ts.isPropertyAccessExpression(expression) &&
        getPropertyNameText(expression.name) === "DatabaseSync");
    if (isRawConstructor) {
      addViolation(
        violations,
        sourceFile,
        node,
        "production node:sqlite connections must use openNodeSqliteDatabase",
      );
    }
  }
  return violations;
}

function isLikelySqliteReceiver(expression: Expression) {
  const unwrapped = unwrapExpression(expression);
  if (ts.isIdentifier(unwrapped)) {
    return /^(?:db|database|legacyDb|stateDb|agentDb)$/u.test(unwrapped.text);
  }
  return ts.isPropertyAccessExpression(unwrapped) && getPropertyNameText(unwrapped.name) === "db";
}

function isPersistedRowExpression(expression: Expression) {
  const unwrapped = unwrapExpression(expression);
  if (ts.isPropertyAccessExpression(unwrapped) || ts.isElementAccessExpression(unwrapped)) {
    const owner = unwrapExpression(unwrapped.expression);
    return ts.isIdentifier(owner) && /^(?:row|record|entry)$/u.test(owner.text);
  }
  return false;
}

function isPersistedStringCastType(typeText: string) {
  return [
    /\bVirtualAgentFsEntryKind\b/u,
    /\b[A-Z][A-Za-z0-9]*(?:Status|Kind|Mode|Policy|Runtime|Outcome)\b/u,
  ].some((pattern) => pattern.test(typeText));
}

function collectKyselyGuardrailViolations(sourceFile: SourceFile, relativePath: string) {
  const imports = collectImports(sourceFile);
  if (!imports.hasKyselyContext && !imports.hasSqliteContext && !isSqliteStorePath(relativePath)) {
    return [];
  }
  const violations: GuardViolation[] = [];

  function visit(node: Node) {
    if (
      isSqliteStorePath(relativePath) &&
      (ts.isAsExpression(node) || ts.isTypeAssertion(node)) &&
      isPersistedStringCastType(node.type.getText(sourceFile)) &&
      isPersistedRowExpression(node.expression) &&
      !hasAllowComment(sourceFile, node, "sqlite-allow-persisted-cast")
    ) {
      addViolation(
        violations,
        sourceFile,
        node,
        "persisted SQLite enum-like values must be parsed through closed validators, not cast",
      );
    }

    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      imports.syncHelperNames.has(node.expression.text) &&
      node.typeArguments?.length &&
      !hasAllowComment(sourceFile, node, "kysely-allow-raw")
    ) {
      addViolation(
        violations,
        sourceFile,
        node,
        "sync helper row generic at call site; let Kysely infer builder result rows",
      );
    }

    if (
      ts.isTaggedTemplateExpression(node) &&
      node.typeArguments?.length &&
      isIdentifierNamed(node.tag, imports.kyselySqlNames) &&
      !kyselyRawAllowPaths.has(relativePath) &&
      !hasAllowComment(sourceFile, node, "kysely-allow-raw")
    ) {
      addViolation(
        violations,
        sourceFile,
        node,
        "typed raw sql snippet needs a small helper or allowlisted boundary",
      );
    }

    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      isIdentifierNamed(node.expression.expression, imports.kyselySqlNames) &&
      ["ref", "table", "id", "raw"].includes(getPropertyNameText(node.expression.name) ?? "") &&
      !hasAllowComment(sourceFile, node, "kysely-allow-raw")
    ) {
      addViolation(
        violations,
        sourceFile,
        node,
        "raw Kysely identifier helper requires a closed-set validator and local allow comment",
      );
    }

    if (
      imports.hasKyselyContext &&
      ts.isPropertyAccessExpression(node) &&
      getPropertyNameText(node.name) === "dynamic" &&
      !hasAllowComment(sourceFile, node, "kysely-allow-raw")
    ) {
      addViolation(
        violations,
        sourceFile,
        node,
        "Kysely dynamic refs bypass literal reference checking; use only behind closed unions",
      );
    }

    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      isIdentifierNamed(node.expression.expression, imports.compiledQueryNames) &&
      getPropertyNameText(node.expression.name) === "raw" &&
      !compiledRawAllowPaths.has(relativePath) &&
      !hasAllowComment(sourceFile, node, "kysely-allow-raw")
    ) {
      addViolation(
        violations,
        sourceFile,
        node,
        "CompiledQuery.raw is only allowed in the native SQLite dialect/test boundary",
      );
    }

    if (
      imports.hasSqliteContext &&
      !isTestPath(relativePath) &&
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ["prepare", "exec"].includes(getPropertyNameText(node.expression.name) ?? "") &&
      isLikelySqliteReceiver(node.expression.expression) &&
      !rawSqliteAllowPathReasons.has(relativePath) &&
      !hasAllowComment(sourceFile, node, "sqlite-allow-raw")
    ) {
      addViolation(
        violations,
        sourceFile,
        node,
        "new raw node:sqlite access requires Kysely or an explicit raw SQLite allowlist entry",
      );
    }

    node.forEachChild(visit);
  }

  visit(sourceFile);
  return violations;
}

function collectStoredTranscriptViolations(sourceFile: SourceFile, relativePath: string) {
  if (isTestPath(relativePath) || storedTranscriptAllowPaths.has(relativePath)) {
    return [];
  }
  const handles = new Set<string>();
  const schemas = new Set<string>();
  const aliases = new Map<string, string>();
  const violations: GuardViolation[] = [];

  function collect(node: Node) {
    if (ts.isImportDeclaration(node)) {
      const source = importSource(node);
      const bindings = node.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          const importedName = element.propertyName?.text ?? element.name.text;
          if (importedName === "getNodeSqliteKysely") {
            handles.add(element.name.text);
          }
          if (importedName === "DB" && source.endsWith("openclaw-agent-db.generated.js")) {
            schemas.add(element.name.text);
          }
        }
      }
    }
    if (ts.isTypeAliasDeclaration(node)) {
      aliases.set(node.name.text, node.type.getText(sourceFile));
    }
    node.forEachChild(collect);
  }

  function exposesStoredRows(typeText: string, seen = new Set<string>()): boolean {
    let text = typeText;
    for (const schema of schemas) {
      text = text
        .replace(new RegExp(`\\bPick<\\s*${schema}\\s*,`, "gu"), "Pick<Selected,")
        .replace(new RegExp(`\\b${schema}\\[`, "gu"), "Selected[");
      if (new RegExp(`\\b${schema}\\b`, "u").test(text)) {
        return true;
      }
    }
    if (storedTranscriptTables.some((table) => new RegExp(`\\b${table}\\b`, "u").test(text))) {
      return true;
    }
    return [...text.matchAll(/\b[A-Z]\w*/gu)].some(([name]) => {
      const alias = aliases.get(name);
      return alias !== undefined && !seen.has(name) && exposesStoredRows(alias, seen.add(name));
    });
  }

  const rawTable = new RegExp(
    `\\b(?:from|join|update|into)\\s+"?(?:${storedTranscriptTables.join("|")})\\b`,
    "iu",
  );
  function visit(node: Node) {
    if (ts.isCallExpression(node) && node.typeArguments?.length) {
      const callee = ts.isPropertyAccessExpression(node.expression)
        ? getPropertyNameText(node.expression.name)
        : ts.isIdentifier(node.expression)
          ? node.expression.text
          : undefined;
      if (
        callee != null &&
        (handles.has(callee) || callee === "getNodeSqliteKysely") &&
        exposesStoredRows(node.typeArguments[0]!.getText(sourceFile)) &&
        !hasAllowComment(sourceFile, node, "transcript-allow-stored-rows")
      ) {
        addViolation(
          violations,
          sourceFile,
          node,
          "queries that can read transcript rows must use getTranscriptKysely or a narrower table type",
        );
      }
    }
    if (
      (ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateExpression(node)) &&
      rawTable.test(node.getText(sourceFile)) &&
      !hasAllowComment(sourceFile, node, "transcript-allow-stored-rows")
    ) {
      addViolation(
        violations,
        sourceFile,
        node,
        "raw transcript SQL misses history shared by forks; use getTranscriptKysely",
      );
      return;
    }
    node.forEachChild(visit);
  }

  collect(sourceFile);
  visit(sourceFile);
  return violations;
}

async function collectKyselyGuardrails() {
  const sourceBoundaryViolations: Array<GuardViolation & { path: string }> = [];
  const kyselyViolations = await collectFileViolations({
    repoRoot,
    sourceRoots,
    includeTests: true,
    skipFile: (filePath) => {
      if (isSqliteStorePath(filePath)) {
        return false;
      }
      const content = readFileSync(filePath, "utf8");
      return ![
        "kysely",
        "sqlite",
        "openclaw-state-db.js",
        "DatabaseSync",
        "\\",
        ...storedTranscriptTables,
      ].some((text) => content.includes(text));
    },
    findViolations: (_content, filePath, sourceFile) => {
      const relativePath = path.relative(repoRoot, filePath).split(path.sep).join("/");
      const found = [
        ...collectKyselyGuardrailViolations(sourceFile, relativePath),
        ...collectStoredTranscriptViolations(sourceFile, relativePath),
      ];
      if (!isTestLikeTypeScriptFile(filePath)) {
        for (const violation of collectNodeSqliteBoundaryViolations(sourceFile, relativePath)) {
          sourceBoundaryViolations.push({ path: relativePath, ...violation });
        }
      }
      return found;
    },
  });
  const additionalBoundaryViolations = await collectFileViolations({
    repoRoot,
    sourceRoots: additionalSqliteBoundaryRoots,
    includeTests: false,
    skipFile: (filePath) => {
      const content = readFileSync(filePath, "utf8");
      return !content.includes("DatabaseSync") && !content.includes("\\");
    },
    findViolations: (_content, filePath, sourceFile) =>
      collectNodeSqliteBoundaryViolations(
        sourceFile,
        path.relative(repoRoot, filePath).split(path.sep).join("/"),
      ),
  });
  const violations = [
    ...kyselyViolations,
    ...sourceBoundaryViolations,
    ...additionalBoundaryViolations,
  ];
  for (const violation of violations) {
    violation.path = violation.path.split(path.sep).join("/");
  }
  return violations;
}

async function main() {
  const violations = await collectKyselyGuardrails();
  if (violations.length === 0) {
    console.log("Kysely guardrails OK");
    return;
  }
  console.error("Kysely guardrail violations:");
  for (const violation of violations) {
    console.error(`- ${violation.path}:${violation.line}: ${violation.message}`);
  }
  process.exit(1);
}

runAsScript(import.meta.url, main);

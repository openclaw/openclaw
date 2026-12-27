import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { hasCommandProcessCleanupError } from "../process/exec-result.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { getOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-maintenance-context.js";
import { collectNestedErrorCandidates } from "./error-graph-internal.js";
import { formatErrorMessage } from "./errors.js";
import {
  resolvePreferredOpenClawTmpDir,
  type ResolvePreferredOpenClawTmpDirOptions,
} from "./tmp-openclaw-dir.js";
import type {
  UpdateDatabaseGenerations,
  UpdateDatabaseWriteReceipt,
} from "./update-database-generations.js";
import { resolveUpdateSqlitePath } from "./update-database-path.js";
import {
  getUpdateDoctorConfigCapture,
  runWithUpdateDoctorConfigCapture,
} from "./update-doctor-config-capture.js";
import {
  UpdateDoctorConfigChangeSchema,
  UpdateDoctorConfigFileWriteSchema,
  UpdateDoctorConfigHashSchema,
  UpdateDoctorConfigWriteRefusalSchema,
} from "./update-doctor-config-schema.js";
import type { DoctorConfigCapture, DoctorConfigWriteAuthority } from "./update-doctor-config.js";
import { UpdateDoctorLintFindingSchema } from "./update-doctor-lint-schema.js";
import { runWithUpdateDoctorMigrationCapture } from "./update-doctor-migration-attribution.js";
import type { UpdateDoctorMigrationCapture } from "./update-doctor-migration-context.js";
import {
  createUpdateDoctorHistoricalScanCapture,
  UpdateDoctorHistoricalScansSchema,
} from "./update-doctor-scan-receipts.js";
import { normalizeUpdateFailureFacts, type UpdateFailureFact } from "./update-failure-facts.js";
import { UpdateFailureFactSchema } from "./update-run-schema.js";

export type { DoctorConfigCapture } from "./update-doctor-config.js";

export {
  getUpdateDoctorConfigCapture,
  getUpdateDoctorConfigWriteAuthority,
  recordUpdateDoctorConfigMigration,
  recordUpdateDoctorConfigWriteRefusal,
  runUpdateDoctorIncludeWrite,
} from "./update-doctor-config-capture.js";

export const UPDATE_POST_INSTALL_DOCTOR_RESULT_PATH_ENV =
  "OPENCLAW_UPDATE_POST_INSTALL_DOCTOR_RESULT_PATH";
export const UPDATE_POST_INSTALL_DOCTOR_ADVISORY_EXIT_CODE = 86;
const UPDATE_POST_INSTALL_DOCTOR_RESULT_FILENAME_RE =
  /^openclaw-update-doctor-\d+-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.json$/iu;

export type PackageUpdateStepAdvisory = {
  kind: "package-post-install-doctor";
  message: string;
};

export const PACKAGE_POST_INSTALL_DOCTOR_ADVISORY: PackageUpdateStepAdvisory = {
  kind: "package-post-install-doctor",
  message:
    "Post-install doctor reported a recoverable update-time repair warning after the package install was verified; continuing with post-core plugin convergence.",
};

export const UpdateDoctorDeferredInspectionCheckIdsSchema = z
  .array(UpdateDoctorLintFindingSchema.shape.checkId.max(256))
  .max(128);
const DoctorMaintenanceRefusalSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("deferred"),
    reason: z.enum(["coordinator-contention", "agent-database-in-use", "admission-unavailable"]),
    holder: z.literal("unconfirmed").optional().catch(undefined),
  }),
  z.object({
    kind: z.literal("data-at-risk"),
    reason: z.enum([
      "active-mutation",
      "unreadable-state",
      "incomplete-migration",
      "gateway-state-unverified",
    ]),
  }),
]);
export type DoctorMaintenanceRefusal = z.infer<typeof DoctorMaintenanceRefusalSchema>;

const doctorResultEvidence = {
  configHash: z.union([z.literal("unchanged"), UpdateDoctorConfigHashSchema]).optional(),
  configInputHash: UpdateDoctorConfigHashSchema.optional(),
  configFileWrites: z
    .record(
      z.string().refine((filePath) => path.isAbsolute(filePath)),
      UpdateDoctorConfigFileWriteSchema,
    )
    .optional()
    .catch(undefined),
  warnings: z.array(z.string()).optional(),
  deferredInspectionCheckIds:
    UpdateDoctorDeferredInspectionCheckIdsSchema.optional().catch(undefined),
  maintenanceRefusal: DoctorMaintenanceRefusalSchema.optional(),
  failureFacts: z.array(UpdateFailureFactSchema).catch([]).optional(),
  configChanges: z.array(UpdateDoctorConfigChangeSchema).optional(),
  configWriteRefusal: UpdateDoctorConfigWriteRefusalSchema.optional(),
  databaseWrites: z
    .object({
      unchanged: z.boolean(),
      fromGenerations: z.record(z.string(), z.string().nullable()).optional(),
      generations: z.record(z.string(), z.string().nullable()),
      historicalScans: UpdateDoctorHistoricalScansSchema.optional().catch(undefined),
    })
    .optional()
    .catch(undefined),
};
const UpdatePostInstallDoctorResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.enum(["ok", "error"]), ...doctorResultEvidence }),
  z.object({
    status: z.literal("advisory"),
    advisory: z.object({
      kind: z.literal("package-post-install-doctor"),
      reason: z.literal("deferred-configured-plugin-repair"),
      message: z.string().transform(() => PACKAGE_POST_INSTALL_DOCTOR_ADVISORY.message),
      details: z.array(z.string().refine((detail) => detail.trim().length > 0)).min(1),
    }),
    ...doctorResultEvidence,
  }),
]);
export type UpdatePostInstallDoctorResult = z.infer<typeof UpdatePostInstallDoctorResultSchema>;

export class UpdateDoctorError extends Error {
  readonly exitCode: number | null | undefined;

  constructor(
    message: string,
    readonly failureFacts: UpdateFailureFact[],
    options?: ErrorOptions & { exitCode?: number | null },
  ) {
    super(message, options);
    this.name = "UpdateDoctorError";
    this.exitCode = options?.exitCode;
  }
}

export class DoctorMaintenanceRefusalError extends UpdateDoctorError {
  constructor(
    message: string,
    readonly refusal: DoctorMaintenanceRefusal,
    options?: ErrorOptions & { failureFacts?: UpdateFailureFact[] },
  ) {
    super(message, options?.failureFacts ?? [], options);
    this.name = "DoctorMaintenanceRefusalError";
  }
}

export function collectUpdateDoctorFailureFacts(error: unknown): UpdateFailureFact[] {
  return normalizeUpdateFailureFacts(
    collectNestedErrorCandidates(error).flatMap((candidate) =>
      candidate instanceof UpdateDoctorError ? candidate.failureFacts : [],
    ),
  );
}

export function normalizeUpdatePostInstallDoctorWarnings(warnings: readonly string[]): string[] {
  return [
    ...new Set(
      warnings
        .map((warning) => {
          const value = warning.trim();
          if (value.length <= 500) {
            return value;
          }
          const prefix = value.slice(0, 498);
          const complete =
            prefix.match(/^[\s\S]*(?:[.!?](?=\s)|\r?\n)/u)?.[0] ??
            prefix.match(/^[^\r\n]+:\s+\[[^\]\r\n]+\]/u)?.[0] ??
            prefix.match(/^[^\r\n]+:(?=\s)/u)?.[0];
          return complete
            ? `${complete.trimEnd()} …`
            : "Warning detail omitted because it exceeds the display limit.";
        })
        .filter(Boolean),
    ),
  ].slice(0, 32);
}

type DoctorPolicyCustodyOwner = { assertCurrent(policy: () => void): void };
export type UpdateDoctorWriteAuthority = DoctorConfigWriteAuthority & {
  retirementOnly?: true;
  serviceInspectionDeadlineAtMs?: number;
  lendPolicyCustody?: (owner: DoctorPolicyCustodyOwner | undefined) => void;
  commandAuthority?: import("./update-managed-command-custody.js").ManagedCommandProcessAuthority;
  postCoreSchemaRepair?: { runId: string; assertCurrent: () => void };
  databaseGenerations?: UpdateDatabaseGenerations;
  databaseWriteCapture?: ReturnType<typeof createUpdateDoctorDatabaseWriteCapture>;
  databasePluginOwners?: import("./database-engine/port-descriptor.js").DatabasePortPluginOwners;
  originalRecoveryCapture?: {
    runId: string;
    installRoot: string;
    ref?: import("./update-recovery-baseline-capture.js").UpdateRecoveryBaselineRef;
  };
};

export function createUpdateDoctorDatabaseWriteCapture(
  input: UpdateDatabaseGenerations | undefined,
  options: {
    env: NodeJS.ProcessEnv;
    root?: string;
    signal: AbortSignal;
    assertCurrent?: () => void;
    warn: (message: string) => void;
    pluginOwners?: import("./database-engine/port-descriptor.js").DatabasePortPluginOwners;
  },
) {
  if (!input) {
    return undefined;
  }
  let expectedGenerations: UpdateDatabaseGenerations | undefined = { ...input };
  let fromGenerations: UpdateDatabaseGenerations | undefined;
  let physical = false;
  let sharedLedger: UpdateDoctorMigrationCapture["sharedLedger"];
  let admitted = false;
  let unchanged = true;
  let receipt: UpdateDatabaseWriteReceipt | undefined;
  let rebuiltIndexes: Record<string, string> = {};
  const verifiedDatabases = new Map<string, string>();
  const openedSqlitePaths = new Set<string>();
  const historicalScans = createUpdateDoctorHistoricalScanCapture(options);
  const read = async () => {
    if (!expectedGenerations) {
      return undefined;
    }
    let observation: import("./update-database-generations.js").UpdateDatabaseGenerationPair;
    try {
      const { readUpdateDatabaseGenerationPairIsolated } =
        await import("./update-candidate-state.js");
      observation = await readUpdateDatabaseGenerationPairIsolated(
        Object.keys(expectedGenerations),
        { ...options, verifiedDatabases },
      );
    } catch (error) {
      if (hasCommandProcessCleanupError(error)) {
        throw error;
      }
      options.assertCurrent?.();
      expectedGenerations = undefined;
      receipt = undefined;
      options.warn(
        `Database write verification is unavailable; automatic database restoration cannot be confirmed: ${formatErrorMessage(error)}`,
      );
      return undefined;
    }
    options.assertCurrent?.();
    return observation;
  };
  const acceptNoWriteTransitions = (
    observation: import("./update-database-generations.js").UpdateDatabaseGenerationPair,
  ) => {
    for (const [pathname, generation] of Object.entries(observation.committed)) {
      const alternate = observation.emptyReaderAlternates[pathname];
      if (alternate !== undefined && expectedGenerations?.[pathname] === alternate) {
        expectedGenerations[pathname] = generation;
      }
    }
    for (const [pathname, alternate] of Object.entries(rebuiltIndexes)) {
      if (expectedGenerations && observation.committed[pathname] === alternate) {
        expectedGenerations[pathname] = alternate;
      }
    }
  };
  const bindRebuiltIndexes = (
    observation: import("./update-database-generations.js").UpdateDatabaseGenerationPair,
  ) => {
    rebuiltIndexes = {};
    for (const [pathname, alternate] of Object.entries(observation.rebuiltIndexAlternates)) {
      if (expectedGenerations?.[pathname] === observation.committed[pathname]) {
        rebuiltIndexes[pathname] = alternate;
      }
    }
  };
  return {
    get receipt() {
      return receipt;
    },
    run<T>(operation: () => T): T {
      return runWithUpdateDoctorMigrationCapture(
        {
          sharedLedger,
          openedSqlitePaths,
          verifiedDatabases,
          expected: (pathname) => expectedGenerations?.[pathname],
          rebuiltIndex: (pathname) => rebuiltIndexes[pathname],
          assertCurrent: () => options.assertCurrent?.(),
          accept(pathname, before, after) {
            options.assertCurrent?.();
            const expected = expectedGenerations;
            if (
              !expected ||
              !Object.hasOwn(expected, pathname) ||
              (!openedSqlitePaths.has(pathname) && expected[pathname] !== before)
            ) {
              unchanged = false;
              return;
            }
            expected[pathname] = after;
          },
          refuse(message) {
            unchanged = false;
            options.warn(
              `Automatic database restoration cannot attribute migration writes: ${message}`,
            );
          },
        },
        () => historicalScans.run(operation),
      );
    },
    async admit(interval?: "predecessor-stop") {
      if (interval === "predecessor-stop") {
        const maintenance = getOpenClawDatabaseMaintenanceScope();
        if (!maintenance?.ownsSchemaMaintenance) {
          throw new Error("Predecessor stop admission requires schema maintenance custody.");
        }
        maintenance.assertAdmission();
      }
      receipt = undefined;
      historicalScans.observe(Object.keys(expectedGenerations ?? {}));
      const observation = await read();
      if (observation && expectedGenerations) {
        if (
          !admitted &&
          !isDeepStrictEqual(observation.committed, expectedGenerations) &&
          isDeepStrictEqual(observation.physical, expectedGenerations)
        ) {
          physical = true;
          expectedGenerations = observation.committed;
        }
        const first = !admitted;
        admitted = true;
        const generations = observation.committed;
        historicalScans.admit(generations);
        const incoming = physical ? observation.physical : { ...expectedGenerations };
        acceptNoWriteTransitions(observation);
        const matches = isDeepStrictEqual(generations, expectedGenerations);
        if (first && matches) {
          sharedLedger = {
            path: resolveUpdateSqlitePath(resolveOpenClawStateSqlitePath(options.env)),
            readerPinned: false,
          };
        }
        fromGenerations ??= matches ? incoming : generations;
        unchanged &&= matches;
        if (!matches && (first || interval === "predecessor-stop")) {
          expectedGenerations = { ...generations };
          options.warn(
            interval === "predecessor-stop"
              ? "Captured SQLite databases changed while stopping the predecessor Gateway before maintenance custody; continuing Doctor with current state, but automatic database restoration is unavailable for this update."
              : "Databases changed after the updater captured them; continuing Doctor with current state, but automatic database restoration is unavailable for this update.",
          );
        }
        bindRebuiltIndexes(observation);
      }
    },
    async settle() {
      let generations: UpdateDatabaseGenerations | undefined;
      let observation: Awaited<ReturnType<typeof read>>;
      let cleanScans: ReturnType<typeof historicalScans.settle>;
      try {
        observation = await read();
        generations = observation?.committed;
      } finally {
        cleanScans = historicalScans.settle(generations);
      }
      if (generations && expectedGenerations) {
        for (const [pathname, generation] of Object.entries(generations)) {
          if (openedSqlitePaths.has(pathname)) {
            expectedGenerations[pathname] = generation;
          }
        }
        acceptNoWriteTransitions(observation!);
        unchanged &&= isDeepStrictEqual(generations, expectedGenerations);
        receipt = {
          unchanged,
          fromGenerations,
          generations: physical ? observation!.physical : generations,
          ...(cleanScans.length ? { historicalScans: cleanScans } : {}),
        };
      }
    },
  };
}

export function captureUpdateDoctorConfigWrites<T>(
  configPath: string,
  run: (capture: DoctorConfigCapture) => Promise<T>,
  authority?: UpdateDoctorWriteAuthority,
): Promise<T> {
  return runWithUpdateDoctorConfigCapture(
    { path: path.resolve(configPath), hash: "unchanged", configChanges: [] },
    run,
    authority,
  );
}

export function recordUpdateDoctorDeferredInspectionChecks(
  checkIds: string[],
): string[] | undefined {
  const capture = getUpdateDoctorConfigCapture();
  if (!capture) {
    return undefined;
  }
  return (capture.deferredInspectionCheckIds = UpdateDoctorDeferredInspectionCheckIdsSchema.parse([
    ...new Set([...(capture.deferredInspectionCheckIds ?? []), ...checkIds]),
  ]));
}

export function createUpdatePostInstallDoctorResultPath(
  options?: Pick<ResolvePreferredOpenClawTmpDirOptions, "tmpdir">,
): string {
  return path.join(
    resolvePreferredOpenClawTmpDir(options),
    `openclaw-update-doctor-${process.pid}-${randomUUID()}.json`,
  );
}

function resolveSafeUpdatePostInstallDoctorResultPath(
  resultPath: string,
  options?: Pick<ResolvePreferredOpenClawTmpDirOptions, "tmpdir">,
): string {
  const tempRoot = path.resolve(resolvePreferredOpenClawTmpDir(options));
  const resolvedPath = path.resolve(resultPath);
  if (
    path.dirname(resolvedPath) !== tempRoot ||
    !UPDATE_POST_INSTALL_DOCTOR_RESULT_FILENAME_RE.test(path.basename(resolvedPath))
  ) {
    throw new Error("Unsafe post-install doctor result path");
  }
  return resolvedPath;
}

export function createDeferredConfiguredPluginRepairDoctorResult(
  details: readonly string[],
): UpdatePostInstallDoctorResult {
  return {
    status: "advisory",
    advisory: {
      ...PACKAGE_POST_INSTALL_DOCTOR_ADVISORY,
      reason: "deferred-configured-plugin-repair",
      details: details.filter((line) => line.trim()),
    },
  };
}

export async function writeUpdatePostInstallDoctorResult(params: {
  resultPath: string;
  result: UpdatePostInstallDoctorResult;
}): Promise<void> {
  const result = normalizeUpdatePostInstallDoctorResult(params.result);
  if (params.resultPath === "-") {
    const { defaultRuntime } = await import("../runtime.js");
    defaultRuntime.writeStdout(
      `${UPDATE_POST_INSTALL_DOCTOR_RESULT_PATH_ENV}=${JSON.stringify(result)}`,
    );
    return;
  }
  const resultPath = resolveSafeUpdatePostInstallDoctorResultPath(params.resultPath);
  await fs.writeFile(resultPath, `${JSON.stringify(result)}\n`, {
    encoding: "utf8",
    mode: 0o600,
    flag: "wx",
  });
}

export async function consumeUpdatePostInstallDoctorResult(
  resultPath: string,
  options?: Pick<ResolvePreferredOpenClawTmpDirOptions, "tmpdir">,
): Promise<UpdatePostInstallDoctorResult | null> {
  let safeResultPath: string;
  try {
    safeResultPath = resolveSafeUpdatePostInstallDoctorResultPath(resultPath, options);
  } catch {
    return null;
  }
  try {
    const raw = await fs.readFile(safeResultPath, "utf8");
    return parseUpdatePostInstallDoctorResult(JSON.parse(raw));
  } catch {
    return null;
  } finally {
    await fs.rm(safeResultPath, { force: true }).catch(() => {});
  }
}

function parseUpdatePostInstallDoctorResult(value: unknown): UpdatePostInstallDoctorResult | null {
  const parsed = UpdatePostInstallDoctorResultSchema.safeParse(value);
  return parsed.success ? normalizeUpdatePostInstallDoctorResult(parsed.data) : null;
}

function normalizeUpdatePostInstallDoctorResult({
  warnings,
  failureFacts,
  ...result
}: UpdatePostInstallDoctorResult): UpdatePostInstallDoctorResult {
  const normalizedWarnings = normalizeUpdatePostInstallDoctorWarnings(warnings ?? []);
  const facts = normalizeUpdateFailureFacts(failureFacts ?? []);
  return {
    ...result,
    ...(normalizedWarnings.length ? { warnings: normalizedWarnings } : {}),
    ...(facts.length ? { failureFacts: facts } : {}),
  };
}

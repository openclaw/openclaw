// Physical runtime publication remains part of the managed-service maintenance boundary.
import type { Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import {
  discoverManagedGatewayBindings,
  readManagedGatewayBindingState,
} from "../../daemon/managed-gateway-bindings.js";
import { resolveTaskName } from "../../daemon/schtasks-layout.js";
import {
  isScheduledTaskDefinitelyNotRunning,
  readWindowsStartupFallbackRuntimeForUpdate,
} from "../../daemon/schtasks-runtime.js";
import { ServiceInspectionError } from "../../daemon/service-inspection-error.js";
import {
  gatewayServiceCommandOverlapsPhysicalInstallation,
  summarizeGatewayServiceLayout,
} from "../../daemon/service-layout.js";
import { withGatewayServiceOperationLock } from "../../daemon/service-operation-lock.js";
import { isGatewayServiceStateLive } from "../../daemon/service-runtime.js";
import type { GatewayServiceState } from "../../daemon/service-types.js";
import { assertGatewayServiceUpdateCurrent } from "../../daemon/service-update-authority.js";
import { readGatewayServiceState, resolveGatewayService } from "../../daemon/service.js";
import { readSystemdServiceCommandLocation } from "../../daemon/systemd-service-files.js";
import { ignoreMissingPath } from "../../infra/errno.js";
import { readActiveGatewayLockIdentity } from "../../infra/gateway-lock.js";
import { acquireGatewayStateOwner } from "../../infra/gateway-state-owner.js";
import { isPathInside } from "../../infra/path-guards.js";
import { probePortUsage } from "../../infra/ports-probe.js";
import { withRuntimePublicationExclusion } from "../../infra/runtime-publication-exclusion.js";
import { throwSqliteLifecycleErrors } from "../../infra/sqlite-lifecycle-errors.js";
import { hasCommandProcessCleanupError } from "../../process/exec-result.js";
import {
  createOpenClawDatabaseMaintenanceScope,
  type OpenClawDatabaseMaintenanceScope,
} from "../../state/openclaw-state-db-async-lifecycle.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { formatCliCommand } from "../command-format.js";
import { UpdatePreMutationError } from "./shared.js";
import {
  observedSystemdManagerUid,
  resolveUpdatedGatewayRestartPort,
} from "./update-command-service-plan.js";
import { assertManagedGatewayArtifactPublication } from "./update-command-service-revalidation.js";

export async function isManagedGatewayServiceOffline(state: GatewayServiceState): Promise<boolean> {
  // Loaded LaunchAgents can respawn even while disabled. Windows needs the live
  // numeric task state; enabled systemd units may be manually stopped.
  return (
    state.runtime?.status === "stopped" &&
    (process.platform === "darwin"
      ? state.loadState.status === "not-loaded"
      : process.platform === "win32"
        ? isScheduledTaskDefinitelyNotRunning(resolveTaskName(state.env)) ||
          (await readWindowsStartupFallbackRuntimeForUpdate(state.env).catch(() => null))
            ?.status === "stopped"
        : process.platform === "linux")
  );
}

type RuntimeArtifactPublicationParams = {
  root: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  assertCurrent: () => void;
  outputPaths?: readonly string[];
};

/** The unlocked inspection turned out to be service-affecting; only the lifecycle lock may run it. */
class GatewayServicePublicationRequiresOperationLock extends Error {}

/** Physical relevance decides whether a rebuild must queue behind the profile's
 * machine-wide service lifecycle lock. A checkout the installed Gateway does not
 * resolve inside cannot change what that Gateway runs, and uncertain facts keep the
 * lock. A definitively absent service is not evidence of independence: such a
 * publication still takes exclusive custody of the profile's state database, which
 * is exactly what the profile lock serializes, so it keeps queueing. */
async function gatewayServicePublicationMayAffectService(
  params: RuntimeArtifactPublicationParams,
): Promise<boolean> {
  try {
    if (process.platform === "linux") {
      // Loaded artifact locations only: an isolated source build must decide physical
      // relevance without reading the installed service's protected environment.
      const location = await readSystemdServiceCommandLocation(params.env);
      return location.kind === "not-loaded"
        ? true
        : (await gatewayServiceCommandOverlapsPhysicalInstallation(
            params.root,
            location.command,
          )) !== false;
    }
    const state = await readGatewayServiceState(resolveGatewayService(), {
      env: params.env,
      requireEffective: true,
      requireLoadedCommand: true,
      timeoutMs: params.timeoutMs,
    });
    // Only a positively disjoint installation proves this publication independent.
    return state.command
      ? (await gatewayServiceCommandOverlapsPhysicalInstallation(params.root, state.command)) !==
          false
      : true;
  } catch {
    return true;
  }
}

/** Changed runtime artifacts require an offline physical target, not logical
 * ownership of a deployment's current/releases namespace. No service is stopped here. */
export async function withGatewayRuntimeArtifactPublication<T>(
  params: RuntimeArtifactPublicationParams,
  publish: (assertPublicationCurrent: () => Promise<void>) => Promise<T>,
): Promise<T> {
  const assertCaller = params.assertCurrent;
  assertCaller();
  const runPublication = async (
    assertNative: () => void,
    requireServiceIrrelevance: boolean,
  ): Promise<T> => {
    let processOwner: ReturnType<typeof acquireGatewayStateOwner> | undefined;
    let maintenance: OpenClawDatabaseMaintenanceScope | undefined;
    const assertCurrent = () => {
      assertCaller();
      assertNative();
      processOwner?.assertCurrent();
    };
    const refuse = (cause?: unknown): never => {
      const inspectionDetail =
        cause instanceof ServiceInspectionError && cause.reason === "windows-task-inspection-failed"
          ? `${cause.message} `
          : "";
      throw new UpdatePreMutationError(
        "runtime-artifact-publication",
        `${inspectionDetail}Runtime artifacts must be republished (this update changed them or they were already stale), but the affected Gateway is running or its offline state could not be verified. Run \`${formatCliCommand("openclaw gateway status --deep", params.env)}\`, stop the affected Gateway with \`${formatCliCommand("openclaw gateway stop --force", params.env)}\`, and retry the original command.`,
        { cause },
      );
    };
    const inspectionFailed = (error: unknown): never => {
      assertCurrent();
      if (error instanceof UpdatePreMutationError) {
        throw error;
      }
      return refuse(error);
    };
    const service = resolveGatewayService();
    type PathIdentity = { real: string; stat?: Stats };
    const identity = async (file: string) => {
      const real = await fs.realpath(file);
      assertCurrent();
      const stat = await fs.stat(file);
      assertCurrent();
      return { real, stat };
    };
    const outputIdentity = async (file: string): Promise<PathIdentity> => {
      try {
        return await identity(file);
      } catch (error) {
        assertCurrent();
        ignoreMissingPath(error);
        // Missing descendants retain their existing ancestor's physical namespace;
        // a dangling symlink cannot attest a disjoint publication destination.
        const present = await fs.lstat(file).catch(ignoreMissingPath);
        assertCurrent();
        if (present) {
          throw error;
        }
        const parent = await outputIdentity(path.dirname(file));
        assertCurrent();
        return { real: path.join(parent.real, path.basename(file)) };
      }
    };
    const same = (a: PathIdentity, b: PathIdentity) =>
      a.real === b.real ||
      Boolean(a.stat && b.stat && a.stat.dev === b.stat.dev && a.stat.ino === b.stat.ino);
    const outputPaths = params.outputPaths ?? [
      "dist-runtime",
      path.join("dist", "extensions", "node_modules", "openclaw"),
    ];
    const parentPaths = new Set([""]);
    for (const output of outputPaths) {
      for (let parent = path.dirname(output); parent !== "."; parent = path.dirname(parent)) {
        if (!outputPaths.some((replaced) => isPathInside(replaced, parent))) {
          parentPaths.add(parent);
        }
      }
    }
    const readInspection = async () => {
      assertCurrent();
      // Parents are stable across publication; output roots themselves are renamed.
      // Record missing descendants too, so creating them cannot redirect a later effect.
      const parents = await Promise.all(
        [...parentPaths].map((relative) =>
          relative ? outputIdentity(path.join(params.root, relative)) : identity(params.root),
        ),
      );
      assertCurrent();
      if (parents.some((parent) => parent.stat && !parent.stat.isDirectory())) {
        refuse();
      }
      const target = parents[0]!;
      const destinations = await Promise.all(
        outputPaths.map((output) => outputIdentity(path.join(params.root, output))),
      );
      assertCurrent();
      const inspectServing = async (command: GatewayServiceState["command"]) => {
        const layout = await summarizeGatewayServiceLayout(command);
        assertCurrent();
        if (!layout?.packageRootReal || !layout.entrypointReal) {
          return undefined;
        }
        const [installed, entrypoint] = await Promise.all([
          identity(layout.packageRootReal),
          outputIdentity(layout.entrypointReal),
        ]);
        assertCurrent();
        const servingOutputs = await Promise.all(
          outputPaths.map((output) => outputIdentity(path.join(installed.real, output))),
        );
        assertCurrent();
        const disjoint =
          !same(target, installed) &&
          !destinations.some(
            (destination) =>
              same(destination, installed) ||
              isPathInside(destination.real, entrypoint.real) ||
              servingOutputs.some(
                (output) =>
                  same(destination, output) ||
                  isPathInside(destination.real, output.real) ||
                  isPathInside(output.real, destination.real),
              ),
          );
        return { serving: { root: installed, entrypoint }, disjoint };
      };
      let linuxBindingsVerified = false;
      let linuxInspectionError: unknown;
      if (process.platform === "linux") {
        // Discover both managers: an unloaded user unit cannot hide a live system unit.
        // Artifact separation needs loaded commands, not service credentials.
        const serving = await (async () => {
          const bindings = await discoverManagedGatewayBindings(params.env, {
            requireComplete: true,
            includeInvoking: true,
          });
          assertCurrent();
          let observedServing: Awaited<ReturnType<typeof inspectServing>>;
          let allDisjoint = true;
          for (const binding of bindings) {
            const location = await readSystemdServiceCommandLocation(
              binding.env,
              binding.systemdReadTarget,
            ).catch((error: unknown) => {
              if (hasCommandProcessCleanupError(error)) {
                throw error;
              }
              return undefined;
            });
            assertCurrent();
            if (location?.kind === "not-loaded") {
              continue;
            }
            const located = location ? await inspectServing(location.command) : undefined;
            if (located?.disjoint && located.serving.entrypoint.stat) {
              observedServing ??= located;
              continue;
            }
            // A risky sibling must prove its own safety; the invoking service's
            // readable environment cannot replace this exact manager observation.
            const boundState = await readManagedGatewayBindingState(binding, {
              timeoutMs: params.timeoutMs,
            });
            assertCurrent();
            const inspected = await inspectServing(boundState.command);
            const absent =
              !boundState.command &&
              !boundState.installed &&
              boundState.loadState.status === "not-loaded" &&
              boundState.runtime?.missingUnit === true;
            if (
              (!inspected && !absent) ||
              (inspected && !inspected.serving.entrypoint.stat) ||
              (!inspected?.disjoint &&
                (isGatewayServiceStateLive(boundState) ||
                  (!absent &&
                    (boundState.loadState.status === "unknown" ||
                      observedSystemdManagerUid(boundState) === undefined ||
                      !(await isManagedGatewayServiceOffline(boundState))))))
            ) {
              refuse();
            }
            allDisjoint &&= inspected?.disjoint === true;
            observedServing ??= inspected;
          }
          linuxBindingsVerified = true;
          return allDisjoint ? observedServing?.serving : undefined;
        })().catch((error: unknown) => {
          if (hasCommandProcessCleanupError(error) || error instanceof UpdatePreMutationError) {
            throw error;
          }
          linuxInspectionError = error;
          return undefined;
        });
        assertCurrent();
        if (serving) {
          return { disjoint: true as const, serving, root: target.real, destinations };
        }
      }
      const state = await readGatewayServiceState(service, {
        env: params.env,
        requireEffective: true,
        requireLoadedCommand: true,
        timeoutMs: params.timeoutMs,
      });
      assertCurrent();
      // Only the native owner's proven non-systemd host can supersede an
      // incomplete inventory; ordinary invoking-service absence proves no sibling safe.
      if (
        linuxInspectionError &&
        !(
          state.inspectionReason === "service-manager-unavailable" &&
          state.runtime?.missingUnit === true
        )
      ) {
        refuse(linuxInspectionError);
      }
      const database = await outputIdentity(resolveOpenClawStateSqlitePath(state.env));
      assertCurrent();
      const inspected = await inspectServing(state.command);
      const serving = inspected?.serving;
      const disjoint = inspected?.disjoint ?? false;
      const absent =
        !state.command &&
        !state.installed &&
        state.loadState.status === "not-loaded" &&
        state.runtime?.missingUnit === true;
      if (!inspected && !absent) {
        refuse();
      }
      if (
        !disjoint &&
        (state.running ||
          (!absent &&
            (state.loadState.status === "unknown" ||
              (process.platform === "linux" && observedSystemdManagerUid(state) === undefined) ||
              !(await isManagedGatewayServiceOffline(state)))))
      ) {
        refuse();
      }
      assertCurrent();
      if (!disjoint) {
        const activeLock = await readActiveGatewayLockIdentity({
          env: state.env,
          requireInspection: true,
        });
        assertCurrent();
        if (activeLock) {
          refuse();
        }
        const port = await resolveUpdatedGatewayRestartPort({
          serviceEnv: state.env,
          serviceCommand: state.command,
        });
        assertCurrent();
        const usage = await probePortUsage(port);
        assertCurrent();
        if (usage !== "free") {
          refuse();
        }
      }
      if (!linuxBindingsVerified) {
        await assertManagedGatewayArtifactPublication({
          roots: [params.root],
          env: params.env,
          timeoutMs: params.timeoutMs,
          assertCurrent,
          updateInstallKind: "git",
          shouldRestart: false,
          inspectOverlap: async (_root, command) => {
            const consumer = await inspectServing(command);
            return consumer ? !consumer.disjoint : null;
          },
        });
      }
      return { disjoint, absent, database, serving, root: target.real, destinations };
    };
    const inspect = () => readInspection().catch(inspectionFailed);
    const before = await inspect();
    assertCurrent();
    if (requireServiceIrrelevance && !before.disjoint) {
      // Inspection replaced the probe's facts: this publication can reach the
      // installed Gateway — or cannot prove it does not — so it re-runs under the
      // service lifecycle lock. Shared state-database custody stays serialized here
      // too, since only a disjoint publication skips that acquisition.
      throw new GatewayServicePublicationRequiresOperationLock();
    }
    if (before.serving && !before.serving.entrypoint.stat) {
      refuse();
    }
    const assertPublicationCurrent = async () => {
      // Pin write destinations, but let current service facts replace older observations.
      const current = await inspect();
      if (
        current.root !== before.root ||
        current.destinations.some((entry, index) => entry.real !== before.destinations[index]!.real)
      ) {
        refuse();
      }
      assertCurrent();
    };
    const publicationFailures: unknown[] = [];
    let publicationResult!: T;
    try {
      try {
        assertCurrent();
        if (!before.disjoint) {
          const owner = acquireGatewayStateOwner({ databasePath: before.database.real });
          processOwner = owner;
          maintenance = createOpenClawDatabaseMaintenanceScope({
            schemaMaintenance: true,
            assertOwnerCurrent: () => {
              assertNative();
              owner.assertCurrent();
            },
            assertDatabaseAccess: owner.assertDatabaseAccess,
          });
        }
      } catch (error) {
        inspectionFailed(error);
      }
      const publishOwned = async () => {
        try {
          await assertPublicationCurrent();
          assertCurrent();
        } catch (error) {
          inspectionFailed(error);
        }
        // The publisher joins its rollback before settling, keeping both exclusions held.
        const result = await publish(assertPublicationCurrent);
        assertCurrent();
        return result;
      };
      publicationResult = await (maintenance ? maintenance.run(publishOwned) : publishOwned());
    } catch (error) {
      publicationFailures.push(error);
    }
    for (const close of [() => maintenance?.close(), () => processOwner?.release()]) {
      try {
        await close();
      } catch (error) {
        if (!publicationFailures.includes(error)) {
          publicationFailures.push(error);
        }
      }
    }
    throwSqliteLifecycleErrors(
      publicationFailures,
      "Runtime publication and maintenance cleanup failed.",
    );
    return publicationResult;
  };
  if (!(await gatewayServicePublicationMayAffectService(params))) {
    // Independent checkouts sharing one profile must not serialize their builds
    // behind a lock keyed on the profile's service identity. The checkout's own
    // publication exclusion still covers this writer interval, so a service
    // retarget or start aimed at these outputs waits instead of consuming them.
    try {
      return await withRuntimePublicationExclusion(
        params.root,
        () =>
          runPublication(() => {
            assertGatewayServiceUpdateCurrent();
          }, true),
        params.outputPaths,
      );
    } catch (error) {
      if (!(error instanceof GatewayServicePublicationRequiresOperationLock)) {
        throw error;
      }
    }
  }
  // Lock ordering is profile lifecycle lock, then checkout publication exclusion;
  // service mutations take them in the same order.
  return await withGatewayServiceOperationLock(params.env, (assertNative) =>
    withRuntimePublicationExclusion(
      params.root,
      () => runPublication(assertNative, false),
      params.outputPaths,
    ),
  );
}

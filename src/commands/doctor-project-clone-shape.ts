import fs from "node:fs/promises";
import path from "node:path";
import { note } from "../../packages/terminal-core/src/note.js";
import { formatRecoveryCommand } from "../cli/command-format.js";
import type { OpenClawConfig } from "../config/config.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import type { HealthFinding } from "../flows/health-checks.js";
import {
  ProjectCheckoutBusyError,
  withProjectCheckoutLifecycle,
} from "../projects/project-checkout.js";
import { ProjectCloneError, unshallowProjectCheckout } from "../projects/project-clone-runtime.js";
import { listProjectRegistry } from "../projects/project-registry.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import type { OpenClawStateAsyncLeaseContext } from "../state/openclaw-state-lease.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { decideDoctorPendingFromLiveStores } from "./doctor-live-store-pending.js";
import type { DoctorMaintenancePending } from "./doctor-maintenance-pending.js";

const CHECK_ID = "core/doctor/project-clone-shape";

type CloneShapeOptions = { repair?: boolean; env?: NodeJS.ProcessEnv };

async function isShallowProjectCheckout(repoRoot: string): Promise<boolean> {
  return (await fs.readdir(path.join(repoRoot, ".git"))).includes("shallow");
}

async function listClonedProjects(cfg: OpenClawConfig, env: NodeJS.ProcessEnv) {
  return (await listProjectRegistry(cfg, { env })).filter((project) => project.source === "cloned");
}

export async function checkProjectCloneShapePending(
  cfg: OpenClawConfig,
  options: CloneShapeOptions = {},
): Promise<DoctorMaintenancePending> {
  if (!options.repair) {
    return "none";
  }
  const env = options.env ?? process.env;
  return decideDoctorPendingFromLiveStores([resolveOpenClawStateSqlitePath(env)], async () => {
    for (const project of await listClonedProjects(cfg, env)) {
      if (await isShallowProjectCheckout(project.repoRoot)) {
        return "work";
      }
    }
    return "none";
  });
}

export async function collectProjectCloneShapeHealthFindings(
  cfg: OpenClawConfig,
  options: CloneShapeOptions = {},
): Promise<readonly HealthFinding[]> {
  const env = options.env ?? process.env;
  const findings: HealthFinding[] = [];
  const report = (finding: Omit<HealthFinding, "checkId">) =>
    findings.push({
      checkId: CHECK_ID,
      category: "recommended",
      docsUrl: "https://docs.openclaw.ai/cli/doctor/checks",
      ...finding,
    });
  let projects;
  try {
    projects = await listClonedProjects(cfg, env);
  } catch {
    report({
      severity: "warning",
      category: "fix-now",
      message: "Skipped project clone inspection: the project registry is unreadable.",
      fixHint: `Restore access to the project registry and rerun ${formatRecoveryCommand("openclaw doctor", env)}.`,
    });
    return findings;
  }
  for (const project of projects) {
    const label = `Project clone ${project.displayName} (${project.id})`;
    let fetching = false;
    try {
      const inspect = async (lease?: OpenClawStateAsyncLeaseContext) => {
        const gitDir = path.join(project.repoRoot, ".git");
        if (!(await isShallowProjectCheckout(project.repoRoot))) {
          return;
        }
        const packs = (await fs.readdir(path.join(gitDir, "objects", "pack"))).filter((name) =>
          name.endsWith(".pack"),
        ).length;
        const followUp =
          packs >= 1_000
            ? ` ${packs} packs: ask the operator to run a separate bounded repack under the project checkout lifecycle lease; Doctor does not repack.`
            : "";
        if (lease) {
          if (!project.originUrl) {
            report({
              severity: "warning",
              path: project.repoRoot,
              message: `${label}: repair skipped; the registry has no recorded repository URL. Restore the project registration before retrying.`,
            });
            return;
          }
          fetching = true;
          await unshallowProjectCheckout(
            { target: project.repoRoot, url: project.originUrl },
            {
              env,
              timeoutMs: resolveTimeoutMs(
                "commands.doctor-project-clone-shape.inspect",
                30 * 60_000,
              ),
              signal: lease.signal,
              assertCurrent: () => lease.assertCurrent(),
              startRun: async <T>(run: () => T): Promise<Awaited<T>> => {
                await lease.assertOwned();
                lease.assertCurrent();
                return await run();
              },
            },
          );
          const stillShallow = (await fs.readdir(gitDir)).includes("shallow");
          report({
            severity: stillShallow ? "warning" : "info",
            path: project.repoRoot,
            message: stillShallow
              ? `${label}: still shallow; origin may not have complete history. Restore access to a full-history origin and rerun ${formatRecoveryCommand("openclaw doctor --fix", env)}.${followUp}`
              : `${label}: unshallowed; blob filtering and existing objects retained.${followUp}`,
          });
        } else {
          report({
            severity: "warning",
            path: project.repoRoot,
            message: `${label}: shallow history can cause repeated downloads in partial clones.${followUp}`,
            fixHint: `Run ${formatRecoveryCommand("openclaw doctor --fix", env)} to fetch full history while retaining blob:none.`,
          });
        }
      };
      if (options.repair) {
        await withProjectCheckoutLifecycle(
          project.repoRoot,
          { context: captureOpenClawStateWorkerContext({ env }), waitMs: 0 },
          inspect,
        );
      } else {
        await inspect();
      }
    } catch (error) {
      report({
        severity: "warning",
        category: "fix-now",
        path: project.repoRoot,
        message:
          error instanceof ProjectCheckoutBusyError
            ? `${label}: busy; skipped. Rerun ${formatRecoveryCommand("openclaw doctor --fix", env)} when checkout work finishes.`
            : fetching && error instanceof ProjectCloneError && error.failure === "auth_required"
              ? `${label}: unshallow requires repository authentication. Doctor has no admitted Control UI/Gateway credential and does not prompt or use checkout credential helpers. Ask the operator to run an approved authenticated unshallow under the project checkout lifecycle lease.`
              : fetching
                ? `${label}: unshallow failed or timed out. Check origin access, network, and disk space, then rerun ${formatRecoveryCommand("openclaw doctor --fix", env)}.`
                : `${label}: skipped; repository is missing or unreadable. Check the clone path and permissions.`,
      });
    }
  }
  return findings;
}

export async function noteProjectCloneShape(
  cfg: OpenClawConfig,
  options: CloneShapeOptions = {},
): Promise<void> {
  for (const finding of await collectProjectCloneShapeHealthFindings(cfg, options)) {
    note(
      [finding.message, finding.path, finding.fixHint].filter(Boolean).join("\n"),
      "Project clones",
    );
  }
}

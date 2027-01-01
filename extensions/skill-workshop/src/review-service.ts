import { randomUUID } from "node:crypto";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import type { OpenClawPluginApi, PluginServiceSchedulerV1 } from "openclaw/plugin-sdk/plugin-entry";
import {
  hasActiveSessionRuns,
  listWorkshopChanges,
} from "openclaw/plugin-sdk/skill-workshop-host-runtime";
import { noteUnusedArchiveTurn } from "./cleanup-baseline.js";
import { resolveSkillWorkshopConfig } from "./config.js";
import {
  createSkillExperienceReviewScheduler,
  type SkillExperienceReviewParams,
} from "./experience-review-scheduler.js";
import { getWorkshopRuntime, readWorkshopRuntimeConfig, workshopLog } from "./runtime.js";

const MAINTENANCE_INTERVAL_MS = 24 * 60 * 60_000;
const lastMaintenanceByAgent = new Map<string, number>();
let serviceScheduler: PluginServiceSchedulerV1 | undefined;

const defaultScheduler = createSkillExperienceReviewScheduler({
  isSystemActive: hasActiveSessionRuns,
  setTimer: (delayMs, run) => {
    if (!serviceScheduler) {
      workshopLog().debug("experience review skipped: reason=service-stopped");
      return () => {};
    }
    const job = serviceScheduler.schedule({ id: randomUUID(), delayMs, run });
    return () => job.cancel();
  },
  runReview: async (candidate, signal) => {
    const { runSkillExperienceReview } = await import("./experience-review.js");
    await runSkillExperienceReview(candidate, { abortSignal: signal });
  },
});

function scheduleSkillExperienceReview(
  params: Omit<SkillExperienceReviewParams, "workshopMutated">,
): void {
  const runId = params.ctx.runId?.trim();
  if (resolveSkillWorkshopConfig(params.config).autonomous.mode === "off" || !runId) {
    defaultScheduler.schedule(params);
    return;
  }
  void listWorkshopChanges(params.ctx.agentId, { runId, limit: 1 })
    .then((changes) =>
      defaultScheduler.schedule({ ...params, workshopMutated: changes.length > 0 }),
    )
    .catch((error: unknown) => {
      workshopLog().warn(`skill experience review scheduling failed: ${formatErrorMessage(error)}`);
    });
}

function stopSkillExperienceReview(params: {
  sessions: readonly { agentId?: string; sessionKey?: string }[];
  runIds: Iterable<string>;
}): void {
  for (const session of params.sessions) {
    if (!session.agentId || !session.sessionKey) {
      continue;
    }
    try {
      defaultScheduler.cancelSession({
        agentId: session.agentId,
        sessionKey: session.sessionKey,
      });
    } catch (error) {
      workshopLog().warn(
        `skill experience review cancellation failed: ${formatErrorMessage(error)}`,
      );
    }
  }
  try {
    defaultScheduler.suppressRuns(params.runIds);
  } catch (error) {
    workshopLog().warn(`skill experience review suppression failed: ${formatErrorMessage(error)}`);
  }
}

function scheduleDailyWorkshopMaintenance(config: OpenClawConfig, agentId: string): void {
  const mode = resolveSkillWorkshopConfig(config).autonomous.mode;
  const smartDecayEnabled = config.agents?.defaults?.experimental?.skillWorkshopDecay === true;
  if (mode === "off" || (mode !== "auto" && !smartDecayEnabled)) {
    return;
  }
  const scheduler = serviceScheduler;
  if (!scheduler) {
    workshopLog().debug("workshop maintenance skipped: reason=service-stopped");
    return;
  }
  const nowMs = Date.now();
  const lastMs = lastMaintenanceByAgent.get(agentId);
  if (lastMs !== undefined && nowMs - lastMs < MAINTENANCE_INTERVAL_MS) {
    return;
  }
  lastMaintenanceByAgent.set(agentId, nowMs);
  scheduler.schedule({
    id: `maintenance:${agentId}`,
    delayMs: 0,
    run: () => runDailyWorkshopMaintenance(config, agentId, nowMs, scheduler.signal),
  });
}

async function runDailyWorkshopMaintenance(
  config: OpenClawConfig,
  agentId: string,
  nowMs: number,
  abortSignal: AbortSignal,
): Promise<void> {
  try {
    const runtime = getWorkshopRuntime();
    const { isSkillWorkshopDeniedForAgent } = await import("./tool-policy-diagnostic.js");
    if (
      await isSkillWorkshopDeniedForAgent(
        (params) => runtime.agent.explainToolAvailability(params),
        config,
        agentId,
      )
    ) {
      return;
    }
    const { runWorkshopDecayPass } = await import("./unused-archive.js");
    const { archived, pruned } = await runWorkshopDecayPass(config, agentId, nowMs).catch(
      (error: unknown) => {
        workshopLog().warn(`unused skill archive failed: ${formatErrorMessage(error)}`);
        return { archived: [], pruned: [] };
      },
    );
    if (archived.length > 0) {
      workshopLog().info(
        `archived ${archived.length} unused learned skill(s) for ${agentId}: ${archived.map((change) => change.skillName).join(", ")}`,
      );
    }
    if (pruned.length > 0) {
      workshopLog().info(
        `pruned ${pruned.length} expired archived learned skill(s) for ${agentId}: ${pruned.join(", ")}`,
      );
    }
    if (abortSignal.aborted) {
      return;
    }
    if (resolveSkillWorkshopConfig(readWorkshopRuntimeConfig()).autonomous.mode !== "auto") {
      return;
    }
    const { runWorkshopSkillDiet } = await import("./skill-diet.js");
    const dieted = await runWorkshopSkillDiet({ config, agentId, nowMs, abortSignal });
    if (dieted) {
      workshopLog().info(
        `dieted learned skill ${dieted.skillName} for ${agentId}: ${dieted.summary}`,
      );
    }
  } catch (error) {
    workshopLog().warn(`workshop maintenance failed: ${formatErrorMessage(error)}`);
  }
}

export function registerSkillWorkshopReview(api: OpenClawPluginApi): void {
  api.registerService({
    apiVersion: 2,
    id: "skill-workshop-maintenance",
    start: (ctx) => {
      serviceScheduler = ctx.scheduler;
    },
    stop: (ctx) => {
      if (serviceScheduler === ctx.scheduler) {
        serviceScheduler = undefined;
      }
    },
  });
  api.on("agent_end", async (event, ctx) => {
    const agentId = ctx.agentId;
    if (!agentId) {
      return;
    }
    try {
      const turnNote = event.success === false ? { ...ctx, countTurn: false } : ctx;
      await noteUnusedArchiveTurn(agentId, turnNote).catch((error: unknown) => {
        workshopLog().warn(`unused skill archive turn note failed: ${formatErrorMessage(error)}`);
      });
      const config = readWorkshopRuntimeConfig();
      scheduleDailyWorkshopMaintenance(config, agentId);
      const { completedTurn, sessionKey } = ctx;
      if (!completedTurn || !sessionKey) {
        return;
      }
      scheduleSkillExperienceReview({
        event,
        ctx: { ...ctx, agentId },
        config,
        source: { agentId, sessionKey, ...completedTurn },
      });
    } catch (error) {
      workshopLog().warn(`agent end side effect failed: ${String(error)}`);
    }
  });
  api.on("run_stopped", (event) => {
    stopSkillExperienceReview({ sessions: event.sessions, runIds: event.runIds });
  });
}

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { SKILL_RESOURCE_PROTOCOL_FEATURE } from "../../../packages/gateway-protocol/src/schema/skill-resources.js";
import * as approvalsSocket from "../../infra/exec-approvals-socket.js";
import { NODE_WORKER_SUPERVISOR_LAUNCH_COMMAND } from "../../infra/node-commands.js";
import { createSyntheticSourceInfo, type Skill } from "../../skills/loading/skill-contract.js";
import { formatSkillsForPromptBounded } from "../../skills/loading/skill-prompt-limits.js";
import * as resources from "../../skills/runtime/resources.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import * as descriptor from "../../worker/launch-descriptor.js";
import * as identityToken from "../agent-runtime-identity-token.js";
import { buildNodeInvokeRequest } from "../node-invoke-request.js";
import { NodeRegistry } from "../node-registry.js";
import { makeClient, registerNodeSession } from "../node-registry.test-helpers.js";
import * as nodeLaunch from "./node-launch-adapter.js";
import { WorkerRunnerCapacityError } from "./tunnel-contract.js";
import * as toolAuthority from "./worker-tool-authority.js";
import {
  createLauncher,
  runIdentity,
  localResult,
} from "./worker-turn-launcher-flow.test-support.js";
import * as fx from "./worker-turn-launcher.test-support.js";
import * as payload from "./worker-turn-payload.js";
import * as prompt from "./worker-turn-prompt.js";

// Replay the real Gateway launcher with filesystem skills and SQLite placement/transcript owners.
// Stop at the registry's encoded frame: no provider call, remote worker or live Gateway state.
// OPENCLAW_LAUNCH_REPLAYS=12 pnpm test <this file> --maxWorkers=1
const samples: Record<string, number>[] = [];
const repetitions = Number(process.env.OPENCLAW_LAUNCH_REPLAYS ?? 1);
let skills: Skill[];
let profiler: import("node:inspector/promises").Session | undefined;

beforeAll(async () => {
  if (process.env.OPENCLAW_LAUNCH_CPU_PROFILE) {
    const { Session } = await import("node:inspector/promises");
    profiler = new Session();
    profiler.connect();
    await profiler.post("Profiler.enable");
    await profiler.post("Profiler.start");
  }
});

beforeEach(async () => {
  await fx.setupWorkerTurnLauncherTest();
  skills = [];
  for (let index = 0; index < 40; index++) {
    const name = `procedure-${index.toString().padStart(2, "0")}`;
    const baseDir = path.join(fx.root, "skills", name);
    const filePath = path.join(baseDir, "SKILL.md");
    await fs.mkdir(baseDir, { recursive: true });
    await fs.writeFile(filePath, `# ${name}\n${"Follow the project procedure.\n".repeat(200)}`);
    await fs.writeFile(
      path.join(baseDir, "reference.md"),
      "Supporting instructions.\n".repeat(100),
    );
    skills.push({
      name,
      baseDir,
      filePath,
      description: `Procedure ${index} for the selected project`,
      source: "openclaw-workspace",
      sourceInfo: createSyntheticSourceInfo(filePath, { source: "openclaw-workspace", baseDir }),
      disableModelInvocation: false,
    });
  }
  await fs.writeFile(path.join(fx.root, "AGENTS.md"), "Project instructions.\n".repeat(500));
  await fx.seedActivePlacement();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fx.cleanupWorkerTurnLauncherTest({ reuseReadWorkers: true });
});
afterAll(async () => {
  if (profiler) {
    const { profile } = await profiler.post("Profiler.stop");
    profiler.disconnect();
    await fs.writeFile(process.env.OPENCLAW_LAUNCH_CPU_PROFILE!, JSON.stringify(profile));
  }
  await closeStateDatabaseForTest();
  if (process.env.OPENCLAW_LAUNCH_REPLAYS) {
    console.log("LAUNCH_REPLAY", JSON.stringify({ load: os.loadavg(), samples }));
  }
});

it.each(Array.from({ length: repetitions }, (_, index) => index))(
  "overlaps launch preparation and delivers fresh skill bytes through frame encoding (%i)",
  async (index) => {
    const phases: Record<string, number> = {};
    const regression = !process.env.OPENCLAW_LAUNCH_REPLAYS;
    const preparation = Promise.withResolvers<void>();
    let resourcesStarted = false;
    let signingStarted = false;
    const observe =
      <T extends unknown[], R>(name: string, call: (...args: T) => Promise<R>) =>
      async (...args: T) => {
        const start = performance.now();
        try {
          return await call(...args);
        } finally {
          phases[name] = performance.now() - start;
        }
      };
    const readResources = observe("skillsMs", resources.prepareSkillResourceDelivery);
    const buildPrompt = observe("promptMs", prompt.prepareWorkerTurnPrompt);
    const resolveAuthority = observe("authorityMs", toolAuthority.resolveWorkerToolAuthority);
    const fit = observe("fitMs", payload.fitLaunchDescriptorWithRuntimeIdentity);
    const mint = observe("mintMs", identityToken.mintAgentRuntimeIdentityToken);
    const measure = nodeLaunch.measureNodeWorkerLaunchBytes;
    const parse = descriptor.parseWorkerLaunchPlan;
    const ensureSocket = approvalsSocket.ensureExecApprovalsSocket;
    vi.spyOn(approvalsSocket, "ensureExecApprovalsSocket").mockImplementation(async (...args) => {
      signingStarted = true;
      const pending = ensureSocket(...args);
      if (regression) {
        await preparation.promise;
      }
      return pending;
    });
    vi.spyOn(resources, "prepareSkillResourceDelivery").mockImplementation(async (...args) => {
      resourcesStarted = true;
      const pending = readResources(...args);
      if (regression) {
        await preparation.promise;
      }
      return pending;
    });
    vi.spyOn(prompt, "prepareWorkerTurnPrompt").mockImplementation((...args) => {
      if (regression) {
        expect(resourcesStarted, "skill delivery started before independent prompt work").toBe(
          true,
        );
        expect(signingStarted, "signing preparation started before independent prompt work").toBe(
          true,
        );
        preparation.resolve();
      }
      return buildPrompt(...args);
    });
    vi.spyOn(toolAuthority, "resolveWorkerToolAuthority").mockImplementation(resolveAuthority);
    vi.spyOn(payload, "fitLaunchDescriptorWithRuntimeIdentity").mockImplementation(fit);
    vi.spyOn(identityToken, "mintAgentRuntimeIdentityToken").mockImplementation(mint);
    vi.spyOn(nodeLaunch, "measureNodeWorkerLaunchBytes").mockImplementation((...args) => {
      const start = performance.now();
      try {
        return measure(...args);
      } finally {
        phases.measureMs = (phases.measureMs ?? 0) + performance.now() - start;
      }
    });
    vi.spyOn(descriptor, "parseWorkerLaunchPlan").mockImplementation((...args) => {
      const start = performance.now();
      try {
        return parse(...args);
      } finally {
        phases.parseMs = (phases.parseMs ?? 0) + performance.now() - start;
      }
    });
    const frames: string[] = [];
    let expectedReference = "Supporting instructions.\n".repeat(100);
    const registry = new NodeRegistry();
    registerNodeSession(registry, makeClient("connection", "fixture-node", frames));
    const tunnel = fx.createWorkerTurnTunnel({
      reconcileWorkspace: fx.reconcileUnchangedLocalWorkspace,
      launchTurn: async ({ plan, turnClaim }) => {
        const encodeStart = performance.now();
        registry.sendEvent(
          "fixture-node",
          "node.invoke.request",
          buildNodeInvokeRequest({
            id: "fixture-invoke",
            nodeId: "fixture-node",
            command: NODE_WORKER_SUPERVISOR_LAUNCH_COMMAND,
            params: {
              environmentSession: 1,
              launchId: plan.assignment.turnId,
              gatewayNamespace: "fixture-gateway",
              expectedBundleHash: plan.admission.handshake.bundleHash,
              placementGeneration: turnClaim.placementGeneration,
              descriptor: plan,
            },
            timeoutMs: 5000,
            idempotencyKey: plan.assignment.turnId,
          }),
        );
        phases.encodeMs = performance.now() - encodeStart;
        phases.activeToFrameMs = performance.now() - active;
        const cpu = process.cpuUsage(startCpu);
        phases.cpuMs = (cpu.user + cpu.system) / 1000;
        phases.skillPreparations = vi.mocked(
          resources.prepareSkillResourceDelivery,
        ).mock.calls.length;
        phases.signingPreparations = vi.mocked(
          approvalsSocket.ensureExecApprovalsSocket,
        ).mock.calls.length;
        phases.frameBytes = Buffer.byteLength(frames[0]!);
        expect(plan.assignment.skillResources?.skills).toHaveLength(40);
        expect(plan.assignment.systemPrompt).toContain("Project instructions.");
        expect(
          plan.assignment.skillResources?.skills[0]?.files.find(
            (file) => file.path === "reference.md",
          )?.content,
        ).toBe(expectedReference);
        if (regression) {
          const identity = await identityToken.verifyAgentRuntimeIdentityToken(
            plan.assignment.agentRuntimeIdentityToken,
          );
          expect(identity?.operationalRunInstance.runId).toBe(plan.assignment.runId);
        }
        throw new WorkerRunnerCapacityError();
      },
    });
    const environment = fx.attachedEnvironment();
    environment.bootstrapReceipt!.protocolFeatures.push(SKILL_RESOURCE_PROTOCOL_FEATURE);
    const provider = createLauncher({
      environments: fx.workerTurnEnvironments(tunnel, { get: () => environment }),
    });
    const input = {
      ...fx.turn(`assembly-${index}`),
      skillsSnapshot: {
        skills: skills.map(({ name }) => ({ name })),
        resolvedSkills: skills,
        prompt: formatSkillsForPromptBounded({ skills, preserveOrder: true }),
      },
    };
    const active = performance.now();
    const startCpu = process.cpuUsage();
    try {
      await expect(
        provider.executeTurn(runIdentity(input.runId), input, localResult),
      ).rejects.toBeInstanceOf(WorkerRunnerCapacityError);
      if (regression) {
        expectedReference = "Updated supporting instructions.\n";
        await fs.writeFile(path.join(skills[0]!.baseDir, "reference.md"), expectedReference);
        const next = { ...fx.turn("assembly-next"), skillsSnapshot: input.skillsSnapshot };
        await expect(
          provider.executeTurn(runIdentity(next.runId), next, localResult),
        ).rejects.toBeInstanceOf(WorkerRunnerCapacityError);
        expect(approvalsSocket.ensureExecApprovalsSocket).toHaveBeenCalledTimes(2);
        expect(resources.prepareSkillResourceDelivery).toHaveBeenCalledTimes(2);
      }
    } finally {
      preparation.resolve();
      registry.unregister("connection");
    }
    samples.push(phases);
  },
);

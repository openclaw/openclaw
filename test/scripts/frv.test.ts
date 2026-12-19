import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  continueFailed,
  createClient,
  inspectContinuation,
  inspectUnsealedPlan,
  loadPlan,
  loadPlanForCommand,
  preflightContinuation,
  watchRelease,
} from "../../scripts/frv.mjs";
import {
  planReleaseChildRerun,
  releaseChildSpec,
  releaseCompositeJobsSha256,
  releaseExecutionPlanSha256,
  validateReleaseExecutionPlanArtifact,
} from "../../scripts/full-release-validation-policy.mjs";
import { createReleaseEvidenceClient } from "../../scripts/release-ci-summary.mjs";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import {
  SHA,
  TARGET_SHA,
  SOURCE_REF,
  REPOSITORY,
  job,
  child,
  withoutChildRunIdentity,
  plan,
  executionPlanArtifact,
  runFor,
  rootRun,
} from "./frv.test-support.js";
import { sourceFact } from "./full-release-validation-state.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const emptyWaiverSource = JSON.stringify({
  schema: "openclaw.release-validation-waivers/v1",
  waivers: [],
});

function preflightMethods(
  children: ReturnType<typeof child>[],
  childRun: (entry: ReturnType<typeof child>) => Record<string, unknown>,
  options: { failFast?: boolean; childRunIdOverride?: string; ciReleaseScope?: string } = {},
) {
  const byRunId = new Map(children.map((entry) => [entry.runId, entry]));
  const parentJobs = [
    {
      conclusion: "success",
      id: 1,
      name: "Resolve target ref",
      run_attempt: 1,
      status: "completed",
    },
    ...children.map((entry, index) => ({
      conclusion: "failure",
      id: index + 2,
      name: releaseChildSpec(entry.key).parentJobName,
      run_attempt: 1,
      status: "completed",
    })),
  ];
  return {
    getReleaseEvidenceClient: () => ({
      ...createReleaseEvidenceClient(REPOSITORY),
      getWorkflowSource: (_sha: string, sourcePath?: string) =>
        sourcePath === "scripts/lib/release-validation-waivers.json"
          ? emptyWaiverSource
          : "name: Full Release Validation\n",
    }),
    getJobLog: async (jobId: number) => {
      if (jobId === 1) {
        return [
          "RERUN_GROUP: all",
          `FAIL_FAST: ${options.failFast === true ? "true" : "false"}`,
          `TARGET_SHA: ${TARGET_SHA}`,
        ].join("\n");
      }
      const entry = children[jobId - 2]!;
      const runId = options.childRunIdOverride ?? entry.runId;
      return [
        `TARGET_SHA: ${TARGET_SHA}`,
        ...(entry.key === "productPerformance" ? ["-f publish_reports=false"] : []),
        ...(entry.key === "normalCi" && options.ciReleaseScope
          ? [`CI_RELEASE_SCOPE: ${options.ciReleaseScope}`]
          : []),
        `Dispatched ${entry.workflow}: https://github.com/${REPOSITORY}/actions/runs/${runId} (attempt 1)`,
      ].join("\n");
    },
    getParentJobs: async () => parentJobs,
    getRun: async (runId: string) => (runId === "77" ? rootRun() : childRun(byRunId.get(runId)!)),
    getRunAttempt: async (runId: string) =>
      runId === "77" ? rootRun() : childRun(byRunId.get(runId)!),
  };
}

function blockingChildJobName(childKey: string | undefined) {
  return childKey === "npmTelegram" || childKey === "productPerformance"
    ? "test"
    : "Run install smoke";
}

function controllerClient(
  children: ReturnType<typeof child>[],
  childRuns: Map<string, { attempt: number; conclusion: string | null }>,
  parent: { attempt: number; conclusion: string | null },
) {
  const byRunId = new Map(children.map((entry) => [entry.runId, entry]));
  return {
    ...preflightMethods(children, (entry) => runFor(entry, 1, "failure")),
    getAttemptJobs: async (runId: string, attempt: number) => [
      {
        ...job(
          blockingChildJobName(byRunId.get(runId)?.key),
          attempt === childRuns.get(runId)?.attempt
            ? (childRuns.get(runId)?.conclusion ?? "")
            : "failure",
        ),
        id: Number(runId),
      },
    ],
    rerunFailed: async (_runId: string) => {
      throw new Error("unexpected child rerun");
    },
    rerunJob(jobId: number) {
      return this.rerunFailed(String(jobId));
    },
    getRun: async (runId: string) =>
      runId === "77"
        ? rootRun(parent.attempt, parent.conclusion)
        : runFor(
            byRunId.get(runId)!,
            childRuns.get(runId)!.attempt,
            childRuns.get(runId)!.conclusion,
          ),
    repository: REPOSITORY,
  };
}

async function withFastPolling<T>(run: () => Promise<T>, reconcileTimeoutMs?: string) {
  vi.stubEnv("OPENCLAW_FRV_POLL_MS", "1");
  if (reconcileTimeoutMs) {
    vi.stubEnv("OPENCLAW_FRV_RECONCILE_TIMEOUT_MS", reconcileTimeoutMs);
  }
  try {
    return await run();
  } finally {
    vi.unstubAllEnvs();
  }
}

type ScenarioState = [
  attempt: unknown,
  conclusion: string | null,
  status?: string,
  actor?: string,
  triggeringActor?: string,
  headSha?: string,
];

function rerunScenario(options: {
  childAfter?: ScenarioState[];
  childBefore?: ScenarioState[];
  childError?: Error;
  childSource?: ScenarioState;
  parentAfter?: ScenarioState[];
  parentBefore?: ScenarioState[];
  parentError?: Error;
  parentSource?: ScenarioState;
}) {
  const selected = child("normalCi", "101");
  const source = {
    child: options.childSource ?? [1, "failure"],
    parent: options.parentSource ?? [1, "success"],
  };
  const after = {
    child: options.childAfter ?? [[2, "success"]],
    parent: options.parentAfter ?? [[2, "success"]],
  };
  const mutated = { child: false, parent: false };
  const beforeReads = { child: 0, parent: 0 };
  const counters = {
    posts: { child: 0, parent: 0 },
    reads: { child: 0, parent: 0 },
    verifies: 0,
  };
  const stateAt = (states: ScenarioState[], index: number) =>
    states[Math.min(index, states.length - 1)]!;
  const makeRun = (target: "child" | "parent", state: ScenarioState) => {
    const [attempt, conclusion, status, actor, triggeringActor, headSha] = state;
    const validAttempt = typeof attempt === "number" && attempt > 0 ? attempt : 1;
    const base =
      target === "child"
        ? runFor(selected, validAttempt, conclusion, status)
        : rootRun(validAttempt, conclusion, status);
    return {
      ...base,
      actor: { login: actor ?? base.actor.login },
      run_attempt: attempt,
      ...(target === "child" && triggeringActor
        ? { triggering_actor: { login: triggeringActor } }
        : {}),
      ...(headSha ? { head_sha: headSha } : {}),
    };
  };
  const mutate = async (target: "child" | "parent", error?: Error) => {
    counters.posts[target] += 1;
    mutated[target] = true;
    if (error) {
      throw error;
    }
  };
  return {
    counters,
    selected,
    client: {
      ...preflightMethods([selected], () => makeRun("child", source.child)),
      getAttemptJobs: async (_runId: string, attempt: number) => [
        {
          ...job("test", attempt === source.child[0] ? (source.child[1] ?? "failure") : "success"),
          id: 101,
        },
      ],
      getRun: async (runId: string) => {
        const target = runId === "77" ? "parent" : "child";
        const states = mutated[target]
          ? after[target]
          : target === "parent"
            ? (options.parentBefore ?? [source.parent])
            : (options.childBefore ?? [source.child]);
        const index = mutated[target] ? counters.reads[target]++ : beforeReads[target]++;
        return makeRun(target, stateAt(states, index));
      },
      repository: REPOSITORY,
      rerunFailed: () => mutate("child", options.childError),
      rerunJob: () => mutate("child", options.childError),
      rerunParent: () => mutate("parent", options.parentError),
      verify: async () => {
        counters.verifies += 1;
        return "{}";
      },
    },
  };
}

describe("FRV immutable plan eligibility", () => {
  it("accepts canonical all-group plans", async () => {
    const artifact = executionPlanArtifact();
    await expect(
      loadPlan({ repository: REPOSITORY, runId: "77" }, async () => artifact),
    ).resolves.toMatchObject({
      attemptEvidenceVersion: 2,
      parentRunId: "77",
      rerunGroup: "all",
    });
  });

  it("rejects missing plans and focused roots", async () => {
    await expect(
      loadPlan({ repository: REPOSITORY, runId: "77" }, async () => undefined),
    ).rejects.toThrow("run has no authenticated immutable FRV plan");
    const focused = structuredClone(executionPlanArtifact());
    focused.rerunGroup = "ci";
    focused.sha256 = releaseExecutionPlanSha256(focused);
    await expect(
      loadPlan({ repository: REPOSITORY, runId: "77" }, async () => focused),
    ).rejects.toThrow("FRV continuation requires an all-group root");
  });
  it.each([
    [1, "not-yet-sealed"],
    [2, "reseal-in-progress"],
  ])("projects authenticated attempt %s plan lifecycle facts", async (attempt, state) => {
    const active = rootRun(attempt, null);
    const client = {
      repository: REPOSITORY,
      getRun: async () => structuredClone(active),
      getAttemptJobs: async () => [
        { ...job("Prepare release npm artifacts", "failure"), run_attempt: attempt },
        {
          ...job("Seal release execution plan"),
          conclusion: null,
          run_attempt: attempt,
          status: "in_progress",
        },
      ],
    };
    await expect(
      loadPlanForCommand(
        { command: "status", repository: REPOSITORY, runId: "77" },
        client,
        async () => undefined,
      ),
    ).resolves.toMatchObject({
      pending: {
        action: "waiting-for-plan",
        blockers: [
          {
            owner: "parent",
            job: "Prepare release npm artifacts",
            conclusion: "failure",
            runAttempt: attempt,
          },
        ],
        planAvailability: { runAttempt: attempt, state },
        nextCommand: "pnpm frv watch --run 77",
      },
    });
  });

  it("keeps plan-dependent mutations unavailable before sealing", async () => {
    const active = rootRun(1, null);
    const client = {
      repository: REPOSITORY,
      getRun: async () => structuredClone(active),
      getAttemptJobs: async () => [],
    };
    await expect(
      loadPlanForCommand(
        { command: "rerun", repository: REPOSITORY, runId: "77" },
        client,
        async () => undefined,
      ),
    ).rejects.toThrow(
      "plan is not-yet-sealed; rerun is unavailable until the immutable plan is sealed",
    );
  });

  it("waits for the immutable plan before recovering a terminal child", async () => {
    const active = rootRun(1, null);
    let reads = 0;
    await withFastPolling(async () => {
      await expect(
        loadPlanForCommand(
          {
            command: "continue",
            operationDeadline: Date.now() + 1_000,
            repository: REPOSITORY,
            runId: "77",
            waitForSeal: true,
          },
          {
            getRun: async () => structuredClone(active),
            getAttemptJobs: async () => [
              { ...job("normalCi"), conclusion: "failure" },
              {
                ...job("Seal release execution plan"),
                conclusion: null,
                status: "in_progress",
              },
            ],
          },
          async () => (++reads < 3 ? undefined : executionPlanArtifact()),
        ),
      ).resolves.toMatchObject({ plan: { parentRunId: "77" } });
    });
  });

  it("does not accept a plan that appears after the seal wait deadline", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-23T20:00:00.000Z"));
    const active = rootRun(1, null);
    let reads = 0;
    try {
      const loaded = loadPlanForCommand(
        {
          command: "continue",
          operationDeadline: Date.now() + 1_000,
          repository: REPOSITORY,
          runId: "77",
          waitForSeal: true,
        },
        {
          getRun: async () => structuredClone(active),
          getAttemptJobs: async () => [
            {
              ...job("Seal release execution plan"),
              conclusion: null,
              status: "in_progress",
            },
          ],
        },
        async () => (++reads === 1 ? undefined : executionPlanArtifact()),
      );
      const rejected = expect(loaded).rejects.toThrow(
        "timed out waiting for the immutable plan seal",
      );
      await vi.advanceTimersByTimeAsync(1_000);
      await rejected;
      expect(reads).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a newly uploaded plan retryable while GitHub propagates its artifact", async () => {
    const active = rootRun(1, null);
    const upload = {
      ...job("Upload immutable release execution plan"),
      completed_at: new Date().toISOString(),
    };
    await expect(
      inspectUnsealedPlan(
        { repository: REPOSITORY, runId: "77" },
        {
          getRun: async () => structuredClone(active),
          getAttemptJobs: async () => [
            { ...job("Seal release execution plan"), run_attempt: 1, steps: [upload] },
          ],
        },
      ),
    ).resolves.toMatchObject({
      action: "waiting-for-plan",
      planAvailability: { state: "artifact-propagating" },
    });
  });

  it("does not downgrade a successful upload or untrusted parent to pending", async () => {
    const active = rootRun(1, null);
    const terminal = rootRun(1, "success");
    const successfulUpload = {
      ...job("Seal release execution plan"),
      run_attempt: 1,
      steps: [job("Upload immutable release execution plan")],
    };
    await expect(
      inspectUnsealedPlan(
        { repository: REPOSITORY, runId: "77" },
        {
          getRun: async () => structuredClone(terminal),
          getAttemptJobs: async () => [successfulUpload],
        },
      ),
    ).rejects.toThrow("after its successful upload");
    await expect(
      inspectUnsealedPlan(
        { repository: REPOSITORY, runId: "77" },
        {
          getRun: async () => ({ ...active, path: ".github/workflows/ci.yml" }),
          getAttemptJobs: async () => [],
        },
      ),
    ).rejects.toThrow("not the exact Full Release Validation parent");
  });
});

describe("FRV continuation preflight", () => {
  function artifactFixture(stage = "npm") {
    const selected = child("normalCi", "101");
    const methods = preflightMethods([selected], (entry) => runFor(entry, 1, "success"));
    const producer = {
      id: 81,
      run_attempt: 1,
      event: "workflow_dispatch",
      path: ".github/workflows/full-release-artifacts.yml",
      repository: { full_name: REPOSITORY },
      head_repository: { full_name: REPOSITORY },
      head_sha: SHA,
      head_branch: SOURCE_REF,
      display_title: `Full Release Artifacts full-release-validation-77-1-artifacts-${stage}`,
      status: "completed",
      conclusion: "success" as string | null,
      html_url: `https://github.com/${REPOSITORY}/actions/runs/81`,
    };
    const logs = {
      dispatch: [
        `Artifact dispatch ${stage} target ${TARGET_SHA}: https://github.com/${REPOSITORY}/actions/runs/81 (attempt 1)`,
        ...(stage === "npm" ? ["Artifact preparation npm identity: job 901 (attempt 1)"] : []),
      ].join("\n"),
    };
    const client = {
      ...methods,
      getReleaseEvidenceClient: () => ({
        ...methods.getReleaseEvidenceClient(),
        getWorkflowSource: (_sha: string, sourcePath?: string) =>
          sourcePath === "scripts/lib/release-validation-waivers.json"
            ? emptyWaiverSource
            : [
                "name: Full Release Validation",
                "env:",
                '  FULL_RELEASE_ARTIFACT_RECOVERY_CONTRACT: "2"',
                "jobs:",
                "  prepare_npm_package:",
                '    name: "Prepare release npm artifacts"',
                "    env:",
                "      CHILD_WORKFLOW_KIND: artifact-npm",
                '      PUBLICATION_ARTIFACTS_REUSED: "${{ needs.evidence_reuse.outputs.publication_artifacts_reused }}"',
                "    steps:",
                "      - id: reused",
                "        if: env.PUBLICATION_ARTIFACTS_REUSED == 'true'",
                "  prepare_docker_release:",
                "    name: Prepare release Docker artifacts",
                "    env:",
                "      CHILD_WORKFLOW_KIND: artifact-docker",
                '      PUBLICATION_ARTIFACTS_REUSED: "${{ needs.evidence_reuse.outputs.publication_artifacts_reused }}"',
                "    steps:",
                "      - id: reused",
                "        if: env.PUBLICATION_ARTIFACTS_REUSED == 'true'",
                "  candidate_acquisition:",
                "    name: Acquire full release candidate",
                "    env:",
                "      CHILD_WORKFLOW_KIND: artifact-candidate",
                "",
              ].join("\n"),
      }),
      getParentJobs: async () => [
        ...(await methods.getParentJobs()),
        ...[
          ["Prepare release npm artifacts", "npm"],
          ["Prepare release Docker artifacts", "docker"],
          ["Acquire full release candidate", "candidate"],
        ].map(([name, kind]) => ({
          id: 90,
          name,
          run_attempt: 1,
          status: "completed",
          conclusion: kind === stage ? "success" : "skipped",
        })),
      ],
      getJobLog: async (id: number) => (id === 90 ? logs.dispatch : methods.getJobLog(id)),
      getRun: vi.fn(async (id: string) => (id === "81" ? producer : methods.getRun(id))),
      getAttemptJobs: async (runId: string, _attempt: number) => [
        {
          ...job("test", runId === "81" ? (producer.conclusion ?? "") : "success"),
          id: Number(runId),
        },
      ],
      rerunFailed: vi.fn(),
      rerunJob(jobId: number) {
        return this.rerunFailed(String(jobId));
      },
      rerunParent: vi.fn(),
    };
    return { client, producer, logs, selected, plan: plan([selected]) };
  }

  function pluginArtifactFixture(distTag = "extended-stable") {
    const fixture = artifactFixture();
    const evidence = fixture.client.getReleaseEvidenceClient();
    fixture.client.getReleaseEvidenceClient = () => ({
      ...evidence,
      getWorkflowSource: (_sha: string, sourcePath?: string) =>
        sourcePath === "scripts/lib/release-validation-waivers.json"
          ? emptyWaiverSource
          : [
              "name: Full Release Validation",
              "env:",
              '  FULL_RELEASE_ARTIFACT_RECOVERY_CONTRACT: "2"',
              "jobs:",
              "  prepare_plugin_npm:",
              "    name: Prepare exact plugin npm artifacts",
              "    env:",
              "      CHILD_WORKFLOW_KIND: plugin-npm-preflight",
            ].join("\n"),
    });
    const parentJobs = fixture.client.getParentJobs;
    fixture.client.getParentJobs = async () => [
      ...(await parentJobs()).filter((entry) => entry.id !== 90),
      {
        id: 90,
        name: "Prepare exact plugin npm artifacts",
        run_attempt: 1,
        status: "completed",
        conclusion: "failure",
      },
    ];
    fixture.logs.dispatch = [
      `TARGET_SHA: ${TARGET_SHA}`,
      `  NPM_DIST_TAG: ${distTag}`,
      `  NPM_DIST_TAG: ${distTag}`,
      `Dispatched plugin-npm-release.yml: https://github.com/${REPOSITORY}/actions/runs/81 (attempt 1)`,
    ].join("\n");
    fixture.producer.path = ".github/workflows/plugin-npm-release.yml";
    fixture.producer.display_title = `Plugin NPM Artifact Preflight [${distTag}] ${TARGET_SHA} (full-release-validation-77-1-plugin-npm-preflight)`;
    fixture.producer.conclusion = "failure";
    const getAttemptJobs = fixture.client.getAttemptJobs;
    fixture.client.getAttemptJobs = async (runId: string, attempt: number) =>
      runId === "81"
        ? [
            { ...job("preview_plugins_npm"), id: 810 },
            { ...job("Firecrawl", fixture.producer.conclusion ?? ""), id: 811 },
          ]
        : getAttemptJobs(runId, attempt);
    return fixture;
  }

  it.each(["default", "extended-stable"])(
    "discovers the original failed plugin artifact producer (%s)",
    async (distTag) => {
      const fixture = pluginArtifactFixture(distTag);
      await expect(
        preflightContinuation(fixture.plan, "77", fixture.client),
      ).resolves.toMatchObject({
        artifactProducers: [
          {
            request: { stage: "plugin-npm", toolingSha: SHA, workflowRef: SOURCE_REF },
            runId: "81",
            runAttempt: "1",
          },
        ],
        pendingArtifactProducers: false,
      });
      expect(fixture.client.rerunFailed).not.toHaveBeenCalled();
      expect(fixture.client.rerunParent).not.toHaveBeenCalled();
    },
  );

  it("rejects conflicting plugin dispatch tags without retrying", async () => {
    const fixture = pluginArtifactFixture();
    fixture.logs.dispatch += "\n  NPM_DIST_TAG: default";
    await expect(continueFailed(fixture.plan, "77", fixture.client)).rejects.toThrow(
      "Original plugin-npm dispatch inputs are unavailable or ambiguous",
    );
    expect(fixture.client.rerunFailed).not.toHaveBeenCalled();
    expect(fixture.client.rerunParent).not.toHaveBeenCalled();
  });

  it("retries the complete plugin producer and strictly verifies the resealed parent", async () => {
    const fixture = pluginArtifactFixture();
    let parentAttempt = 1;
    const read = fixture.client.getRun.getMockImplementation()!;
    fixture.client.getRun.mockImplementation(async (id) =>
      id === "77"
        ? rootRun(parentAttempt, parentAttempt === 1 ? "failure" : "success")
        : structuredClone(await read(id)),
    );
    fixture.client.rerunFailed.mockImplementation(async (id: string) => {
      expect(id).toBe("810");
      fixture.producer.run_attempt = 2;
      fixture.producer.conclusion = "success";
    });
    fixture.client.rerunParent.mockImplementation(async () => {
      parentAttempt = 2;
    });
    const verify = vi.fn();
    await expect(
      continueFailed(fixture.plan, "77", { ...fixture.client, verify }),
    ).resolves.toMatchObject({
      action: "reran-parent",
    });
    expect(fixture.client.rerunFailed).toHaveBeenCalledExactlyOnceWith("810");
    expect(fixture.client.rerunParent).toHaveBeenCalledExactlyOnceWith("77");
    expect(verify).toHaveBeenCalledWith("77", fixture.plan, expect.any(Number), {
      "77": 2,
      "101": 1,
    });
  });

  it.each(["path", "head_sha", "head_branch", "display_title"] as const)(
    "rejects plugin producer %s drift before any retry",
    async (field) => {
      const fixture = pluginArtifactFixture();
      fixture.producer[field] = "changed";
      await expect(continueFailed(fixture.plan, "77", fixture.client)).rejects.toThrow(
        "Artifact producer run identity changed",
      );
      expect(fixture.client.rerunFailed).not.toHaveBeenCalled();
      expect(fixture.client.rerunParent).not.toHaveBeenCalled();
    },
  );

  it("retains authenticated npm recovery for frozen workflows without the expanded contract", async () => {
    const fixture = artifactFixture("npm");
    const evidenceClient = fixture.client.getReleaseEvidenceClient();
    fixture.client.getReleaseEvidenceClient = () => ({
      ...evidenceClient,
      getWorkflowSource: (_sha: string, sourcePath?: string) =>
        sourcePath === "scripts/lib/release-validation-waivers.json"
          ? emptyWaiverSource
          : [
              "name: Full Release Validation",
              "jobs:",
              "  prepare_npm_package:",
              '    name: "Prepare release npm artifacts"',
              "    steps:",
              "      - run: node scripts/full-release-artifacts.mjs resolve",
              "",
            ].join("\n"),
    });
    fixture.logs.dispatch = [
      `TARGET_SHA: ${TARGET_SHA}`,
      `Dispatched full-release-artifacts.yml: https://github.com/${REPOSITORY}/actions/runs/81 (attempt 1)`,
    ].join("\n");

    await expect(preflightContinuation(fixture.plan, "77", fixture.client)).resolves.toMatchObject({
      artifactProducers: [
        {
          request: { stage: "npm" },
          runId: "81",
          runAttempt: "1",
        },
      ],
      pendingArtifactProducers: false,
    });
  });

  it.each([
    { stage: "npm", missingPreparationIdentity: false },
    { stage: "npm", missingPreparationIdentity: true },
    { stage: "docker", missingPreparationIdentity: false },
  ])(
    "retries failed $stage jobs and verifies the parent (missing preparation identity: $missingPreparationIdentity)",
    async ({ stage, missingPreparationIdentity }) => {
      const fixture = artifactFixture(stage);
      fixture.producer.conclusion = "failure";
      if (missingPreparationIdentity) {
        fixture.logs.dispatch = fixture.logs.dispatch.split("\n")[0]!;
        const getParentJobs = fixture.client.getParentJobs;
        fixture.client.getParentJobs = async () =>
          (await getParentJobs()).map((entry) =>
            entry.name === "Prepare release npm artifacts"
              ? Object.assign(entry, { conclusion: "failure" })
              : entry,
          );
      }
      let parentAttempt = 1;
      const read = fixture.client.getRun.getMockImplementation()!;
      fixture.client.getRun.mockImplementation(async (id) =>
        id === "77"
          ? rootRun(parentAttempt, parentAttempt === 1 ? "failure" : "success")
          : structuredClone(await read(id)),
      );
      fixture.client.rerunFailed.mockImplementation(async (id: string) => {
        expect(id).toBe("81");
        fixture.producer.run_attempt = 2;
        fixture.producer.conclusion = "success";
      });
      fixture.client.rerunParent.mockImplementation(async () => {
        parentAttempt = 2;
      });
      const verify = vi.fn();
      await expect(
        continueFailed(fixture.plan, "77", { ...fixture.client, verify }),
      ).resolves.toMatchObject({ action: "reran-parent" });
      expect(fixture.client.rerunFailed).toHaveBeenCalledExactlyOnceWith("81");
      expect(fixture.client.rerunParent).toHaveBeenCalledExactlyOnceWith("77");
      expect(verify).toHaveBeenCalledWith("77", fixture.plan, expect.any(Number), {
        "77": 2,
        "101": 1,
      });
    },
  );

  it.each([
    { candidateConsumed: true, identityCount: 0 },
    { candidateConsumed: false, identityCount: 2 },
  ])(
    "rejects unsafe npm preparation logs before mutation ($candidateConsumed consumed, $identityCount identities)",
    async ({ candidateConsumed, identityCount }) => {
      const fixture = artifactFixture("npm");
      fixture.producer.conclusion = "failure";
      const [dispatch, identity] = fixture.logs.dispatch.split("\n");
      fixture.logs.dispatch = [dispatch, ...Array(identityCount).fill(identity)].join("\n");
      const recoveryPlan = {
        ...fixture.plan,
        ...(candidateConsumed ? { candidate: { producer: { runId: "606" } } } : {}),
      };

      await expect(continueFailed(recoveryPlan, "77", fixture.client)).rejects.toThrow(
        "Original npm preparation identity is unavailable or ambiguous",
      );
      expect(fixture.client.rerunFailed).not.toHaveBeenCalled();
      expect(fixture.client.rerunParent).not.toHaveBeenCalled();
    },
  );

  it("refuses a consumed producer rerun before mutation and shows authenticated reuse", async () => {
    const fixture = artifactFixture("npm");
    fixture.producer.conclusion = "failure";
    fixture.client.getAttemptJobs = async () => [
      {
        ...job("renamed preparation job"),
        id: 901,
        run_attempt: 1,
        conclusion: "failure",
      },
    ];
    const consumedPlan = {
      ...fixture.plan,
      candidate: { producer: { runId: "606" } },
    };

    await expect(continueFailed(consumedPlan, "77", fixture.client)).rejects.toThrow(
      "artifact:npm producer 81 already supplied the sealed candidate evidence; rerunning cannot preserve those consumed immutable bytes. Dispatch a fresh all-group FRV with reuse_evidence=true to authenticate reuse instead.",
    );
    expect(fixture.client.rerunFailed).not.toHaveBeenCalled();
    expect(fixture.client.rerunParent).not.toHaveBeenCalled();
  });

  it("fails closed when the recorded npm preparation identity is absent", async () => {
    const fixture = artifactFixture("npm");
    fixture.producer.conclusion = "failure";
    fixture.client.getAttemptJobs = async () => [
      { ...job("different preparation job"), id: 902, run_attempt: 1 },
    ];
    const consumedPlan = {
      ...fixture.plan,
      candidate: { producer: { runId: "606" } },
    };

    await expect(continueFailed(consumedPlan, "77", fixture.client)).rejects.toThrow(
      "artifact:npm producer 81 preparation identity is missing or ambiguous",
    );
    expect(fixture.client.rerunFailed).not.toHaveBeenCalled();
    expect(fixture.client.rerunParent).not.toHaveBeenCalled();
  });

  it.each([
    { stage: "npm", carriedPreparation: true },
    { stage: "docker", carriedPreparation: false },
  ])(
    "keeps consumed-candidate recovery for $stage producers that preserve bytes",
    async ({ stage, carriedPreparation }) => {
      const fixture = artifactFixture(stage);
      fixture.producer.conclusion = "failure";
      if (carriedPreparation) {
        fixture.client.getAttemptJobs = async () => [
          { ...job("renamed preparation job"), id: 901, run_attempt: 1 },
        ];
      }
      const consumedPlan = {
        ...fixture.plan,
        candidate: { producer: { runId: "606" } },
      };

      const result = expect(continueFailed(consumedPlan, "77", fixture.client, { dryRun: true }));
      if (carriedPreparation) {
        await result.rejects.toThrow("has no exact failed job identity; refusing a risky rerun");
      } else {
        await result.resolves.toMatchObject({ action: "would-rerun" });
      }
    },
  );

  it.each([
    ["qualification leaf", "Check npm dependencies", false],
    ["source matrix worker", "Check npm source (lint-core)", true],
  ])(
    "retries one npm %s and its dependent seals without replacing prepared bytes",
    async (_kind, leaf, sourceCascade) => {
      const fixture = artifactFixture("npm");
      fixture.producer.conclusion = "failure";
      const preparation = {
        ...job("Prepare npm artifacts / Prepare publishable npm package"),
        id: 901,
        run_attempt: 1,
      };
      const retryJobs = [
        `Prepare npm artifacts / ${leaf}`,
        "Seal artifact producer receipt",
        ...(sourceCascade ? ["Prepare npm artifacts / Check npm release source"] : []),
      ];
      fixture.client.getAttemptJobs = async (runId: string, attempt: number) =>
        runId !== "81"
          ? [{ ...job("test"), id: Number(runId) }]
          : [
              preparation,
              ...retryJobs.map((name, index) =>
                Object.assign(job(name, attempt === 1 ? "failure" : "success"), {
                  id: 902 + index,
                  run_attempt: attempt,
                }),
              ),
            ];
      let parentAttempt = 1;
      const read = fixture.client.getRun.getMockImplementation()!;
      fixture.client.getRun.mockImplementation(async (id) =>
        id === "77"
          ? rootRun(parentAttempt, parentAttempt === 1 ? "failure" : "success")
          : structuredClone(await read(id)),
      );
      const rerunJob = vi.fn(async (jobId: number) => {
        expect(jobId).toBe(902);
        fixture.producer.run_attempt = 2;
        fixture.producer.conclusion = "success";
      });
      fixture.client.rerunJob = rerunJob;
      fixture.client.rerunParent.mockImplementation(async () => {
        parentAttempt = 2;
      });
      const verify = vi.fn();
      const recoveryPlan = { ...fixture.plan, candidate: { producer: { runId: "606" } } };
      await expect(
        continueFailed(recoveryPlan, "77", { ...fixture.client, verify }),
      ).resolves.toMatchObject({ action: "reran-parent" });
      expect(rerunJob).toHaveBeenCalledExactlyOnceWith(902);
      expect(fixture.client.rerunFailed).not.toHaveBeenCalled();
      expect(fixture.client.rerunParent).toHaveBeenCalledExactlyOnceWith("77");
      expect(verify).toHaveBeenCalledExactlyOnceWith("77", recoveryPlan, expect.anything(), {
        "77": 2,
        "101": 1,
      });
    },
  );

  it("explains the failed CI workload and required gate without admitting a narrow retry", () => {
    const jobs = [job("checks-ui (3/3)", "failure"), job("openclaw/ci-gate", "failure")];
    expect(() => planReleaseChildRerun({ childKey: "normalCi", jobs })).toThrow(
      /1 primary failure: checks-ui \(3\/3\) -> openclaw\/ci-gate must be recomputed.*refusing a multi-job rerun.*fresh all-group FRV/,
    );
    expect(() =>
      planReleaseChildRerun({
        childKey: "normalCi",
        jobs: [jobs[0]!, job("checks-ui (1/3)", "failure")],
      }),
    ).toThrow("2 blocking failed jobs; refusing a multi-job rerun");
  });

  it("still refuses multiple independent npm failures plus their seal", () => {
    expect(() =>
      planReleaseChildRerun({
        childKey: "artifact:npm",
        jobs: [
          job("Prepare npm artifacts / Check npm dependencies", "failure"),
          job("Prepare npm artifacts / Check npm package contents", "failure"),
          job("Seal artifact producer receipt", "failure"),
        ],
      }),
    ).toThrow("refusing a multi-job rerun");
  });

  const npmSourceWorker = "Prepare npm artifacts / Check npm source (lint-core)";
  const npmSourceSeal = "Prepare npm artifacts / Check npm release source";
  const artifactSeal = "Seal artifact producer receipt";
  it.each(["guards", "types", "lint-core", "lint-extensions", "lintformat"])(
    "retries the exact %s npm source worker in the failure cascade",
    (stage) => {
      const worker = `Prepare npm artifacts / Check npm source (${stage})`;
      const names = [worker, npmSourceSeal, artifactSeal];
      expect(
        planReleaseChildRerun({
          childKey: "artifact:npm",
          jobs: names.map((name) => job(name, "failure")),
        }),
      ).toEqual({ failed: names.toSorted(), jobName: worker, mode: "single-job" });
    },
  );

  it.each([
    [
      "unknown worker",
      ["Prepare npm artifacts / Check npm source (unknown)", npmSourceSeal, artifactSeal],
    ],
    [
      "worker with a guards suffix",
      ["Prepare npm artifacts / Check npm source (guards-extra)", npmSourceSeal, artifactSeal],
    ],
    [
      "job containing types",
      ["Prepare npm artifacts / Check package prototypes", npmSourceSeal, artifactSeal],
    ],
    [
      "job containing lint-core",
      ["Prepare npm artifacts / Check npm package (lint-core compat)", npmSourceSeal, artifactSeal],
    ],
    [
      "job containing lint-extensions",
      [
        "Prepare npm artifacts / Check npm source (pre-lint-extensions)",
        npmSourceSeal,
        artifactSeal,
      ],
    ],
    [
      "worker with a lintformat prefix",
      ["Prepare npm artifacts / Check npm source (pre-lintformat)", npmSourceSeal, artifactSeal],
    ],
    [
      "different dependent",
      [npmSourceWorker, "Prepare npm artifacts / Check npm dependencies", artifactSeal],
    ],
    [
      "second worker",
      [
        npmSourceWorker,
        npmSourceSeal,
        artifactSeal,
        "Prepare npm artifacts / Check npm source (types)",
      ],
    ],
  ])("refuses the npm source cascade: %s", (_label, names) => {
    expect(() =>
      planReleaseChildRerun({
        childKey: "artifact:npm",
        jobs: names.map((name) => job(name, "failure")),
      }),
    ).toThrow("refusing a multi-job rerun");
  });

  it("does not treat a cancelled source seal as the npm failure cascade", () => {
    expect(() =>
      planReleaseChildRerun({
        childKey: "artifact:npm",
        jobs: [
          job(npmSourceWorker, "failure"),
          job(npmSourceSeal, "cancelled"),
          job(artifactSeal, "failure"),
        ],
      }),
    ).toThrow("refusing a multi-job rerun");
  });

  it("recognizes a carried npm preparation by its execution fingerprint", async () => {
    const fixture = artifactFixture("npm");
    fixture.producer.run_attempt = 2;
    fixture.producer.conclusion = "failure";
    const preparation = {
      ...job("Prepare npm artifacts / Prepare publishable npm package"),
      id: 901,
      run_attempt: 1,
    };
    fixture.client.getAttemptJobs = async (_runId: string, attempt: number) =>
      attempt === 1 ? [preparation] : [{ ...preparation, id: 999, run_attempt: 2 }];

    await expect(
      continueFailed(
        { ...fixture.plan, candidate: { producer: { runId: "606" } } },
        "77",
        fixture.client,
        { dryRun: true },
      ),
    ).rejects.toThrow("has no exact failed job identity; refusing a risky rerun");
  });

  it("rejects a replacement npm preparation even without a second descriptor", async () => {
    const fixture = artifactFixture("npm");
    fixture.producer.run_attempt = 2;
    fixture.producer.conclusion = "failure";
    const preparation = {
      ...job("Prepare npm artifacts / Prepare publishable npm package"),
      id: 901,
      run_attempt: 1,
    };
    fixture.client.getAttemptJobs = async (_runId: string, attempt: number) =>
      attempt === 1
        ? [preparation]
        : [{ ...preparation, id: 999, run_attempt: 2, conclusion: "failure" }];

    await expect(
      continueFailed(
        { ...fixture.plan, candidate: { producer: { runId: "606" } } },
        "77",
        fixture.client,
      ),
    ).rejects.toThrow("already supplied the sealed candidate evidence");
    expect(fixture.client.rerunFailed).not.toHaveBeenCalled();
  });

  it("does not claim recovery for a failed candidate producer with undispatched consumers", async () => {
    const fixture = artifactFixture("candidate");
    fixture.producer.conclusion = "failure";
    const missing = withoutChildRunIdentity(child("pluginPrerelease", "202"));
    fixture.plan = plan([fixture.selected, missing]);

    await expect(preflightContinuation(fixture.plan, "77", fixture.client)).rejects.toThrow(
      "selected FRV children did not record exact run IDs and attempts: pluginPrerelease; start a fresh all-group FRV",
    );
    expect(fixture.client.rerunFailed).not.toHaveBeenCalled();
    expect(fixture.client.rerunParent).not.toHaveBeenCalled();
  });

  it("recovers every recoverable failed artifact producer instead of stopping at npm", async () => {
    const fixture = artifactFixture("npm");
    fixture.producer.conclusion = "failure";
    const dockerProducer = {
      ...structuredClone(fixture.producer),
      id: 82,
      display_title: "Full Release Artifacts full-release-validation-77-1-artifacts-docker",
      html_url: `https://github.com/${REPOSITORY}/actions/runs/82`,
    };
    const parentJobs = fixture.client.getParentJobs;
    fixture.client.getParentJobs = async () =>
      (await parentJobs()).map((entry) =>
        entry.name === "Prepare release Docker artifacts"
          ? Object.assign(entry, { id: 91, conclusion: "success" })
          : entry,
      );
    const getJobLog = fixture.client.getJobLog;
    fixture.client.getJobLog = async (id: number) =>
      id === 91
        ? `Artifact dispatch docker target ${TARGET_SHA}: https://github.com/${REPOSITORY}/actions/runs/82 (attempt 1)`
        : getJobLog(id);
    let parentAttempt = 1;
    const read = fixture.client.getRun.getMockImplementation()!;
    fixture.client.getRun.mockImplementation(async (id: string) =>
      id === "77"
        ? rootRun(parentAttempt, parentAttempt === 1 ? "failure" : "success")
        : id === "82"
          ? structuredClone(dockerProducer)
          : structuredClone(await read(id)),
    );
    fixture.client.getAttemptJobs = async (runId: string) => [
      {
        ...job(
          "test",
          runId === "81"
            ? "failure"
            : runId === "82"
              ? (dockerProducer.conclusion ?? "")
              : "success",
        ),
        id: Number(runId),
      },
    ];
    fixture.client.rerunFailed.mockImplementation(async (id: string) => {
      const producer = id === "81" ? fixture.producer : dockerProducer;
      producer.run_attempt = 2;
      producer.conclusion = "success";
    });
    fixture.client.rerunParent.mockImplementation(async () => {
      parentAttempt = 2;
    });
    await expect(
      continueFailed(fixture.plan, "77", { ...fixture.client, verify: async () => "{}" }),
    ).resolves.toMatchObject({ action: "reran-parent" });
    expect(fixture.client.rerunFailed).toHaveBeenCalledTimes(2);
    expect(fixture.client.rerunFailed).toHaveBeenCalledWith("81");
    expect(fixture.client.rerunFailed).toHaveBeenCalledWith("82");
  });

  it("recovers a failed npm producer while the Docker dispatch job is still active", async () => {
    const fixture = artifactFixture("npm");
    fixture.producer.conclusion = "failure";
    const readParentJobs = fixture.client.getParentJobs;
    let parentJobsRead = 0;
    fixture.client.getParentJobs = async () => {
      parentJobsRead += 1;
      return (await readParentJobs()).map((entry) =>
        entry.name === "Prepare release Docker artifacts"
          ? Object.assign(entry, {
              id: 91,
              status: parentJobsRead === 1 ? "in_progress" : "completed",
              conclusion: parentJobsRead === 1 ? null : "skipped",
            })
          : entry,
      );
    };
    let parentAttempt = 1;
    const read = fixture.client.getRun.getMockImplementation()!;
    fixture.client.getRun.mockImplementation(async (id: string) =>
      id === "77"
        ? rootRun(parentAttempt, parentAttempt === 1 ? "failure" : "success")
        : structuredClone(await read(id)),
    );
    fixture.client.rerunFailed.mockImplementation(async (id: string) => {
      expect(id).toBe("81");
      fixture.producer.run_attempt = 2;
      fixture.producer.conclusion = "success";
    });
    fixture.client.rerunParent.mockImplementation(async () => {
      parentAttempt = 2;
    });
    vi.useFakeTimers();
    try {
      const result = expect(
        continueFailed(
          fixture.plan,
          "77",
          { ...fixture.client, verify: async () => "{}" },
          { operationDeadline: Date.now() + 60_000 },
        ),
      ).resolves.toMatchObject({ action: "reran-parent" });
      await Promise.all([result, vi.advanceTimersByTimeAsync(60_000)]);
    } finally {
      vi.useRealTimers();
    }
    expect(fixture.client.rerunFailed).toHaveBeenCalledExactlyOnceWith("81");
    expect(fixture.client.rerunParent).toHaveBeenCalledExactlyOnceWith("77");
  });

  it("does not invent rerunnable producers for retained publication artifacts", async () => {
    const fixture = artifactFixture("npm");
    Reflect.set(fixture.plan, "evidenceReuse", { requested: true });
    const parentJobs = fixture.client.getParentJobs;
    fixture.client.getParentJobs = async () =>
      (await parentJobs()).map((entry) =>
        entry.name === "Prepare release Docker artifacts"
          ? Object.assign(entry, { conclusion: "success" })
          : entry,
      );
    const getJobLog = fixture.client.getJobLog;
    fixture.client.getJobLog = async (id: number) =>
      id === 90
        ? `TARGET_SHA: ${TARGET_SHA}\nRetained original artifact descriptor`
        : getJobLog(id);
    await expect(preflightContinuation(fixture.plan, "77", fixture.client)).resolves.toMatchObject({
      artifactProducers: [],
    });
  });

  it("does not let evidence reuse hide a failed producer job", async () => {
    const fixture = artifactFixture("npm");
    Reflect.set(fixture.plan, "evidenceReuse", { requested: true });
    const parentJobs = fixture.client.getParentJobs;
    fixture.client.getParentJobs = async () =>
      (await parentJobs()).map((entry) =>
        entry.name === "Prepare release npm artifacts"
          ? Object.assign(entry, { conclusion: "failure" })
          : entry,
      );
    const getJobLog = fixture.client.getJobLog;
    fixture.client.getJobLog = async (id: number) =>
      id === 90 ? "Retained artifact resolution failed" : getJobLog(id);
    await expect(preflightContinuation(fixture.plan, "77", fixture.client)).rejects.toThrow(
      "Original npm dispatch identity is unavailable or ambiguous",
    );
  });

  it("recovers a failed child before the npm dispatch job exposes its completed log", async () => {
    const fixture = artifactFixture();
    const readParentJobs = fixture.client.getParentJobs;
    let childAttempt = 1;
    let parentAttempt = 1;
    fixture.client.getParentJobs = async () =>
      (await readParentJobs()).map((entry) =>
        entry.name === "Prepare release npm artifacts" && childAttempt === 1
          ? Object.assign(entry, { status: "in_progress", conclusion: "" })
          : entry,
      );
    fixture.client.getRun.mockImplementation(async (id: string) =>
      id === "81"
        ? fixture.producer
        : id === "77"
          ? rootRun(parentAttempt, parentAttempt === 1 ? "failure" : "success")
          : runFor(fixture.selected, childAttempt, childAttempt === 1 ? "failure" : "success"),
    );
    fixture.client.getAttemptJobs = async () => [
      { ...job("test", childAttempt === 1 ? "failure" : "success"), id: 101 },
    ];
    fixture.client.rerunFailed.mockImplementation(async (id: string) => {
      expect(id).toBe("101");
      childAttempt = 2;
    });
    fixture.client.rerunParent.mockImplementation(async () => {
      parentAttempt = 2;
    });
    vi.useFakeTimers();
    try {
      const result = expect(
        continueFailed(
          fixture.plan,
          "77",
          {
            ...fixture.client,
            verify: async () => "{}",
          },
          { operationDeadline: Date.now() + 60_000 },
        ),
      ).resolves.toMatchObject({ action: "reran-parent" });
      await Promise.all([result, vi.advanceTimersByTimeAsync(60_000)]);
    } finally {
      vi.useRealTimers();
    }
    expect(fixture.client.rerunFailed).toHaveBeenCalledExactlyOnceWith("101");
  });

  it.each(["failure", "cancelled", "timed_out"])(
    "offers failed-job producer recovery for %s without mutating during dry run",
    async (conclusion) => {
      const fixture = artifactFixture();
      fixture.producer.conclusion = conclusion;
      await expect(
        continueFailed(fixture.plan, "77", fixture.client, { dryRun: true }),
      ).resolves.toMatchObject({
        action: "would-rerun",
        status: { failed: [expect.objectContaining({ key: "artifact:npm", runId: "81" })] },
      });
      expect(fixture.client.rerunFailed).not.toHaveBeenCalled();
      expect(fixture.client.rerunParent).not.toHaveBeenCalled();
    },
  );

  it.each(["before-verify", "after-verify", "after-seal"])(
    "does not accept changed npm producer evidence %s",
    async (boundary) => {
      for (const update of [
        { run_attempt: 3 },
        { conclusion: "failure" },
        { head_sha: "c".repeat(40) },
      ]) {
        const fixture = artifactFixture();
        fixture.producer.run_attempt = 2;
        let parentAttempt = boundary === "after-seal" ? 2 : 1;
        const read = fixture.client.getRun.getMockImplementation()!;
        fixture.client.getRun.mockImplementation(async (id) =>
          id === "77"
            ? rootRun(parentAttempt, parentAttempt === 1 ? "failure" : "success")
            : structuredClone(await read(id)),
        );
        const changeProducer = () => Object.assign(fixture.producer, update);
        fixture.client.rerunParent.mockImplementation(async () => {
          parentAttempt = 2;
          if (boundary === "before-verify") {
            changeProducer();
          }
        });
        const verify = vi.fn(async () => {
          changeProducer();
        });
        const verifySeal = vi.fn(async () => {
          changeProducer();
          return true;
        });
        await expect(
          continueFailed(fixture.plan, "77", {
            ...fixture.client,
            verify,
            ...(boundary === "after-seal" ? { verifySeal } : {}),
          }),
        ).rejects.toThrow(/Artifact producer (?:run identity changed|changed during recovery)/u);
        expect(fixture.client.rerunFailed).not.toHaveBeenCalled();
        if (boundary === "before-verify") {
          expect(verify).not.toHaveBeenCalled();
        } else if (boundary === "after-verify") {
          expect(verify).toHaveBeenCalledOnce();
        } else {
          expect(verifySeal).toHaveBeenCalledOnce();
          expect(fixture.client.rerunParent).not.toHaveBeenCalled();
        }
      }
    },
  );

  it("adopts an already successful newer producer attempt without rerunning it", async () => {
    const fixture = artifactFixture();
    fixture.producer.run_attempt = 2;
    await expect(
      continueFailed(fixture.plan, "77", fixture.client, { dryRun: true }),
    ).resolves.toMatchObject({ action: "would-rerun-parent" });
    expect(fixture.client.rerunFailed).not.toHaveBeenCalled();
  });

  it.each([
    ["different tooling", { head_sha: "c".repeat(40) }],
    ["different dispatch", { display_title: "Full Release Artifacts unrelated" }],
    ["regressed attempt", { run_attempt: 0 }],
  ])("rejects %s producer evidence without mutations", async (_label, update) => {
    const fixture = artifactFixture();
    Object.assign(fixture.producer, update);
    await expect(
      continueFailed(fixture.plan, "77", fixture.client, { dryRun: true }),
    ).rejects.toThrow();
    expect(fixture.client.rerunFailed).not.toHaveBeenCalled();
    expect(fixture.client.rerunParent).not.toHaveBeenCalled();
  });

  it.each(["success", "failure"])(
    "keeps successful producers eligible after a collector %s",
    async (conclusion) => {
      const fixture = artifactFixture();
      const jobs = fixture.client.getParentJobs;
      fixture.client.getParentJobs = async () => {
        const entries = await jobs();
        for (const entry of entries) {
          if (entry.name === "Prepare release npm artifacts") {
            entry.conclusion = conclusion;
          }
        }
        return entries;
      };
      await expect(
        continueFailed(fixture.plan, "77", fixture.client, { dryRun: true }),
      ).resolves.toMatchObject({ action: "would-rerun-parent" });
    },
  );

  it.each([
    [
      "mismatched",
      `Artifact dispatch npm target ${"c".repeat(40)}: https://github.com/${REPOSITORY}/actions/runs/81 (attempt 1)`,
    ],
    [
      "ambiguous",
      `Artifact dispatch npm target ${TARGET_SHA}: https://github.com/${REPOSITORY}/actions/runs/81 (attempt 1)\nArtifact dispatch npm target ${TARGET_SHA}: https://github.com/${REPOSITORY}/actions/runs/81 (attempt 1)`,
    ],
  ])("rejects producer target witness: %s", async (_label, dispatchLog) => {
    const fixture = artifactFixture();
    fixture.logs.dispatch = dispatchLog;
    await expect(continueFailed(fixture.plan, "77", fixture.client)).rejects.toThrow(
      "dispatch identity is unavailable or ambiguous",
    );
    expect(fixture.client.rerunParent).not.toHaveBeenCalled();
  });

  it.each(["parent", "child"])("rechecks the producer before %s mutation", async (target) => {
    const fixture = artifactFixture();
    const read = fixture.client.getRun.getMockImplementation()!;
    let childReads = 0;
    fixture.client.getRun.mockImplementation(async (id) => {
      if (target === "child" && id === "101") {
        if (++childReads === 2) {
          fixture.producer.head_sha = "c".repeat(40);
        }
        return runFor(child("normalCi", "101"), 1, "failure");
      }
      if (target === "parent" && id === "77") {
        fixture.producer.head_sha = "c".repeat(40);
      }
      return read(id);
    });
    if (target === "child") {
      fixture.client.getAttemptJobs = async () => [{ ...job("test", "failure"), id: 101 }];
    }
    await expect(continueFailed(fixture.plan, "77", fixture.client)).rejects.toThrow(
      "identity changed",
    );
    expect(fixture.client.rerunFailed).not.toHaveBeenCalled();
    expect(fixture.client.rerunParent).not.toHaveBeenCalled();
  });
  it("rejects deleted B admission before continuation can select rerun effects", async () => {
    const selected = child("normalCi", "101");
    const client = {
      ...preflightMethods([selected], (entry) => runFor(entry, 1, "failure")),
      getReleaseEvidenceClient: () => ({
        ...createReleaseEvidenceClient(REPOSITORY),
        getWorkflowSource: (_sha: string, sourcePath?: string) =>
          sourcePath === "scripts/lib/release-validation-waivers.json"
            ? emptyWaiverSource
            : 'env:\n  FULL_RELEASE_SOURCE_ADMISSION_CONTRACT: "1"\n  FULL_RELEASE_PUBLICATION_ADMISSION_CONTRACT: "1"\n',
      }),
      getAttemptJobs: vi.fn(async () => [job("test", "failure")]),
      getRun: vi.fn(async () => runFor(selected, 1, "failure")),
      rerunFailed: vi.fn(),
      rerunParent: vi.fn(),
    };
    await expect(continueFailed(plan([selected]), "77", client, { dryRun: true })).rejects.toThrow(
      "continuation admission differs from its immutable source workflow contract",
    );
    expect(client.getRun).not.toHaveBeenCalled();
    expect(client.rerunFailed).not.toHaveBeenCalled();
    expect(client.rerunParent).not.toHaveBeenCalled();
  });

  it.each([
    "Prepare release npm artifacts / Prepare publishable npm package",
    "Prepare release Docker artifacts / Seal prepared Docker images",
  ])("rejects rerunning a parent that owns publication artifacts from %s", async (name) => {
    const selected = withoutChildRunIdentity(child("normalCi", "101"));
    const client = preflightMethods([selected], (entry) => runFor(entry, 1, "failure"));
    await expect(
      preflightContinuation(plan([selected]), "77", {
        ...client,
        getParentJobs: async () => [
          { name, run_attempt: 1, status: "completed", conclusion: "success" },
        ],
      }),
    ).rejects.toThrow("parent-owned publication artifacts");
  });
  it("rejects parent-owned candidate artifacts before any GitHub access", async () => {
    const selected = withoutChildRunIdentity(child("normalCi", "101"));
    const parentOwnedPlan = {
      ...plan([selected]),
      candidate: { producer: { runId: "77" } },
    };
    let reads = 0;
    let mutations = 0;
    const read = async () => {
      reads += 1;
      throw new Error("unexpected GitHub read");
    };
    const mutate = async () => {
      mutations += 1;
    };

    await expect(
      continueFailed(parentOwnedPlan, "77", {
        getReleaseEvidenceClient: () => {
          reads += 1;
          throw new Error("unexpected evidence client");
        },
        getAttemptJobs: read,
        getJobLog: read,
        getParentJobs: read,
        getRun: read,
        getRunAttempt: read,
        repository: REPOSITORY,
        rerunFailed: mutate,
        rerunParent: mutate,
        verify: mutate,
      }),
    ).rejects.toThrow(
      "parent-owned sealed candidate artifacts do not survive parent reruns; start a fresh all-group FRV",
    );
    expect(reads).toBe(0);
    expect(mutations).toBe(0);
  });

  it("rejects fail-fast roots before any rerun mutation", async () => {
    const selected = child("normalCi", "101");
    let mutations = 0;
    const client = {
      ...preflightMethods([selected], (entry) => runFor(entry, 1, "failure"), {
        failFast: true,
      }),
      getAttemptJobs: async () => [job("test", "failure")],
      getRun: async () => runFor(selected, 1, "failure"),
      repository: REPOSITORY,
      rerunFailed: async () => {
        mutations += 1;
      },
      rerunParent: async () => {
        mutations += 1;
      },
      verify: async () => "{}",
    };
    await expect(continueFailed(plan([selected]), "77", client)).rejects.toThrow(
      "source full release root is not an exact fail-fast-disabled all-group target",
    );
    expect(mutations).toBe(0);
  });

  it("rejects parent provenance drift before mutation", async () => {
    const selected = child("normalCi", "101");
    let mutations = 0;
    const methods = preflightMethods([selected], (entry) => runFor(entry, 1, "failure"));
    await expect(
      continueFailed(plan([selected]), "77", {
        ...methods,
        getAttemptJobs: async () => [job("test", "failure")],
        getRun: async () => runFor(selected, 1, "failure"),
        getRunAttempt: async (runId: string) => {
          const run = await methods.getRunAttempt(runId);
          return runId === "77" ? { ...run, repository: { full_name: "someone/else" } } : run;
        },
        repository: REPOSITORY,
        rerunFailed: async () => {
          mutations += 1;
        },
      }),
    ).rejects.toThrow("source full release parent identity changed");
    expect(mutations).toBe(0);
  });

  it("rejects missing selected child identities before child reads or mutations", async () => {
    const first = withoutChildRunIdentity(child("pluginPrerelease", "202"));
    const second = withoutChildRunIdentity(child("normalCi", "101"));
    let downstreamReads = 0;
    let mutations = 0;
    const downstreamRead = async () => {
      downstreamReads += 1;
      throw new Error("unexpected downstream read");
    };
    const mutate = async () => {
      mutations += 1;
    };

    await expect(
      continueFailed(plan([first, second]), "77", {
        getReleaseEvidenceClient: () => ({
          ...createReleaseEvidenceClient(REPOSITORY),
          getWorkflowSource: () => emptyWaiverSource,
        }),
        getAttemptJobs: downstreamRead,
        getJobLog: downstreamRead,
        getParentJobs: async () => [
          {
            conclusion: "success",
            id: 1,
            name: "Resolve target ref",
            run_attempt: 1,
            status: "completed",
          },
        ],
        getRun: downstreamRead,
        getRunAttempt: async () => rootRun(),
        repository: REPOSITORY,
        rerunFailed: mutate,
        rerunParent: mutate,
        verify: mutate,
      }),
    ).rejects.toThrow(
      "selected FRV children did not record exact run IDs and attempts: normalCi, pluginPrerelease; start a fresh all-group FRV",
    );
    expect(downstreamReads).toBe(0);
    expect(mutations).toBe(0);
  });

  it("requires every selected child to be emitted by its exact parent job", async () => {
    const selected = child("normalCi", "101");
    await expect(
      preflightContinuation(plan([selected]), "77", {
        ...preflightMethods([selected], (entry) => runFor(entry, 1, "failure"), {
          childRunIdOverride: "999",
        }),
      }),
    ).rejects.toThrow("release child is not uniquely emitted by its parent job");
  });

  it("binds the normal CI dispatch scope to the plan's coverage policy", async () => {
    const selected = child("normalCi", "101");
    const stablePlan = { ...plan([selected]), coveragePolicy: "npm-stable-v1" };
    const methods = (scope: string) =>
      preflightMethods([selected], (entry) => runFor(entry, 1, "failure"), {
        ciReleaseScope: scope,
      });
    await expect(
      preflightContinuation(stablePlan, "77", methods("npm-stable")),
    ).resolves.toBeDefined();
    await expect(preflightContinuation(stablePlan, "77", methods("full"))).rejects.toThrow(
      "release normal CI dispatch scope differs from its coverage policy",
    );
  });
});

describe("FRV same-parent recovery", () => {
  it.each([
    ["matching current Q grant", true, false, 1, 1, true],
    ["removed current Q grant", false, false, 1, 1, false],
    ["unrelated failure", true, true, 1, 1, false],
    ["different original attempt", true, false, 2, 2, true],
    ["later failed attempt", true, false, 1, 2, true],
  ])(
    "classifies raw failures with %s only",
    async (_label, granted, unrelated, originalAttempt, effectiveAttempt, passed) => {
      const selected = {
        ...child("normalCi", "101"),
        runAttempt: originalAttempt,
        workflowSha: "c".repeat(40),
      };
      const currentPlan = {
        ...plan([selected]),
        targetVersion: "2099.1.1",
        trustedWorkflow: { ...plan([selected]).trustedWorkflow, sha: "d".repeat(40) },
      };
      const grant = {
        targetVersion: "2099.1.1",
        targetSha: TARGET_SHA,
        childRole: "normalCi",
        jobName: "synthetic known failure",
        reason: "Synthetic current-Q regression fixture",
      };
      const result = await inspectContinuation(currentPlan, {
        getReleaseEvidenceClient: () => ({
          ...createReleaseEvidenceClient(REPOSITORY),
          getWorkflowSource: (sha: string, sourcePath?: string) => {
            expect(sha).toBe(currentPlan.workflowSha);
            expect(sourcePath).toBe("scripts/lib/release-validation-waivers.json");
            return JSON.stringify({
              schema: "openclaw.release-validation-waivers/v1",
              waivers: granted ? [grant] : [],
            });
          },
        }),
        getRun: async () => runFor(selected, effectiveAttempt, "failure"),
        getAttemptJobs: async () => [
          job("synthetic known failure", "failure"),
          ...(unrelated ? [job("unrelated failure", "failure")] : []),
        ],
        repository: REPOSITORY,
      });
      expect(result.children[0]).toMatchObject({
        conclusion: "failure",
        plannedRunAttempt: originalAttempt,
        effectiveRunAttempt: effectiveAttempt,
        status: passed ? "passed" : "failed",
      });
    },
  );

  it("reports missing selected children without reading nonexistent runs", async () => {
    const selected = child("normalCi", "101");
    const missing = withoutChildRunIdentity(child("pluginPrerelease", "202"));
    const runReads: string[] = [];
    const attemptReads: Array<[string, number]> = [];
    const result = await inspectContinuation(plan([selected, missing]), {
      getAttemptJobs: async (runId: string, attempt: number) => {
        attemptReads.push([runId, attempt]);
        return [job("test")];
      },
      getRun: async (runId: string) => {
        runReads.push(runId);
        return runFor(selected, 1, "success");
      },
      repository: REPOSITORY,
      getReleaseEvidenceClient: preflightMethods([], () => ({})).getReleaseEvidenceClient,
    });

    expect(runReads).toEqual(["101"]);
    expect(attemptReads).toEqual([["101", 1]]);
    expect(result.children).toEqual([
      expect.objectContaining({ key: "normalCi", status: "passed" }),
      {
        compositeJobsSha256: "",
        conclusion: "",
        effectiveRunAttempt: null,
        key: "pluginPrerelease",
        passed: false,
        plannedRunAttempt: null,
        runId: "",
        status: "missing",
        url: "",
      },
    ]);
    expect(result.active).toEqual([]);
    expect(result.failed).toEqual([]);
    expect(result.missing).toEqual([result.children[1]]);
    expect(result.passed).toEqual([result.children[0]]);
  });

  it("reports the effective attempt and composite job evidence", async () => {
    const selected = child("normalCi", "101");
    const result = await inspectContinuation(plan([selected]), {
      getAttemptJobs: async (_runId: string, attempt: number) => [
        job("test", attempt === 1 ? "failure" : "success"),
      ],
      getRun: async () => runFor(selected, 2, "success"),
      repository: REPOSITORY,
      getReleaseEvidenceClient: preflightMethods([], () => ({})).getReleaseEvidenceClient,
    });
    expect(result.children[0]).toMatchObject({
      compositeJobsSha256: releaseCompositeJobsSha256({
        effectiveRunAttempt: 2,
        jobs: [
          {
            acceptedRunAttempt: 2,
            completedAt: "2026-08-22T00:01:00Z",
            conclusion: "success",
            name: "test",
            startedAt: "2026-08-22T00:00:00Z",
            status: "completed",
            url: "https://example.invalid/jobs/test",
          },
        ],
        plannedRunAttempt: 1,
      }),
      effectiveRunAttempt: 2,
      status: "passed",
    });
  });

  it("adopts an already-active newer child attempt without dispatching another rerun", async () => {
    const scenario = rerunScenario({
      childBefore: [
        [2, null],
        [2, "success"],
      ],
    });
    await withFastPolling(() =>
      expect(
        continueFailed(plan([scenario.selected]), "77", scenario.client),
      ).resolves.toMatchObject({ action: "reran-parent", finalRunId: "77" }),
    );
    expect(scenario.counters.posts.child).toBe(0);
  });

  it("reruns blocking children concurrently, preserves green children, then reruns the parent once", async () => {
    const first = child("normalCi", "101");
    const second = child("pluginPrerelease", "202");
    const green = child("releaseChecks", "303");
    const telegram = child("npmTelegram", "505");
    const selectedPlan = {
      ...plan([first, second, green, telegram]),
      candidate: { producer: { runId: "606" } },
      releaseProfile: "full",
    };
    const childRuns = new Map([
      ["101", { attempt: 1, conclusion: "failure" }],
      ["202", { attempt: 1, conclusion: "failure" }],
      ["303", { attempt: 1, conclusion: "success" }],
      ["505", { attempt: 1, conclusion: "failure" }],
    ]);
    const parent = { attempt: 1, conclusion: "failure" as string | null };
    const events: string[] = [];
    let parentReruns = 0;
    const controller = controllerClient(selectedPlan.children, childRuns, parent);
    const client = {
      ...controller,
      getParentJobs: async () => [
        ...(await controller.getParentJobs()),
        ...[
          "Prepare release npm artifacts",
          "Prepare release Docker artifacts",
          "Acquire full release candidate",
        ].map((name) => ({
          name,
          run_attempt: 1,
          status: "completed",
          conclusion: "success",
        })),
      ],
      rerunFailed: async (runId: string) => {
        events.push(`child:${runId}`);
        childRuns.set(runId, { attempt: 2, conclusion: "success" });
        await Promise.resolve();
      },
      rerunParent: async () => {
        parentReruns += 1;
        events.push("parent");
        parent.attempt = 2;
        parent.conclusion = "success";
      },
      verify: async (
        _runId: string,
        _plan: Record<string, unknown>,
        _deadline?: number,
        attempts?: Record<string, number>,
      ) => {
        expect(attempts?.["505"]).toBe(2);
        events.push("verify");
        return "{}";
      },
    };
    const result = await continueFailed(selectedPlan, "77", client);
    expect(result).toMatchObject({ action: "reran-parent", finalRunId: "77" });
    expect(events.slice(0, 3).toSorted()).toEqual(["child:101", "child:202", "child:505"]);
    expect(events).not.toContain("child:303");
    expect(result.status.children).toContainEqual(
      expect.objectContaining({
        key: "npmTelegram",
        conclusion: "success",
        passed: true,
        effectiveRunAttempt: 2,
      }),
    );
    expect(events.indexOf("parent")).toBeGreaterThan(events.indexOf("child:202"));
    expect(events.at(-1)).toBe("verify");
    expect(parentReruns).toBe(1);
  });

  it("reports waiting transitions, bounded heartbeats, and exact started attempts on stderr", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-22T07:08:09.000Z"));
    const started = Date.now();
    const selected = child("normalCi", "101");
    const childRuns = new Map<string, { attempt: number; conclusion: string | null }>([
      ["101", { attempt: 1, conclusion: null }],
    ]);
    const parent = { attempt: 1, conclusion: null as string | null };
    const base = controllerClient([selected], childRuns, parent);
    const stderr = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const stdout = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const client = {
      ...base,
      getRun: async (runId: string) => {
        const elapsed = Date.now() - started;
        const current = childRuns.get("101")!;
        current.conclusion =
          elapsed >= 390_000
            ? "success"
            : elapsed >= 360_000 && current.attempt === 1
              ? "failure"
              : null;
        parent.conclusion =
          elapsed >= 450_000
            ? "success"
            : elapsed >= 420_000 && parent.attempt === 1
              ? "failure"
              : null;
        const run = await base.getRun(runId);
        return runId === "101" && elapsed >= 30_000 && elapsed < 360_000
          ? { ...run, status: "queued" }
          : run;
      },
      rerunFailed: vi.fn(async () => {
        childRuns.get("101")!.attempt = 2;
      }),
      rerunParent: vi.fn(async () => {
        parent.attempt = 2;
      }),
      verify: vi.fn(async () => "{}"),
    };
    try {
      const result = continueFailed(plan([selected]), "77", client);
      await Promise.all([result, vi.advanceTimersByTimeAsync(480_000)]);
      const lines = stderr.mock.calls.map(([line]) => String(line));
      expect(lines).not.toHaveLength(0);
      expect(
        lines.every((line) =>
          /^\[frv continue\] 2026-08-22T07:\d{2}:\d{2}\.000Z \/ 2026-08-22 00:\d{2}:\d{2} PDT /.test(
            line,
          ),
        ),
      ).toBe(true);
      expect(
        lines.filter((line) => line.includes("waiting for normalCi run 101 attempt 1 in_progress")),
      ).toHaveLength(1);
      expect(
        lines.filter((line) => line.includes("waiting for normalCi run 101 attempt 1 queued")),
      ).toHaveLength(2);
      expect(lines).toEqual(
        expect.arrayContaining([
          expect.stringContaining("normalCi run 101 attempt 1 completed failure"),
          expect.stringContaining(
            "normalCi run 101 attempt 2 started https://github.com/openclaw/openclaw/actions/runs/101/attempts/2",
          ),
          expect.stringContaining("waiting for normalCi run 101 attempt 2 in_progress"),
          expect.stringContaining("waiting for parent 77 attempt 1 in_progress"),
          expect.stringContaining(
            "parent 77 attempt 2 started https://github.com/openclaw/openclaw/actions/runs/77/attempts/2",
          ),
          expect.stringContaining("parent 77 attempt 2 completed success"),
        ]),
      );
      expect(lines.filter((line) => line.includes(" started "))).toHaveLength(2);
      expect(client.rerunFailed).toHaveBeenCalledExactlyOnceWith("101");
      expect(client.rerunParent).toHaveBeenCalledExactlyOnceWith("77");
      expect(stdout).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it("retries each terminal child while the parent and other child attempts are still active", async () => {
    const first = child("normalCi", "101");
    const second = child("pluginPrerelease", "202");
    const children = [first, second];
    const childRuns = new Map<string, { attempt: number; conclusion: string | null }>([
      ["101", { attempt: 1, conclusion: "failure" }],
      ["202", { attempt: 1, conclusion: null }],
    ]);
    const parent = { attempt: 1, conclusion: null as string | null };
    const events: string[] = [];
    const client = {
      ...controllerClient(children, childRuns, parent),
      rerunFailed: async (runId: string) => {
        expect(parent.conclusion).toBeNull();
        events.push(runId);
        if (runId === "101") {
          expect(childRuns.get("202")?.conclusion).toBeNull();
          childRuns.set("101", { attempt: 2, conclusion: null });
          childRuns.set("202", { attempt: 1, conclusion: "failure" });
        } else {
          expect(childRuns.get("101")?.conclusion).toBeNull();
          childRuns.set("101", { attempt: 2, conclusion: "success" });
          childRuns.set("202", { attempt: 2, conclusion: "success" });
          parent.conclusion = "failure";
        }
      },
      rerunParent: async () => {
        events.push("parent");
        parent.attempt = 2;
        parent.conclusion = "success";
      },
      verify: vi.fn(async () => "{}"),
    };
    vi.useFakeTimers();
    try {
      const result = expect(
        continueFailed(plan(children), "77", client, {
          operationDeadline: Date.now() + 100,
        }),
      ).resolves.toMatchObject({
        action: "reran-parent",
        reruns: [
          { child: "normalCi", sourceRunAttempt: 1, runAttempt: 2 },
          { child: "pluginPrerelease", sourceRunAttempt: 1, runAttempt: 2 },
        ],
      });
      await Promise.all([result, vi.advanceTimersByTimeAsync(60_000)]);
    } finally {
      vi.useRealTimers();
    }
    expect(events).toEqual(["101", "202", "parent"]);
    expect(client.verify).toHaveBeenCalledOnce();
  });

  it("exits when a rerun child fails again instead of idling on an active sibling", async () => {
    const first = child("normalCi", "101");
    const sibling = child("pluginPrerelease", "202");
    const childRuns = new Map<string, { attempt: number; conclusion: string | null }>([
      ["101", { attempt: 1, conclusion: "failure" }],
      ["202", { attempt: 1, conclusion: null }],
    ]);
    const client = {
      ...controllerClient([first, sibling], childRuns, { attempt: 1, conclusion: null }),
      rerunFailed: vi.fn(async () => {
        childRuns.set("101", { attempt: 2, conclusion: "failure" });
      }),
      rerunParent: vi.fn(),
      verify: vi.fn(),
    };
    await withFastPolling(() =>
      expect(
        continueFailed(plan([first, sibling]), "77", client, {
          operationDeadline: Date.now() + 2_000,
        }),
      ).rejects.toThrow(
        "child normalCi failed again on attempt 2; rerun budget remaining 0; rerun pnpm frv continue --failed --run 77 to retry",
      ),
    );
    expect(client.rerunFailed).toHaveBeenCalledExactlyOnceWith("101");
    expect(childRuns.get("202")?.conclusion).toBeNull();
    expect(client.rerunParent).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "reruns the exact carried failed job once, including ambiguous response=%s",
    async (ambiguous) => {
      const selected = child("normalCi", "101");
      const childRuns = new Map([["101", { attempt: 2, conclusion: "failure" }]]);
      const parent = { attempt: 1, conclusion: "failure" };
      const client = {
        ...controllerClient([selected], childRuns, parent),
        getAttemptJobs: async (_runId: string, attempt: number) =>
          attempt === 1
            ? [
                { ...job("selected", "failure"), id: 11, run_id: 101, run_attempt: 1 },
                { ...job("unrelated", "failure"), id: 12, run_id: 101, run_attempt: 1 },
              ]
            : attempt === 2
              ? [job("other", "success")]
              : [job("selected", "success")],
        rerunJob: vi.fn(async () => {
          childRuns.set("101", { attempt: 3, conclusion: "failure" });
          if (ambiguous) {
            throw Object.assign(new Error("read ECONNRESET after dispatch"), {
              code: "ECONNRESET",
            });
          }
        }),
        rerunFailed: vi.fn(async () => {
          throw new Error("HTTP 403: targeted job must not use failed-jobs API");
        }),
        rerunParent: vi.fn(),
        verify: vi.fn(),
      };
      await expect(
        continueFailed(plan([selected]), "77", client, {
          job: "normalCi:selected",
        }),
      ).rejects.toThrow("child normalCi failed again on attempt 3; rerun budget remaining 0");
      expect(client.rerunJob).toHaveBeenCalledExactlyOnceWith(11);
      expect(client.rerunFailed).not.toHaveBeenCalled();
      expect(client.rerunParent).not.toHaveBeenCalled();
    },
  );

  it("returns an accepted targeted-job receipt without following the new attempt", async () => {
    const warning = vi.fn();
    const selected = child("normalCi", "101");
    const childRuns = new Map([["101", { attempt: 1, conclusion: "failure" }]]);
    const parent = { attempt: 1, conclusion: "failure" };
    const client = {
      ...controllerClient([selected], childRuns, parent),
      getAttemptJobs: async (_runId: string, attempt: number) => [
        {
          ...job("selected", "failure"),
          id: 11,
          run_id: 101,
          run_attempt: attempt,
        },
      ],
      rerunJob: vi.fn(async () => {
        childRuns.set("101", { attempt: 2, conclusion: "failure" });
      }),
      rerunFailed: vi.fn(),
      rerunParent: vi.fn(),
      verify: vi.fn(),
    };

    await expect(
      continueFailed(plan([selected]), "77", client, {
        job: "normalCi:selected",
        noFollow: true,
        log: (line: string) => {
          if (line.includes("cancelling the rerun")) {
            warning(line);
          }
        },
      }),
    ).resolves.toMatchObject({
      action: "rerun-accepted",
      continueCommand: "pnpm frv continue --failed --run 77",
      nextCommand: "pnpm frv watch --run 77",
      receipt: {
        acceptedRunAttempt: 1,
        child: "normalCi",
        jobId: 11,
        jobName: "selected",
        parentRunId: "77",
        runAttempt: 2,
        runId: "101",
        sourceRunAttempt: 1,
      },
    });
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("normalCi run 101 attempt 1"));
    expect(warning).toHaveBeenCalledBefore(client.rerunJob);
    expect(client.rerunJob).toHaveBeenCalledExactlyOnceWith(11);
    expect(client.rerunParent).not.toHaveBeenCalled();
    expect(client.verify).not.toHaveBeenCalled();
  });

  it("waits only for the selected child before sending a targeted job rerun and reseals afterward", async () => {
    const selected = child("normalCi", "101");
    const sibling = child("pluginPrerelease", "202");
    const childRuns = new Map<string, { attempt: number; conclusion: string | null }>([
      ["101", { attempt: 1, conclusion: null }],
      ["202", { attempt: 1, conclusion: null }],
    ]);
    const parent = { attempt: 1, conclusion: null as string | null };
    const controller = controllerClient([selected, sibling], childRuns, parent);
    let selectedReads = 0;
    const client = {
      ...controller,
      getRun: async (runId: string) => {
        if (runId === "101" && ++selectedReads === 2) {
          childRuns.set("101", { attempt: 1, conclusion: "failure" });
        }
        return controller.getRun(runId);
      },
      getAttemptJobs: async (runId: string, attempt: number) => [
        {
          ...job("selected", attempt === 1 && runId === "101" ? "failure" : "success"),
          id: 11,
          run_id: Number(runId),
          run_attempt: attempt,
        },
      ],
      rerunJob: vi.fn(async () => {
        expect(childRuns.get("202")?.conclusion).toBeNull();
        expect(parent.conclusion).toBeNull();
        childRuns.set("101", { attempt: 2, conclusion: "success" });
        childRuns.set("202", { attempt: 1, conclusion: "success" });
        parent.conclusion = "failure";
      }),
      rerunFailed: vi.fn(),
      rerunParent: vi.fn(async () => {
        parent.attempt = 2;
        parent.conclusion = "success";
      }),
      verify: vi.fn(async () => "{}"),
    };
    vi.useFakeTimers();
    try {
      const result = expect(
        continueFailed(plan([selected, sibling]), "77", client, {
          job: "normalCi:selected",
          operationDeadline: Date.now() + 60_000,
        }),
      ).resolves.toMatchObject({
        action: "reran-parent",
        reruns: [{ jobId: 11, jobName: "selected", sourceRunAttempt: 1, runAttempt: 2 }],
      });
      await Promise.all([result, vi.advanceTimersByTimeAsync(60_000)]);
    } finally {
      vi.useRealTimers();
    }
    expect(client.rerunJob).toHaveBeenCalledExactlyOnceWith(11);
    expect(client.rerunFailed).not.toHaveBeenCalled();
    expect(client.rerunParent).toHaveBeenCalledExactlyOnceWith("77");
  });

  it.each([
    ["normalCi", "success"],
    ["normalCi", "neutral"],
    ["npmTelegram", "failure"],
  ])("honors exact job eligibility independently of %s child policy", async (key, conclusion) => {
    const selected = child(key, "101");
    const selectedPlan = { ...plan([selected]), releaseProfile: "full" };
    const childRuns = new Map([["101", { attempt: 1, conclusion }]]);
    const parent = { attempt: 1, conclusion: "success" };
    const client = {
      ...controllerClient([selected], childRuns, parent),
      getAttemptJobs: async (_id: string, attempt: number) => [
        {
          ...job("selected", attempt === 1 ? conclusion : "success"),
          id: 11,
          run_id: 101,
          run_attempt: attempt,
        },
      ],
      rerunJob: vi.fn(async () => {
        childRuns.set("101", { attempt: 2, conclusion: "success" });
      }),
      rerunFailed: vi.fn(),
      rerunParent: vi.fn(async () => {
        parent.attempt = 2;
      }),
      verify: vi.fn(async () => "{}"),
    };
    const result = continueFailed(selectedPlan, "77", client, { job: `${key}:selected` });
    await expect(result).resolves.toMatchObject({ action: "reran-parent" });
    expect(client.rerunJob).toHaveBeenCalledExactlyOnceWith(11);
    expect(client.rerunFailed).not.toHaveBeenCalled();
  });

  it.each(["attempt", "triggering actor"])(
    "revalidates the selected child %s immediately before its targeted mutation",
    async (change) => {
      const scenario = rerunScenario({
        childBefore: [
          [1, "failure"],
          [1, "failure"],
          change === "attempt"
            ? [2, "success"]
            : [1, "failure", undefined, undefined, "other-operator"],
        ],
      });
      const client = {
        ...scenario.client,
        getAttemptJobs: async (_id: string, attempt: number) => [
          {
            ...job("test", attempt === 1 ? "failure" : "success"),
            id: 11,
            run_id: 101,
            run_attempt: attempt,
          },
        ],
        rerunJob: vi.fn(async () => {
          throw new Error("HTTP 403: unexpected job dispatch");
        }),
      };
      await expect(
        continueFailed(plan([scenario.selected]), "77", client, { job: "normalCi:test" }),
      ).rejects.toThrow("child 101 changed before rerun dispatch");
      expect(client.rerunJob).not.toHaveBeenCalled();
    },
  );

  it("recovers only the real cancelled execution behind ghost copies and retains original successes", async () => {
    const scenario = rerunScenario({
      childSource: [2, "cancelled"],
      childAfter: [[3, null, "in_progress"]],
    });
    const original = {
      ...job("unaffected", "success"),
      id: 10,
      runner_id: 1,
      runner_name: "runner-1",
    };
    const failed = { ...job("test", "failure"), id: 11, runner_id: 2, runner_name: "runner-2" };
    const cancelled = {
      ...job("test", "cancelled"),
      id: 21,
      runner_id: 3,
      runner_name: "runner-3",
      html_url: "https://example.invalid/jobs/21",
      started_at: "2026-08-22T01:00:00Z",
      completed_at: "2026-08-22T01:01:00Z",
    };
    const ghost = {
      ...cancelled,
      id: 22,
      runner_id: null,
      runner_name: null,
      status: "queued",
      conclusion: null,
      completed_at: null,
    };
    const retry = {
      ...cancelled,
      id: 31,
      status: "in_progress",
      conclusion: null,
      completed_at: null,
    };
    const rerunJob = vi.fn(scenario.client.rerunJob);
    const client = {
      ...scenario.client,
      rerunJob,
      getAttemptJobs: async (_runId: string, attempt: number) =>
        attempt === 1
          ? [original, failed]
          : attempt === 2
            ? [
                { ...original, id: 20, html_url: "https://example.invalid/jobs/20" },
                ghost,
                cancelled,
                { ...ghost, id: 23 },
              ]
            : [{ ...ghost, id: 32 }, retry],
    };
    const before = await inspectContinuation(plan([scenario.selected]), client);
    expect(before.children[0]).toMatchObject({
      status: "failed",
      conclusion: "cancelled",
      jobs: [
        expect.objectContaining({
          name: "test",
          conclusion: "cancelled",
          acceptedRunAttempt: 2,
          url: cancelled.html_url,
        }),
        expect.objectContaining({
          name: "unaffected",
          conclusion: "success",
          acceptedRunAttempt: 1,
          url: original.html_url,
        }),
      ],
    });
    const result = await continueFailed(plan([scenario.selected]), "77", client, {
      job: "normalCi:test",
      noFollow: true,
    });
    expect(result).toMatchObject({
      action: "rerun-accepted",
      reruns: [expect.objectContaining({ jobId: 21, runAttempt: 3 })],
    });
    expect(rerunJob).toHaveBeenCalledExactlyOnceWith(21);
    expect(scenario.counters.posts).toEqual({ child: 1, parent: 0 });
  });

  it.each(["conclusion", "run_id", "run_attempt", "duplicate"])(
    "rejects changed %s job evidence before a targeted POST",
    async (change) => {
      const selected = child("normalCi", "101");
      const scenario = rerunScenario({});
      let reads = 0;
      const client = {
        ...scenario.client,
        getAttemptJobs: async () => {
          const raw = { ...job("test", "failure"), id: 11, run_id: 101, run_attempt: 1 };
          if (++reads > 1) {
            if (change === "duplicate") {
              return [raw, { ...raw, id: 12 }];
            }
            Reflect.set(raw, change, change === "conclusion" ? "success" : 999);
          }
          return [raw];
        },
        rerunJob: vi.fn(),
      };
      await expect(
        continueFailed(plan([selected]), "77", client, { job: "normalCi:test" }),
      ).rejects.toThrow(change === "duplicate" ? "duplicate job identity" : "job identity changed");
      expect(client.rerunJob).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["settles", "normalCi", "success"],
    ["persists", "normalCi", "success"],
    ["attempt changes", "normalCi", "success"],
    ["attempt changes after jobs", "normalCi", "success"],
    ["settles", "releaseChecks", "failure"],
  ])(
    "bounds duplicate job materialization when it %s for %s with %s",
    async (outcome, key, conclusion) => {
      const selected = child(key, "101");
      let latestReads = 0;
      const client = {
        getRun: async () =>
          runFor(
            selected,
            (outcome === "attempt changes" && latestReads > 0) ||
              (outcome === "attempt changes after jobs" && latestReads > 1)
              ? 3
              : 2,
            conclusion,
          ),
        getAttemptJobs: async (_runId: string, attempt: number) => {
          const jobs = [job("test", attempt === 1 ? "failure" : conclusion)];
          if (attempt === 2 && (++latestReads === 1 || outcome === "persists")) {
            jobs.push(job("test"));
          }
          return jobs;
        },
        repository: REPOSITORY,
        getReleaseEvidenceClient: preflightMethods([], () => ({})).getReleaseEvidenceClient,
      };
      vi.useFakeTimers();
      vi.stubEnv("OPENCLAW_FRV_RECONCILE_TIMEOUT_MS", "100");
      vi.stubEnv("OPENCLAW_FRV_POLL_MS", "50");
      try {
        const inspection = inspectContinuation(plan([selected]), client);
        const result =
          outcome === "settles"
            ? expect(inspection).resolves.toMatchObject({
                children: [
                  {
                    effectiveRunAttempt: 2,
                    status: conclusion === "success" ? "passed" : "failed",
                  },
                ],
              })
            : expect(inspection).rejects.toThrow(
                outcome === "persists"
                  ? "duplicate job identity: test; conflicting job identities"
                  : "changed during attempt materialization",
              );
        await Promise.all([result, vi.advanceTimersByTimeAsync(60_000)]);
      } finally {
        vi.useRealTimers();
        vi.unstubAllEnvs();
      }
      expect(latestReads).toBe(outcome === "attempt changes" ? 1 : 2);
    },
  );

  it("caps continuation materialization reads at the operation deadline", async () => {
    const scenario = rerunScenario({ childSource: [2, "failure"] });
    const readTimes: number[] = [];
    const client = {
      ...scenario.client,
      getRun: async (runId: string) => {
        readTimes.push(Date.now());
        return scenario.client.getRun(runId);
      },
      getAttemptJobs: async (_runId: string, attempt: number) =>
        attempt === 2 ? [job("test", "failure"), job("test", "failure")] : [job("test")],
    };
    vi.useFakeTimers();
    vi.stubEnv("OPENCLAW_FRV_RECONCILE_TIMEOUT_MS", "10");
    try {
      const operationDeadline = Date.now() + 5;
      const result = expect(
        continueFailed(plan([scenario.selected]), "77", client, { operationDeadline }),
      ).rejects.toThrow("duplicate job identity");
      await Promise.all([result, vi.advanceTimersByTimeAsync(20)]);
      expect(Math.max(...readTimes)).toBeLessThan(operationDeadline);
      expect(scenario.counters.posts).toEqual({ child: 0, parent: 0 });
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });

  it("does not rerun a parent that already seals the recovered child attempt", async () => {
    const selected = child("normalCi", "101");
    const childRuns = new Map([["101", { attempt: 1, conclusion: "failure" as string | null }]]);
    const parent = { attempt: 1, conclusion: "success" as string | null };
    const posts = { child: 0, parent: 0 };
    let sealedChildAttempt = 1;
    const client = {
      ...controllerClient([selected], childRuns, parent),
      rerunFailed: async () => {
        posts.child += 1;
        childRuns.set("101", { attempt: 2, conclusion: "success" });
      },
      rerunParent: async () => {
        posts.parent += 1;
        parent.attempt += 1;
        parent.conclusion = "success";
        sealedChildAttempt = childRuns.get("101")!.attempt;
      },
      verifySeal: async (
        _runId: string,
        _plan: Record<string, unknown>,
        _deadline: number,
        attempts: Record<string, number>,
      ) => attempts["101"] === sealedChildAttempt,
      verify: async (
        _runId: string,
        _plan: Record<string, unknown>,
        _deadline?: number,
        attempts?: Record<string, number>,
      ) => {
        expect(attempts?.["101"]).toBe(sealedChildAttempt);
        return "{}";
      },
    };

    await expect(continueFailed(plan([selected]), "77", client)).resolves.toMatchObject({
      action: "reran-parent",
    });
    await expect(continueFailed(plan([selected]), "77", client)).resolves.toMatchObject({
      action: "verified-parent",
    });
    expect(posts).toEqual({ child: 1, parent: 1 });
  });

  it.each(["child", "parent"])("reconciles a write-once %s rerun", async (target) => {
    const transportError = Object.assign(new Error("read ECONNRESET after dispatch"), {
      code: "ECONNRESET",
    });
    const scenario = rerunScenario(
      target === "child"
        ? {
            childAfter: [
              [1, null, "queued"],
              [1, null, undefined, undefined, "release-operator"],
              [2, "success"],
            ],
            childError: transportError,
          }
        : {
            childSource: [1, "success"],
            parentAfter: [
              [1, null, "queued"],
              [1, null],
              [2, "success"],
            ],
            parentError: transportError,
            parentSource: [1, "failure"],
          },
    );
    await withFastPolling(() =>
      expect(
        continueFailed(plan([scenario.selected]), "77", scenario.client),
      ).resolves.toMatchObject({ action: "reran-parent" }),
    );
    expect(
      target === "child" ? scenario.counters.posts.child : scenario.counters.posts.parent,
    ).toBe(1);
    expect(scenario.counters.verifies).toBe(1);
  });

  it.each(["child", "parent"] as const)(
    "handles a 502 with no newer %s attempt conservatively",
    async (target) => {
      const selected = child("normalCi", "101");
      const childRuns = new Map([
        ["101", { attempt: 1, conclusion: target === "child" ? "failure" : "success" }],
      ]);
      const parent = { attempt: 1, conclusion: target === "parent" ? "failure" : "success" };
      const base = controllerClient([selected], childRuns, parent);
      const posts = { child: 0, parent: 0 };
      const serverError = Object.assign(new Error("gh api failed"), {
        stderr: "gh: request failed (HTTP 502)",
      });
      const client = {
        ...base,
        rerunFailed: async () => {
          posts.child += 1;
          if (target === "child" && posts.child === 1) {
            throw serverError;
          }
          childRuns.set("101", { attempt: 2, conclusion: "success" });
        },
        rerunParent: async () => {
          posts.parent += 1;
          if (target === "parent" && posts.parent === 1) {
            throw serverError;
          }
          parent.attempt = 2;
          parent.conclusion = "success";
        },
        verify: async () => "{}",
      };
      await withFastPolling(async () => {
        const result = expect(continueFailed(plan([selected]), "77", client));
        if (target === "child") {
          await result.rejects.toThrow(
            "rerun mutation did not produce an observable newer attempt for 101",
          );
        } else {
          await result.resolves.toMatchObject({ action: "reran-parent" });
        }
      }, "5");
      expect(posts[target]).toBe(target === "child" ? 1 : 2);
    },
  );

  it("keeps exact-terminal parent admission before dispatch", async () => {
    const scenario = rerunScenario({
      childSource: [1, "success"],
      parentBefore: [
        [1, "failure"],
        [1, "failure"],
        [2, null],
      ],
      parentSource: [1, "failure"],
    });
    await expect(continueFailed(plan([scenario.selected]), "77", scenario.client)).rejects.toThrow(
      "rerun source 77 is no longer the exact terminal run",
    );
    expect(scenario.counters.posts.parent).toBe(0);
  });

  it("binds mutation reconciliation to the original actor", async () => {
    const scenario = rerunScenario({
      childAfter: [[2, "success", undefined, "other-actor"]],
    });
    await expect(continueFailed(plan([scenario.selected]), "77", scenario.client)).rejects.toThrow(
      "rerun source 101 changed during mutation reconciliation",
    );
  });

  it.each([
    ["missing", 1, undefined, "101 run attempt must be a positive integer"],
    ["zero", 1, 0, "101 run attempt must be a positive integer"],
    ["regressed", 2, 1, "rerun source 101 attempt regressed"],
    ["skipped", 1, 3, "controller-owned run 101 advanced past attempt 2"],
  ])("rejects a %s child attempt", async (_label, sourceAttempt, observedAttempt, error) => {
    const scenario = rerunScenario({
      childAfter: [[observedAttempt, "success"]],
      childSource: [sourceAttempt, "failure"],
    });
    await expect(continueFailed(plan([scenario.selected]), "77", scenario.client)).rejects.toThrow(
      error,
    );
  });

  it("reconciles an ambiguous peer before surfacing a hard child mutation failure", async () => {
    const first = child("normalCi", "101");
    const second = child("pluginPrerelease", "202");
    const childRuns = new Map([
      ["101", { attempt: 1, conclusion: "failure" }],
      ["202", { attempt: 1, conclusion: "failure" }],
    ]);
    const parent = { attempt: 1, conclusion: "success" as string | null };
    const base = controllerClient([first, second], childRuns, parent);
    const calls: string[] = [];
    let dispatched = false;
    let hardRunReads = 0;
    const client = {
      ...base,
      getRun: async (runId: string) => {
        if (dispatched && runId === "202") {
          hardRunReads += 1;
        }
        return base.getRun(runId);
      },
      rerunFailed: async (runId: string) => {
        dispatched = true;
        calls.push(runId);
        if (runId === "101") {
          childRuns.set(runId, { attempt: 2, conclusion: "success" });
          throw new Error("HTTP 502 after dispatch");
        }
        throw new Error("HTTP 403: workflow rerun forbidden");
      },
      rerunParent: async () => {},
      verify: async () => "{}",
    };
    await expect(continueFailed(plan([first, second]), "77", client)).rejects.toThrow("HTTP 403");
    expect(calls.toSorted()).toEqual(["101", "202"]);
    expect(hardRunReads).toBe(0);
  });

  it.each([
    ["child", "101"],
    ["parent", "77"],
  ])("rejects %s attempt advancement before verification", async (target, targetRunId) => {
    const advancingStates = [
      [2, null],
      [2, "success"],
      [3, "success"],
    ] satisfies ScenarioState[];
    const scenario = rerunScenario(
      target === "child"
        ? { childAfter: advancingStates }
        : {
            childSource: [1, "success"],
            parentAfter: advancingStates,
            parentSource: [1, "failure"],
          },
    );
    await expect(continueFailed(plan([scenario.selected]), "77", scenario.client)).rejects.toThrow(
      `controller-owned run ${targetRunId} advanced past attempt 2`,
    );
    expect(scenario.counters.verifies).toBe(0);
  });

  it("freezes every selected and reused parent attempt for final verification", async () => {
    const scenario = rerunScenario({ childSource: [1, "success"] });
    const reusedPlan = validateReleaseExecutionPlanArtifact(
      executionPlanArtifact({
        children: [scenario.selected],
        evidenceReuse: {
          changedPaths: [],
          evidenceSha: TARGET_SHA,
          policy: "exact-target-full-validation-v1",
          requested: true,
          rootRunId: "88",
          runUrl: `https://github.com/${REPOSITORY}/actions/runs/88`,
          selectedRunId: "88",
          sourceManifest: { runAttempt: 3, runId: "88", targetSha: TARGET_SHA },
        },
      }),
    );
    const getRun = scenario.client.getRun;
    let expectedRunAttempts: Record<string, number> | undefined;
    const client = {
      ...scenario.client,
      getRun: async (runId: string) => {
        if (runId === "88") {
          return { ...rootRun(3, "success"), id: Number(runId) };
        }
        return getRun(runId);
      },
      verify: async (
        _runId: string,
        _plan: Record<string, unknown>,
        _deadline?: number,
        attempts?: Record<string, number>,
      ) => {
        expectedRunAttempts = attempts;
        return "{}";
      },
    };

    await expect(continueFailed(reusedPlan, "77", client)).resolves.toMatchObject({
      action: "verified-parent",
    });
    expect(expectedRunAttempts).toEqual({ "77": 1, "88": 3, "101": 1 });
  });

  it("fails closed without another POST when provenance changes during reconciliation", async () => {
    const scenario = rerunScenario({
      childAfter: [[1, "failure", undefined, undefined, undefined, "f".repeat(40)]],
      childError: new Error("HTTP 502 before dispatch"),
    });
    await withFastPolling(() =>
      expect(continueFailed(plan([scenario.selected]), "77", scenario.client)).rejects.toThrow(
        "rerun source 101 changed during mutation reconciliation",
      ),
    );
    expect(scenario.counters.posts.child).toBe(1);
  });
});

describe("FRV manual retry admission", () => {
  it("checks common parent provenance after all final child reads and before any POST", async () => {
    const children = [child("normalCi", "101"), child("pluginPrerelease", "202")];
    const childRuns = new Map(
      children.map((entry) => [entry.runId, { attempt: 1, conclusion: "failure" }]),
    );
    const parent = { attempt: 1, conclusion: "failure" as string | null };
    const base = controllerClient(children, childRuns, parent);
    let parentSha = SHA;
    let siblingReads = 0;
    const client = {
      ...base,
      getRun: async (id: string) => {
        const run = await base.getRun(id);
        if (id === "202" && ++siblingReads === 3) {
          parentSha = "f".repeat(40);
        }
        return { ...run, ...(id === "77" ? { head_sha: parentSha } : {}) };
      },
      rerunFailed: vi.fn(async () => {
        throw new Error("unexpected mutation");
      }),
      rerunParent: vi.fn(async () => {
        throw new Error("unexpected mutation");
      }),
    };
    await expect(continueFailed(plan(children), "77", client)).rejects.toMatchObject({
      code: "FRV_PARENT_PROVENANCE",
    });
    expect(client.rerunFailed).not.toHaveBeenCalled();
    expect(client.rerunParent).not.toHaveBeenCalled();
  });
});

describe("FRV child rerun", () => {
  const producer = "install_smoke_release_checks / installer_smoke_candidate_payload";

  it("sends one exact-job rerun, verifies the new attempt, and records an audit line", async () => {
    const scenario = rerunScenario({});
    const audit = vi.fn();
    await expect(
      continueFailed(plan([scenario.selected]), "77", scenario.client, {
        audit,
        child: "101",
        log: vi.fn(),
      }),
    ).resolves.toMatchObject({
      action: "reran-child",
      reruns: [{ child: "normalCi", failedJobs: ["test"], mode: "single-job", runAttempt: 2 }],
    });
    expect(scenario.counters.posts).toEqual({ child: 1, parent: 0 });
    expect(audit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        maxAttempts: 2,
        parentRunId: "77",
        runId: "101",
        sourceRunAttempt: 1,
      }),
    );
  });

  it("recovers only a failed receipt after passing workloads, then requires resealed acceptance", async () => {
    const publisher = "Seal full release child evidence / Seal child receipt";
    const selected = child("normalCi", "101");
    const childRuns = new Map([["101", { attempt: 1, conclusion: "success" }]]);
    const parent = { attempt: 1, conclusion: "failure" };
    const client = {
      ...controllerClient([selected], childRuns, parent),
      getAttemptJobs: async (_id: string, attempt: number) => [
        ...(attempt === 1 ? [{ ...job("workload"), id: 11, run_id: 101, run_attempt: 1 }] : []),
        {
          ...job(publisher, attempt === 1 ? "failure" : "success"),
          id: 12 + attempt,
          run_id: 101,
          run_attempt: attempt,
        },
      ],
      rerunJob: vi.fn(async () => {
        childRuns.set("101", { attempt: 2, conclusion: "success" });
      }),
      rerunFailed: vi.fn(),
      rerunParent: vi.fn(async () => {
        parent.attempt = 2;
        parent.conclusion = "success";
      }),
      verify: vi.fn(async () => "sealed accepted evidence"),
    };
    await expect(
      continueFailed(plan([selected]), "77", client, {
        child: "normalCi",
        dryRun: true,
      }),
    ).resolves.toMatchObject({ action: "would-rerun", childRerun: { mode: "receipt" } });
    await expect(
      continueFailed(plan([selected]), "77", client, {
        child: "normalCi",
        log: vi.fn(),
      }),
    ).resolves.toMatchObject({
      action: "reran-child",
      reruns: [{ mode: "receipt", jobId: 13, sourceRunAttempt: 1, runAttempt: 2 }],
    });
    expect(client.rerunJob).toHaveBeenCalledExactlyOnceWith(13);
    expect(client.rerunFailed).not.toHaveBeenCalled();
    expect(client.verify).not.toHaveBeenCalled();
    await expect(continueFailed(plan([selected]), "77", client)).resolves.toMatchObject({
      action: "reran-parent",
      finalRunId: "77",
    });
    expect(client.rerunJob).toHaveBeenCalledOnce();
    expect(client.rerunFailed).not.toHaveBeenCalled();
    expect(client.verify).toHaveBeenCalledOnce();
  });

  it("refuses a rerun beyond the attempt budget before any POST", async () => {
    const scenario = rerunScenario({ childSource: [2, "failure"], childAfter: [[3, "success"]] });
    await expect(
      continueFailed(plan([scenario.selected]), "77", scenario.client, { child: "normalCi" }),
    ).rejects.toThrow("normalCi already used 2 of 2 attempts");
    expect(scenario.counters.posts.child).toBe(0);
    await expect(
      continueFailed(plan([scenario.selected]), "77", scenario.client, {
        child: "normalCi",
        log: vi.fn(),
        maxAttempts: 3,
      }),
    ).resolves.toMatchObject({ action: "reran-child", reruns: [{ runAttempt: 3 }] });
  });

  it("keeps install-smoke payload verifiers independent of the consumer run attempt", () => {
    const installSmoke = parseYaml(
      readFileSync(".github/workflows/install-smoke-reusable.yml", "utf8"),
    ) as { jobs: Record<string, { steps?: { run?: string }[] }> };
    expect(
      new Set(
        Object.entries(installSmoke.jobs)
          .filter(([, entry]) =>
            entry.steps?.some(
              (step) =>
                step.run?.includes("install-smoke-candidate-payload.mts verify") &&
                step.run.includes('--run-attempt "$GITHUB_RUN_ATTEMPT"'),
            ),
          )
          .map(([id]) => id),
      ),
    ).toEqual(new Set());
  });

  it.each([
    ["a failed consumer", ["installer_smoke_update", "installer_smoke"]],
    [
      "a failed upstream image whose rerun re-executes a consumer",
      ["installer_smoke_update_image", "root_dockerfile_image", "installer_smoke"],
    ],
    [
      "a failed root image whose rerun reaches only the status aggregate",
      ["root_dockerfile_image", "root_dockerfile_image_ready", "installer_smoke"],
    ],
    ["a failed Bun consumer that verifies the producer attempt", ["bun_global_install_smoke"]],
  ])("refuses a duplicate-prone multi-job install-smoke rerun for %s", (_case, failed) => {
    const jobs = [
      job(producer),
      ...failed.map((name) => job(`install_smoke_release_checks / ${name}`, "failure")),
      job("Verify release checks", "failure"),
    ];
    expect(() => planReleaseChildRerun({ childKey: "releaseChecks", jobs })).toThrow(
      "refusing a multi-job rerun because GitHub can create persistent duplicate jobs",
    );
  });

  it("continue --failed refuses multiple failed install-smoke jobs before mutation", async () => {
    const failed = [
      "install_smoke_release_checks / installer_smoke_update_image",
      "install_smoke_release_checks / root_dockerfile_image",
      "install_smoke_release_checks / installer_smoke",
      "Verify release checks",
    ];
    const scenario = rerunScenario({});
    const client = {
      ...scenario.client,
      getAttemptJobs: async (_runId: string, attempt: number) => [
        { ...job(producer), id: 1 },
        ...failed.map((name, index) =>
          Object.assign(job(name, attempt === 1 ? "failure" : "success"), { id: index + 2 }),
        ),
      ],
      rerunFailed: vi.fn(async () => scenario.client.rerunFailed()),
    };
    await expect(
      continueFailed(plan([scenario.selected]), "77", client, { dryRun: true }),
    ).rejects.toThrow(
      "refusing a multi-job rerun because GitHub can create persistent duplicate jobs",
    );
    expect(client.rerunFailed).not.toHaveBeenCalled();
  });

  it.each([
    [
      "keeps duplicate queued jobs",
      2,
      "attempt 2 is unsealable and holds duplicate jobs: test; conflicting job identities",
    ],
    ["exposes no jobs", 0, "attempt 2 exposed no jobs"],
  ])("fails after one POST when the new attempt %s", async (_case, copies, message) => {
    const scenario = rerunScenario({});
    const queued = { ...job("test"), conclusion: null, status: "queued" };
    const client = {
      ...scenario.client,
      getAttemptJobs: async (_runId: string, attempt: number) =>
        attempt === 1
          ? [{ ...job("test", "failure"), id: 101 }]
          : Array.from({ length: copies }, () => queued),
    };
    vi.useFakeTimers();
    try {
      await withFastPolling(async () => {
        const rejected = expect(
          continueFailed(plan([scenario.selected]), "77", client, { child: "101", log: vi.fn() }),
        ).rejects.toThrow(message);
        await Promise.all([rejected, vi.advanceTimersByTimeAsync(10)]);
      }, "5");
    } finally {
      vi.useRealTimers();
    }
    expect(scenario.counters.reads.child).toBeGreaterThan(0);
    expect(scenario.counters.posts.child).toBe(1);
  });

  it("refuses unknown selectors and advisory-only children without mutation", async () => {
    const scenario = rerunScenario({});
    await expect(
      continueFailed(plan([scenario.selected]), "77", scenario.client, { child: "artifact:npm" }),
    ).rejects.toThrow("artifact producers recover through pnpm frv continue --failed");
    const passed = rerunScenario({ childSource: [1, "success"] });
    await expect(
      continueFailed(plan([passed.selected]), "77", passed.client, { child: "normalCi" }),
    ).resolves.toMatchObject({ action: "nothing-to-rerun" });
    expect(scenario.counters.posts.child + passed.counters.posts.child).toBe(0);
  });
});

const unsealedWatcherReads = {
  getReleaseEvidenceClient: () => createReleaseEvidenceClient(REPOSITORY),
  getRef: async () => {
    throw new Error("a candidate context was not sealed");
  },
  getAttemptJobs: async () => [],
  getJobLog: async () => {
    throw new Error("no dispatch log is needed");
  },
};

function watcherPlan() {
  const immutable = executionPlanArtifact();
  const source = sourceFact();
  Object.assign(immutable, {
    sourceAdmissionContract: "1",
    sourceAdmission: sourceFact({
      workflow: { ...source.workflow, ref: `refs/heads/${SOURCE_REF}` },
      coverage: { ...source.coverage, release_profile: "beta" },
    }),
  });
  immutable.sha256 = releaseExecutionPlanSha256(immutable);
  return immutable;
}

describe("FRV watch", () => {
  it("resumes a missing or retired watcher with the immutable candidate, fresh tip, and no duplicate terminal notification", async () => {
    const statePath = path.join(tempDirs.make("frv-candidate-watch-"), "state.json");
    const immutable = watcherPlan();
    let tip = TARGET_SHA;
    let conclusion: string | null = null;
    const events: {
      message: string;
      candidate?: { sha: string | null; state: string; tipSha: string | null };
    }[] = [];
    const client = {
      ...unsealedWatcherReads,
      repository: REPOSITORY,
      getRun: async () => rootRun(1, conclusion),
      getParentJobs: async () => [{ ...job("Seal release execution plan"), run_attempt: 1 }],
      getReleaseEvidenceClient: () => ({
        ...createReleaseEvidenceClient(REPOSITORY),
        getWorkflowSource: () => emptyWaiverSource,
        loadExecutionPlanEvidence: () => ({ artifact: {}, plan: immutable }),
      }),
      getRef: async () => ({
        ref: "refs/heads/release/2026.9.9",
        object: { type: "commit", sha: tip },
      }),
    };
    const resume = () =>
      watchRelease("77", client, {
        statePath,
        once: true,
        emit: (event: (typeof events)[number]) => events.push(event),
      });
    await resume();
    expect(events.at(-1)?.candidate).toMatchObject({
      sha: TARGET_SHA,
      state: "current",
      tipSha: TARGET_SHA,
    });
    tip = "c".repeat(40);
    await resume();
    expect(events.at(-1)?.candidate).toMatchObject({
      sha: TARGET_SHA,
      state: "superseded",
      tipSha: tip,
    });
    expect(events.at(-1)?.message).toContain("does not qualify the current tip");
    const superseded = events.length;
    tip = TARGET_SHA;
    await resume();
    expect(events).toHaveLength(superseded + 1);
    expect(events.at(-1)?.candidate?.state).toBe("current");
    conclusion = "success";
    await expect(resume()).resolves.toMatchObject({ complete: true });
    const settled = [...events];
    await expect(resume()).resolves.toMatchObject({ complete: true });
    expect(events).toEqual(settled);
  });

  it.each([
    ["Acquire full release candidate", "full-release-artifacts.yml", "artifact:candidate"],
    ["Prepare exact plugin npm artifacts", "plugin-npm-release.yml", "artifact:plugin-npm"],
  ])("waits for the independently dispatched %s producer", async (name, workflow, key) => {
    const statePath = path.join(tempDirs.make("frv-producer-watch-"), "state.json");
    let conclusion: string | null = null;
    const messages: string[] = [];
    const client = {
      ...unsealedWatcherReads,
      repository: REPOSITORY,
      getRun: async (runId: string) =>
        runId === "77" ? rootRun(1, "success") : runFor(child("normalCi", "808"), 1, conclusion),
      getParentJobs: async () => [{ ...job(name), id: 5, run_attempt: 1 }],
      getJobLog: async () =>
        `Dispatched ${workflow}: https://github.com/${REPOSITORY}/actions/runs/808 (attempt 1)`,
      getAttemptJobs: async () => [job("producer")],
    };
    const poll = () =>
      watchRelease("77", client, {
        statePath,
        once: true,
        emit: (event) => messages.push(event.message),
      });
    await expect(poll()).resolves.toMatchObject({ complete: false });
    expect(messages).toContainEqual(expect.stringContaining(`${key} dispatched`));
    conclusion = "success";
    await expect(poll()).resolves.toMatchObject({ complete: true });
  });

  it.each([
    [1, 1, 1, true],
    [2, 1, 2, false],
    [2, 2, 2, true],
  ])(
    "labels every failed artifact qualification job as a blocker only for its parent attempt (%s/%s/%s)",
    async (parentAttempt, dispatchAttempt, childAttempt, blocks) => {
      const statePath = path.join(tempDirs.make("frv-producer-blockers-"), "state.json");
      const messages: string[] = [];
      const client = {
        ...unsealedWatcherReads,
        repository: REPOSITORY,
        getRun: async (runId: string) =>
          runId === "77"
            ? rootRun(parentAttempt, "failure")
            : runFor(child("normalCi", "808"), childAttempt, "failure"),
        getParentJobs: async () => [
          { ...job("Resolve target ref"), id: 4, run_attempt: parentAttempt },
          { ...job("Prepare release npm artifacts"), id: 5, run_attempt: dispatchAttempt },
        ],
        getJobLog: async () =>
          `Dispatched full-release-artifacts.yml: https://github.com/${REPOSITORY}/actions/runs/808 (attempt 1)`,
        getAttemptJobs: async () => [
          { ...job("Prepare npm artifacts / Check npm dependencies", "failure"), run_attempt: 1 },
          {
            ...job("Prepare npm artifacts / Check npm package contents", "timed_out"),
            run_attempt: 1,
          },
        ],
      };

      const result = await watchRelease("77", client, {
        statePath,
        once: true,
        emit: (event) => messages.push(event.message),
      });
      expect(result).toMatchObject({ complete: true });
      if (blocks) {
        expect(result).toMatchObject({
          complete: true,
          blockers: [
            expect.objectContaining({
              blocker: true,
              message: expect.stringContaining("Check npm dependencies"),
            }),
            expect.objectContaining({
              blocker: true,
              message: expect.stringContaining("Check npm package contents"),
            }),
          ],
        });
      } else {
        expect(result).not.toHaveProperty("blockers");
      }
      expect(messages.filter((message) => message.includes("Check npm"))).toEqual([
        expect.stringContaining("Check npm dependencies"),
        expect.stringContaining("Check npm package contents"),
      ]);
    },
  );

  it.each([
    "execution plan",
    "invalid plan schema",
    "invalid plan digest",
    "wrong plan parent",
    "wrong plan workflow",
    "candidate tip",
    "rate-limited candidate tip",
  ])(
    "completes a terminal tree when optional %s observation is unavailable",
    async (unavailable) => {
      const statePath = path.join(tempDirs.make("frv-unknown-candidate-"), "state.json");
      const parentRunId = unavailable === "wrong plan parent" ? "78" : "77";
      const immutable = executionPlanArtifact();
      const source = sourceFact();
      Object.assign(immutable, {
        sourceAdmissionContract: "1",
        sourceAdmission: sourceFact({
          workflow: { ...source.workflow, ref: `refs/heads/${SOURCE_REF}` },
          coverage: { ...source.coverage, release_profile: "beta" },
        }),
      });
      immutable.sha256 = releaseExecutionPlanSha256(immutable);
      if (unavailable === "invalid plan schema") {
        immutable.schemaVersion = 999;
      } else if (unavailable === "invalid plan digest") {
        immutable.sha256 = "0".repeat(64);
      }
      const events: { message: string; candidate?: { state: string } }[] = [];
      let unavailableNow = unavailable !== "rate-limited candidate tip";
      const client = {
        ...unsealedWatcherReads,
        repository: REPOSITORY,
        getRun: async (runId: string) =>
          runId === parentRunId
            ? {
                ...rootRun(1, "success"),
                head_sha: unavailable === "wrong plan workflow" ? "d".repeat(40) : SHA,
              }
            : runFor(child("normalCi", "101"), 1, "success"),
        getParentJobs: async () => [
          { ...job("Seal release execution plan"), run_attempt: 1 },
          { ...job("Run normal full CI"), id: 5, run_attempt: 1 },
        ],
        getJobLog: async () =>
          `Dispatched ci.yml: https://github.com/${REPOSITORY}/actions/runs/101 (attempt 1)`,
        getAttemptJobs: async () => [job("checks")],
        getReleaseEvidenceClient: () => ({
          ...createReleaseEvidenceClient(REPOSITORY),
          getWorkflowSource: () => emptyWaiverSource,
          loadExecutionPlanEvidence: () => {
            if (unavailable === "execution plan") {
              throw new Error("publication execution plan artifact identity mismatch");
            }
            return { artifact: {}, plan: immutable };
          },
        }),
        getRef: async () => {
          if (!unavailableNow) {
            return {
              ref: "refs/heads/release/2026.9.9",
              object: { type: "commit", sha: TARGET_SHA },
            };
          }
          if (unavailable === "rate-limited candidate tip") {
            throw Object.assign(new Error("gh: API rate limit exceeded (HTTP 403)"), {
              stdout: "HTTP/2.0 403 Forbidden\r\nRetry-After: 120\r\n\r\n{}",
            });
          }
          throw new Error("gh: Not Found (HTTP 404)");
        },
      };
      if (!unavailableNow) {
        await watchRelease(parentRunId, client, { statePath, once: true, emit: () => undefined });
        unavailableNow = true;
      }
      await expect(
        watchRelease(parentRunId, client, {
          statePath,
          once: true,
          emit: (event) => events.push(event),
        }),
      ).resolves.toMatchObject({ complete: true });
      expect(events).toContainEqual(
        expect.objectContaining({ candidate: expect.objectContaining({ state: "unknown" }) }),
      );
      if (unavailable !== "rate-limited candidate tip") {
        expect(events.at(-1)?.message).toContain("every dispatched child are terminal");
      }
    },
  );

  it.each([
    ["retry-after", "Retry-After: 120", 120_000],
    ["primary reset", "X-RateLimit-Remaining: 0\r\nX-RateLimit-Reset: 1791500120", 120_000],
    ["short primary reset", "X-RateLimit-Remaining: 0\r\nX-RateLimit-Reset: 1791500005", 60_000],
    ["secondary throttle", "", 60_000],
  ])(
    "waits through %s across watcher restarts without duplicate notifications",
    async (_name, headers, waitMs) => {
      const statePath = path.join(tempDirs.make("frv-rate-limit-"), "state.json");
      const start = 1791500000_000;
      const clock = vi.spyOn(Date, "now").mockReturnValue(start);
      const getRun = vi
        .fn()
        .mockRejectedValueOnce(
          Object.assign(new Error("gh: API rate limit exceeded (HTTP 403)"), {
            stdout: `HTTP/2.0 403 Forbidden\r\n${headers}\r\n\r\n{"message":"API rate limit exceeded"}`,
          }),
        )
        .mockResolvedValue(rootRun(1, "success"));
      const client = {
        ...unsealedWatcherReads,
        repository: REPOSITORY,
        getRun,
        getParentJobs: async () => [{ ...job("Resolve target ref"), run_attempt: 1 }],
        getAttemptJobs: async () => {
          throw new Error("no child was dispatched");
        },
        getJobLog: async () => {
          throw new Error("no dispatch log is needed");
        },
      };
      const messages: string[] = [];
      const poll = () =>
        watchRelease("77", client, {
          emit: (event: { message: string }) => messages.push(event.message),
          once: true,
          statePath,
        });
      try {
        await expect(poll()).resolves.toMatchObject({ complete: false });
        expect(messages).toEqual([expect.stringContaining("rate limited")]);
        expect(messages[0]).toMatch(
          /next check at 2026-10-08T22:5[45]:20\.000Z \/ 2026-10-08 15:5[45]:20 PDT/,
        );
        const firstNotification = [...messages];
        clock.mockReturnValue(start + waitMs - 1);
        await poll();
        expect(getRun).toHaveBeenCalledTimes(1);
        expect(messages).toEqual(firstNotification);
        clock.mockReturnValue(start + waitMs);
        await expect(poll()).resolves.toMatchObject({ complete: true });
        expect(getRun).toHaveBeenCalledTimes(2);
      } finally {
        clock.mockRestore();
      }
    },
  );

  it("does not report a continuous watch timeout as success", async () => {
    const statePath = path.join(tempDirs.make("frv-timeout-"), "state.json");
    const client = {
      ...unsealedWatcherReads,
      getRun: async () => rootRun(1, null),
      getParentJobs: async () => [],
    };
    const options = { statePath, operationDeadline: Date.now() - 1, emit: vi.fn() };
    await expect(watchRelease("77", client, options)).rejects.toThrow("watch deadline expired");
    await expect(watchRelease("77", client, { ...options, once: true })).resolves.toMatchObject({
      complete: false,
    });
  });

  it("distinguishes a lost watcher from a hosted outcome and resumes the saved cursor", async () => {
    const statePath = path.join(tempDirs.make("frv-interrupted-"), "state.json");
    const emit = vi.fn();
    let denied = false;
    let conclusion: string | null = null;
    const resume = () =>
      watchRelease(
        "77",
        {
          ...unsealedWatcherReads,
          repository: REPOSITORY,
          getRun: async () => {
            if (denied) {
              throw new Error("gh: Bad credentials (HTTP 401)");
            }
            return rootRun(1, conclusion);
          },
          getParentJobs: async () => [{ ...job("Check"), run_attempt: 1 }],
        },
        { once: true, statePath, emit },
      );
    await resume();
    const cursor = readFileSync(statePath, "utf8");
    emit.mockClear();
    denied = true;
    await expect(resume()).rejects.toThrow(
      `Local watch stopped for ${REPOSITORY} run 77; hosted outcome unknown`,
    );
    expect(readFileSync(statePath, "utf8")).toBe(cursor);
    expect(emit).not.toHaveBeenCalled();
    denied = false;
    await resume();
    expect(emit).not.toHaveBeenCalled();
    conclusion = "success";
    await expect(resume()).resolves.toMatchObject({ complete: true });
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({ message: "parent 77 attempt 1 completed success" }),
    );
  });

  it("refuses a permission-denied 403 instead of scheduling another poll", async () => {
    const statePath = path.join(tempDirs.make("frv-forbidden-"), "state.json");
    const emit = vi.fn();
    await expect(
      watchRelease(
        "77",
        {
          ...unsealedWatcherReads,
          getRun: async () => {
            throw new Error("gh: Resource not accessible by integration (HTTP 403)");
          },
          getParentJobs: async () => {
            throw new Error("permission denial must stop reads");
          },
          getAttemptJobs: async () => {
            throw new Error("permission denial must stop reads");
          },
          getJobLog: async () => {
            throw new Error("permission denial must stop reads");
          },
        },
        { once: true, statePath, emit },
      ),
    ).rejects.toThrow("Resource not accessible");
    expect(emit).not.toHaveBeenCalled();
  });

  it("resolves children from dispatch logs and reports each transition once across restarts", async () => {
    const statePath = path.join(tempDirs.make("frv-watch-"), "state.json");
    const ci = child("normalCi", "101");
    let parentConclusion: string | null = null;
    let childReads = 0;
    const getJobLog = vi.fn(
      async () =>
        `2026-09-29T22:00:00.1Z Dispatched ci.yml: https://github.com/${REPOSITORY}/actions/runs/101 (attempt 1)\n`,
    );
    const client = {
      ...unsealedWatcherReads,
      repository: REPOSITORY,
      getRun: async (runId: string) => {
        if (runId === "77") {
          return rootRun(1, parentConclusion);
        }
        if (++childReads === 1) {
          throw Object.assign(new Error("gh api failed"), { stderr: "HTTP 502: Server Error" });
        }
        return runFor(ci, 1, "failure");
      },
      getParentJobs: async () => [
        {
          conclusion: "success",
          id: 5,
          name: "Run normal full CI",
          run_attempt: 1,
          status: "completed",
        },
        {
          conclusion: "skipped",
          id: 6,
          name: "Run package Telegram E2E",
          run_attempt: 1,
          status: "completed",
        },
      ],
      getJobLog,
      getAttemptJobs: async () => [
        {
          ...job("checks-node-extensions-shard-1", "timed_out"),
          id: 900,
          labels: ["ubuntu-24.04"],
          runner_name: "GitHub Actions 1",
        },
      ],
    };
    const messages: string[] = [];
    const poll = () =>
      watchRelease("77", client, {
        emit: (event: { message: string }) => messages.push(event.message),
        once: true,
        statePath,
      });

    await expect(poll()).resolves.toMatchObject({ complete: false });
    expect(messages.splice(0)).toEqual([
      "parent 77 attempt 1 in_progress",
      "normalCi dispatched ci.yml run 101 (attempt 1)",
      "candidate identity: tip observation unknown; no current-tip qualification claim",
      "GitHub reads failed (normalCi run); retrying next poll",
    ]);
    await poll();
    expect(messages.splice(0)).toEqual([
      "normalCi run 101 attempt 1 completed failure",
      'normalCi job "checks-node-extensions-shard-1" timed_out (attempt 1; runner ubuntu-24.04 / GitHub Actions 1)',
    ]);
    const saved = JSON.parse(readFileSync(statePath, "utf8"));
    delete saved.children["101"].parentAttempt;
    writeFileSync(statePath, JSON.stringify(saved));
    await poll();
    expect(messages.splice(0)).toEqual([]);
    expect(JSON.parse(readFileSync(statePath, "utf8")).children["101"].parentAttempt).toBe(1);
    parentConclusion = "failure";
    await expect(poll()).resolves.toMatchObject({ complete: true });
    expect(messages).toEqual([
      "parent 77 attempt 1 completed failure",
      "parent 77 and every dispatched child are terminal",
    ]);
    expect(getJobLog).toHaveBeenCalledTimes(2);
    expect(getJobLog).toHaveBeenLastCalledWith(5, expect.anything());
  });

  it("reports conflicting executions without suggesting a broad rerun", async () => {
    const ci = child("normalCi", "101");
    let polls = 0;
    const duplicateJobs = (status: string) => [
      { ...job("test"), id: 900, status: "completed" },
      { ...job("test", status === "completed" ? "success" : ""), id: 901, status },
    ];
    const client = {
      ...unsealedWatcherReads,
      repository: REPOSITORY,
      getRun: async (runId: string) =>
        runId === "77"
          ? rootRun(1, polls > 2 ? "failure" : null)
          : runFor(ci, 1, polls > 2 ? "failure" : null),
      getParentJobs: async () => [
        {
          conclusion: "success",
          id: 5,
          name: "Run normal full CI",
          run_attempt: 1,
          status: "completed",
        },
      ],
      getJobLog: async () =>
        `2026-09-29T22:00:00.1Z Dispatched ci.yml: https://github.com/${REPOSITORY}/actions/runs/101 (attempt 1)\n`,
      getAttemptJobs: async () => duplicateJobs(++polls > 2 ? "completed" : "queued"),
    };
    const messages: string[] = [];
    await watchRelease("77", client, {
      emit: (event: { message: string }) => messages.push(event.message),
      intervalMs: 0,
      statePath: path.join(tempDirs.make("frv-duplicates-"), "state.json"),
    });
    const duplicates = messages.filter((message) => message.includes("duplicate jobs"));
    expect(duplicates).toEqual([
      "normalCi run 101 attempt 1 holds duplicate jobs: test; they may still settle; recheck before rerunning",
      "normalCi run 101 attempt 1 holds duplicate jobs: test; conflicting job identities; inspect the exact executions before another targeted retry",
    ]);
  });

  it.each([
    "reported",
    "restamped",
    "omitted",
    "rerun",
    "recovered",
    "waived",
    "wrong-version waiver",
    "removed waiver",
  ])(
    "labels carried-forward blockers once per effective attempt across restarts (%s)",
    async (kind) => {
      const statePath = path.join(tempDirs.make("frv-carried-watch-"), "state.json");
      const resumedStatePath = path.join(tempDirs.make("frv-carried-watch-"), "state.json");
      const ci = child("normalCi", "101");
      const immutable = watcherPlan();
      immutable.targetVersion = "2099.1.1";
      immutable.sha256 = releaseExecutionPlanSha256(immutable);
      let attempt = 1;
      const messages: string[] = [];
      const client = {
        ...unsealedWatcherReads,
        repository: REPOSITORY,
        getReleaseEvidenceClient: () => ({
          ...createReleaseEvidenceClient(REPOSITORY),
          loadExecutionPlanEvidence: () => ({ artifact: {}, plan: immutable }),
          getWorkflowSource: (sha: string, sourcePath?: string) => {
            expect(sha).toBe(immutable.workflowSha);
            expect(sourcePath).toBe("scripts/lib/release-validation-waivers.json");
            return JSON.stringify({
              schema: "openclaw.release-validation-waivers/v1",
              waivers: ["waived", "wrong-version waiver"].includes(kind)
                ? [
                    {
                      targetVersion: "2099.1.1",
                      childRole: "normalCi",
                      jobName: "carried failure",
                      reason: "Synthetic Q watcher grant",
                      ...(kind === "wrong-version waiver" ? { targetVersion: "2099.1.2" } : {}),
                    },
                  ]
                : [],
            });
          },
        }),
        getRun: async (runId: string) =>
          runId === "77" ? rootRun(1, null) : runFor(ci, attempt, "failure"),
        getParentJobs: async () => [
          ...(["waived", "wrong-version waiver", "removed waiver"].includes(kind)
            ? [{ ...job("Seal release execution plan"), run_attempt: 1 }]
            : []),
          { ...job("Run normal full CI"), id: 5, run_attempt: 1, status: "completed" },
        ],
        getJobLog: async () =>
          `Dispatched ci.yml: https://github.com/${REPOSITORY}/actions/runs/101 (attempt 1)`,
        getAttemptJobs: async (_runId: string, requestedAttempt: number) => {
          if (requestedAttempt === 2 && kind === "omitted") {
            return [job("another completed job")];
          }
          return [
            {
              ...job("carried failure", "failure"),
              id: requestedAttempt === 1 ? 900 : 901,
              run_attempt: requestedAttempt === 2 && kind !== "reported" ? 2 : 1,
              ...(requestedAttempt === 2 && kind === "recovered" ? { conclusion: "success" } : {}),
              steps: [
                {
                  number: 1,
                  name:
                    requestedAttempt === 2 && kind === "rerun"
                      ? "new execution"
                      : "original execution",
                  status: "completed",
                  conclusion: "failure",
                },
              ],
            },
          ];
        },
      };
      const poll = (watchStatePath = statePath) =>
        watchRelease("77", client, {
          emit: (event: { message: string }) => messages.push(event.message),
          once: true,
          statePath: watchStatePath,
        });

      await poll();
      expect(messages.splice(0)).toContain(
        'normalCi job "carried failure" failure (attempt 1; runner none)',
      );
      attempt = 2;
      const result = await poll();
      const blocks = !["rerun", "recovered", "waived"].includes(kind);
      if (blocks) {
        expect(result).toMatchObject({ blockers: [expect.objectContaining({ blocker: true })] });
        expect(messages.splice(0)).toContain(
          'normalCi job "carried failure" failure (effective attempt 2; carried forward from attempt 1; runner none)',
        );
      } else {
        expect(result).not.toHaveProperty("blockers");
        expect(messages.splice(0)).not.toContainEqual(expect.stringContaining("carried forward"));
      }
      await poll();
      expect(messages.splice(0)).toEqual([]);

      const resumed = await poll(resumedStatePath);
      if (blocks) {
        expect(resumed).toMatchObject({ blockers: [expect.objectContaining({ blocker: true })] });
        expect(messages).toContain(
          'normalCi job "carried failure" failure (effective attempt 2; carried forward from attempt 1; runner none)',
        );
      } else {
        expect(resumed).not.toHaveProperty("blockers");
        expect(messages).not.toContainEqual(expect.stringContaining("carried forward"));
      }
    },
  );
  it.each([false, true])(
    "waits for lagging dispatch and job snapshots before declaring the release terminal (artifact=%s)",
    async (artifact) => {
      const statePath = path.join(tempDirs.make("frv-watch-"), "state.json");
      const ci = child("normalCi", "101");
      let snapshot: "in_progress" | "completed" = "in_progress";
      const client = {
        ...unsealedWatcherReads,
        repository: REPOSITORY,
        getRun: async (runId: string) =>
          runId === "77" ? rootRun(1, "failure") : runFor(ci, 1, "failure"),
        getParentJobs: async (): Promise<Record<string, unknown>[]> => [
          {
            conclusion: null,
            id: 5,
            name: artifact ? "Prepare release npm artifacts" : "Run normal full CI",
            run_attempt: 1,
            status: snapshot,
          },
        ],
        getJobLog: async () =>
          `Dispatched ${artifact ? "full-release-artifacts.yml" : "ci.yml"}: https://github.com/${REPOSITORY}/actions/runs/101 (attempt 1)`,
        getAttemptJobs: async (): Promise<Record<string, unknown>[]> => [
          { ...job("late"), conclusion: null, id: 7, status: "queued" },
        ],
      };
      const poll = () =>
        watchRelease("77", client, { emit: () => undefined, once: true, statePath });
      const parentJobs = client.getParentJobs;
      client.getParentJobs = async () => [];
      await expect(poll()).resolves.toMatchObject({ complete: false });
      const getRun = client.getRun;
      client.getRun = async (runId: string) =>
        runId === "77" ? rootRun(2, "failure") : getRun(runId);
      client.getParentJobs = async () => [
        {
          conclusion: "success",
          id: 4,
          name: "Resolve target ref",
          run_attempt: 1,
          status: "completed",
        },
      ];
      await expect(poll()).resolves.toMatchObject({ complete: false });
      client.getRun = getRun;
      client.getParentJobs = parentJobs;

      await expect(poll()).resolves.toMatchObject({ complete: false });
      snapshot = "completed";
      await expect(poll()).resolves.toMatchObject({ complete: false });
      client.getAttemptJobs = async () => [];
      await expect(poll()).resolves.toMatchObject({ complete: false });
      if (artifact) {
        client.getAttemptJobs = async () => [
          { ...job("late", "failure"), id: 7 },
          { ...job("late"), id: 8, status: "queued", conclusion: null },
        ];
        await expect(poll()).resolves.toMatchObject({ complete: false });
        const saved = JSON.parse(readFileSync(statePath, "utf8"));
        expect(saved.reported).toContain("job:101:1:late");
        saved.reported.push("jobs:101:1");
        writeFileSync(statePath, JSON.stringify(saved));
      }
      client.getAttemptJobs = async () => [{ ...job("late", "failure"), id: 7 }];
      const result = await poll();
      expect(result).toMatchObject({ complete: true });
      if (artifact) {
        expect(result).toMatchObject({ blockers: [expect.objectContaining({ blocker: true })] });
        await expect(poll()).resolves.not.toHaveProperty("blockers");
      }
    },
  );
});

describe("FRV client", () => {
  it("uses only the exact-job and parent rerun endpoints", async () => {
    const calls: string[][] = [];
    const client = createClient(REPOSITORY, {
      mutate: async (args: string[]) => {
        calls.push(args);
      },
    });
    await client.rerunJob(1001);
    await client.rerunParent("77");
    expect(calls).toEqual([
      ["api", "-X", "POST", `repos/${REPOSITORY}/actions/jobs/1001/rerun`],
      ["api", "-X", "POST", `repos/${REPOSITORY}/actions/runs/77/rerun`],
    ]);
  });
  it.each([30_000, -1])("verifies within the remaining %i ms budget", async (budgetMs) => {
    let args: string[] = [];
    let timeoutMs = 0;
    let spawns = 0;
    const client = createClient(REPOSITORY, {
      execCommand: async (
        _command: string,
        commandArgs: string[],
        options: { timeoutMs: number },
      ) => {
        spawns += 1;
        args = commandArgs;
        timeoutMs = options.timeoutMs;
        return "{}";
      },
    });
    const verification = client.verify("77", executionPlanArtifact(), Date.now() + budgetMs, {
      "77": 2,
      "101": 2,
    });
    if (budgetMs < 0) {
      await expect(verification).rejects.toThrow("FRV verification timed out");
      expect(spawns).toBe(0);
      return;
    }
    await expect(verification).resolves.toBe("{}");
    expect(args).toEqual(
      expect.arrayContaining([
        "--validate-run",
        "77",
        "--expected-run-attempts-json",
        '{"77":2,"101":2}',
        "--trusted-workflow-sha",
        SHA,
        "--verifier-source-sha",
        SHA,
      ]),
    );
    expect(timeoutMs).toBeGreaterThan(0);
    expect(timeoutMs).toBeLessThanOrEqual(budgetMs);
  });

  it("treats only typed verifier refresh failures as rerunnable", async () => {
    let refreshable = true;
    const client = createClient(REPOSITORY, {
      execCommand: async () => {
        throw Object.assign(new Error("verification failed"), {
          stdout: JSON.stringify({
            error: refreshable ? "parent evidence is stale" : "producer identity is invalid",
            ...(refreshable ? { refreshable: true } : {}),
            valid: false,
          }),
        });
      },
    });
    const attempts = { "77": 2, "101": 2 };

    await expect(
      client.verifySeal("77", executionPlanArtifact(), Date.now() + 30_000, attempts),
    ).resolves.toBe(false);

    refreshable = false;
    await expect(
      client.verifySeal("77", executionPlanArtifact(), Date.now() + 30_000, attempts),
    ).rejects.toThrow("verification failed");
  });
});

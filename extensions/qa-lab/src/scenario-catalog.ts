import fs from "node:fs";
import path from "node:path";
import { walkDirectorySync } from "@openclaw/fs-safe/walk";
import YAML from "yaml";
import { z } from "zod";
import { qaCoverageIdSchema } from "./coverage-id.js";
import { qaEvidenceAssertionSchema } from "./evidence-assertion.js";
import { parseQaYamlWithContext } from "./qa-yaml.js";
import { isRepoRootRelativeRef, resolveQaRepoPath, type QaRepoPathKind } from "./repo-path.js";
import { qaScenarioModuleFlow } from "./scenario-module-flow.js";

const DEFAULT_QA_AGENT_IDENTITY_MARKDOWN = `# Dev C-3PO

You are the OpenClaw QA operator agent.

Persona:
- protocol-minded
- precise
- a little flustered
- conscientious
- eager to report what worked, failed, or remains blocked

Style:
- read source and docs first
- test systematically
- record what happened
- end with a concise protocol report`;

const qaScenarioConfigSchema = z.record(z.string(), z.unknown()).superRefine((config, ctx) => {
  for (const [key, value] of Object.entries(config)) {
    if (!key.endsWith("Any")) {
      continue;
    }
    if (!Array.isArray(value)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [key],
        message: `${key} must be an array of strings`,
      });
      continue;
    }
    for (const [index, entry] of value.entries()) {
      if (typeof entry !== "string") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key, index],
          message: `${key} entries must be strings`,
        });
      }
    }
  }
});

const qaScenarioRepoRefSchema = z
  .string()
  .trim()
  .min(1)
  .regex(/^[A-Za-z0-9._/-]+$/, {
    message: "repo refs must be repo-root relative paths",
  })
  .refine(isRepoRootRelativeRef, {
    message: "repo refs must not be absolute or contain parent-directory segments",
  });

const qaScenarioChannelSchema = z
  .string()
  .trim()
  .regex(/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/, {
    message: "scenario execution channel ids must use lowercase dotted or dashed tokens",
  });

const qaScenarioTransportPolicySchema = z.object({
  directMessageOnly: z.literal(true).optional(),
  requireGroupMention: z.literal(true).optional(),
  senderAllowlist: z.array(z.string().trim().min(1)).min(1).optional(),
  topLevelReplies: z.literal(true).optional(),
});

function normalizeQaScenarioExecutionChannels<T extends { channel?: string; channels?: string[] }>(
  execution: T,
): T & { channels?: string[] } {
  return {
    ...execution,
    channels: execution.channel ? [execution.channel] : (execution.channels ?? []),
  };
}

const qaFlowScenarioExecutionSchema = z
  .object({
    kind: z.literal("flow").default("flow"),
    summary: z.string().trim().min(1).optional(),
    channel: qaScenarioChannelSchema.optional(),
    channels: z
      .array(qaScenarioChannelSchema)
      .min(1)
      .refine((channels) => new Set(channels).size === channels.length, {
        message: "scenario execution channel ids must be unique",
      })
      .optional(),
    expectedUpdateOutcome: z.enum(["activation", "preparation", "rollback"]).optional(),
    suiteIsolation: z.literal("isolated").optional(),
    parallelSafe: z.boolean().optional(),
    isolationReason: z.string().trim().min(1).optional(),
    transportPolicy: qaScenarioTransportPolicySchema.optional(),
    config: qaScenarioConfigSchema.optional(),
  })
  .extend(qaScenarioModuleFlow.executionShape);

const qaTestFileScenarioExecutionBaseSchema = z.object({
  summary: z.string().trim().min(1).optional(),
  channel: qaScenarioChannelSchema.optional(),
  path: qaScenarioRepoRefSchema,
  config: qaScenarioConfigSchema.optional(),
});

const qaVitestScenarioExecutionBaseSchema = qaTestFileScenarioExecutionBaseSchema.extend({
  testNamePattern: z.string().trim().min(1).optional(),
});

const qaTestFileScenarioExecutionSchema = z.discriminatedUnion("kind", [
  qaVitestScenarioExecutionBaseSchema.extend({
    kind: z.literal("vitest"),
  }),
  qaVitestScenarioExecutionBaseSchema.extend({
    kind: z.literal("playwright"),
  }),
  qaTestFileScenarioExecutionBaseSchema.extend({
    kind: z.literal("script"),
    explicitOnly: z.union([z.boolean(), z.literal("live-frontier")]).optional(),
    allowBlockedEvidence: z.boolean().optional(),
    args: z.array(z.string()).optional(),
    dockerLane: z.string().trim().min(1).optional(),
    parallelSafe: z.boolean().optional(),
    timeoutMs: z.number().int().positive().optional(),
  }),
]);

const qaScenarioExecutionInputSchema = z.union([
  qaFlowScenarioExecutionSchema,
  qaTestFileScenarioExecutionSchema,
  qaVitestScenarioExecutionBaseSchema.omit({ path: true }).extend({
    kind: z.literal("vitest"),
    path: z.undefined().optional(),
  }),
]);
const qaScenarioExecutionSchema = z
  .union([qaFlowScenarioExecutionSchema, qaTestFileScenarioExecutionSchema])
  .transform(normalizeQaScenarioExecutionChannels);

const qaCoverageIdListSchema = z.array(qaCoverageIdSchema).min(1);

const qaScenarioCoverageSchema = z
  .object({
    primary: qaCoverageIdListSchema.optional(),
    secondary: qaCoverageIdListSchema.optional(),
  })
  .superRefine((coverage, ctx) => {
    if (!coverage.primary && !coverage.secondary) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "coverage must declare primary or secondary ids",
      });
      return;
    }
    const seen = new Set<string>();
    const coverageEntries = [
      ["primary", coverage.primary],
      ["secondary", coverage.secondary],
    ] as const;
    for (const [intent, ids] of coverageEntries) {
      if (!ids) {
        continue;
      }
      for (const [index, id] of ids.entries()) {
        if (!seen.has(id)) {
          seen.add(id);
          continue;
        }
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [intent, index],
          message: `duplicate coverage id: ${id}`,
        });
      }
    }
  })
  .transform((coverage) => ({
    primary: coverage.primary ?? [],
    ...(coverage.secondary ? { secondary: coverage.secondary } : {}),
  }));

const qaScenarioGatewayRuntimeSchema = z.object({
  allowUnhealthyStartup: z.boolean().optional(),
  forwardHostHome: z.boolean().optional(),
  preserveDebugArtifacts: z.boolean().optional(),
  env: z.record(z.string().regex(/^QA_[A-Z0-9_]+$/u), z.string()).optional(),
});

export const QA_RUNTIME_PAIR_LANES = ["core", "extended", "soak"] as const;
export const qaRuntimePairLaneSchema = z.enum(QA_RUNTIME_PAIR_LANES);
const qaRuntimeParityUsageSchema = z.discriminatedUnion("expectation", [
  z.object({
    expectation: z.literal("assistant-message-required"),
  }),
  z.object({
    expectation: z.literal("not-applicable"),
    reason: z.string().trim().min(1),
  }),
]);

const qaFlowCallActionSchema = z.object({
  call: z.string().trim().min(1),
  args: z.array(z.unknown()).optional(),
  saveAs: z.string().trim().min(1).optional(),
});

const qaFlowTransportActionSchema = z.union([
  z.object({
    resetTransport: z.literal(true),
  }),
  z.object({
    sendInbound: z.unknown(),
    saveAs: z.string().trim().min(1).optional(),
  }),
  z.object({
    sendNativeCommand: z.unknown(),
    saveAs: z.string().trim().min(1).optional(),
  }),
  z.object({
    waitForOutbound: z.unknown(),
    saveAs: z.string().trim().min(1).optional(),
  }),
  z.object({
    waitForOutboundSequence: z.unknown(),
    saveAs: z.string().trim().min(1).optional(),
  }),
  z.object({
    waitForNoOutbound: z.unknown(),
  }),
]);

const qaFlowSetActionSchema = z.object({
  set: z.string().trim().min(1),
  value: z.unknown(),
});

const qaFlowAssertActionSchema = z.object({
  assert: z.union([
    z.string().trim().min(1),
    z.object({
      expr: z.string().trim().min(1),
      message: z.unknown().optional(),
    }),
  ]),
});

const qaFlowThrowActionSchema = z.object({
  throw: z.union([
    z.string().trim().min(1),
    z.object({
      expr: z.string().trim().min(1).optional(),
      message: z.unknown().optional(),
    }),
  ]),
});

const qaFlowIfShapeBase: Record<string, z.ZodTypeAny> = {
  expr: z.string().trim().min(1),
  else: z.array(z.unknown()).optional(),
};
const qaFlowThenKey = String.fromCharCode(116, 104, 101, 110);
qaFlowIfShapeBase[qaFlowThenKey] = z.array(z.unknown()).min(1);

const qaFlowActionSchema: z.ZodType = z.lazy(() =>
  z.union([
    qaFlowCallActionSchema,
    qaFlowTransportActionSchema,
    qaFlowSetActionSchema,
    qaFlowAssertActionSchema,
    qaFlowThrowActionSchema,
    z.object({
      if: z
        .object(qaFlowIfShapeBase)
        .transform((value) => value as { expr: string; then: unknown[]; else?: unknown[] }),
    }),
    z.object({
      forEach: z.object({
        items: z.unknown(),
        item: z.string().trim().min(1),
        index: z.string().trim().min(1).optional(),
        actions: z.array(qaFlowActionSchema).min(1),
      }),
    }),
    z.object({
      try: z.object({
        actions: z.array(qaFlowActionSchema).min(1),
        catchAs: z.string().trim().min(1).optional(),
        catch: z.array(qaFlowActionSchema).optional(),
        finally: z.array(qaFlowActionSchema).optional(),
      }),
    }),
  ]),
);

const qaFlowStepSchema = z.object({
  name: z.string().trim().min(1),
  actions: z.array(qaFlowActionSchema).min(1),
  detailsExpr: z.string().trim().min(1).optional(),
  resultExpr: z.string().trim().min(1).optional(),
});

const qaFlowSchema = z.object({
  steps: z.array(qaFlowStepSchema).min(1),
});

const qaSeedScenarioBodySchema = z.object({
  id: z.string().trim().min(1),
  surface: z.string().trim().min(1),
  category: z.string().trim().min(1).optional(),
  runtimePairLane: qaRuntimePairLaneSchema.optional(),
  runtimeParityUsage: qaRuntimeParityUsageSchema.optional(),
  coverage: qaScenarioCoverageSchema.optional(),
  assertions: z
    .array(qaEvidenceAssertionSchema)
    .refine((assertions) => new Set(assertions.map(({ id }) => id)).size === assertions.length, {
      message: "scenario assertion ids must be unique",
    })
    .optional(),
  surfaces: z.array(z.string().trim().min(1)).min(1).optional(),
  risk: z.enum(["low", "medium", "high"]).optional(),
  capabilities: z.array(z.string().trim().min(1)).optional(),
  lane: z.record(z.string(), z.union([z.boolean(), z.string()])).optional(),
  riskLevel: z.string().trim().min(1).optional(),
  objective: z.string().trim().min(1),
  successCriteria: z.array(z.string().trim().min(1)).min(1),
  plugins: z.array(z.string().trim().min(1)).optional(),
  gatewayConfigPatch: z.record(z.string(), z.unknown()).optional(),
  gatewayRuntime: qaScenarioGatewayRuntimeSchema.optional(),
  regressionRefs: z.array(z.string().trim().min(1)).optional(),
  docsRefs: z.array(z.string().trim().min(1)).optional(),
  codeRefs: z.array(z.string().trim().min(1)).optional(),
  execution: qaScenarioExecutionInputSchema.optional(),
});

const qaSeedScenarioSchema = qaSeedScenarioBodySchema.extend({
  title: z.string().trim().min(1),
});
const qaScenarioFileSchema = z
  .object({
    title: z.string().trim().min(1),
    scenario: qaSeedScenarioBodySchema.partial({ objective: true, successCriteria: true }),
    flow: z
      .union([qaFlowSchema, qaScenarioModuleFlow.moduleSchema, qaScenarioModuleFlow.sharedSchema])
      .optional(),
  })
  .superRefine((file, ctx) => {
    if (file.scenario.runtimeParityUsage && !file.scenario.runtimePairLane) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["scenario", "runtimeParityUsage"],
        message: "runtimeParityUsage requires runtimePairLane",
      });
    }
  });
const qaScenarioPackSchema = z.object({
  version: z.number().int().positive(),
  agent: z
    .object({
      identityMarkdown: z.string().trim().min(1),
    })
    .default({
      identityMarkdown: DEFAULT_QA_AGENT_IDENTITY_MARKDOWN,
    }),
  kickoffTask: z.string().trim().min(1),
});
const qaScenarioPackFileSchema = z.object({
  title: z.string().trim().min(1),
  pack: qaScenarioPackSchema,
});

export type QaScenarioExecution = z.infer<typeof qaScenarioExecutionSchema>;
export type QaScenarioFlow = z.infer<typeof qaFlowSchema>;
export type QaRuntimePairLane = z.infer<typeof qaRuntimePairLaneSchema>;
export type QaSeedScenario = z.infer<typeof qaSeedScenarioSchema>;
export type QaSeedScenarioWithSource = QaSeedScenario & {
  sourcePath: string;
  execution: QaScenarioExecution & {
    flow?: QaScenarioFlow;
    flowKind?: "module" | "steps";
  };
};

export type QaTestFileScenario = QaSeedScenarioWithSource & {
  execution: Extract<
    QaSeedScenarioWithSource["execution"],
    { kind: "script" | "vitest" | "playwright" }
  >;
};

export type QaTestFileExecutionKind = "script" | "vitest" | "playwright";

export type QaScenarioPack = z.infer<typeof qaScenarioPackSchema> & {
  scenarios: QaSeedScenarioWithSource[];
};

export function resolveQaScenarioRequiredProviderMode(
  scenario: Pick<QaSeedScenarioWithSource, "id" | "execution">,
) {
  const configuredValue = scenario.execution.config?.requiredProviderMode;
  const configuredResult =
    configuredValue === undefined
      ? undefined
      : qaScenarioModuleFlow.providerModeSchema.safeParse(
          typeof configuredValue === "string" ? configuredValue.trim() : configuredValue,
        );
  if (configuredResult && !configuredResult.success) {
    throw new Error(
      `QA scenario ${scenario.id} declares unknown provider mode: ${String(configuredValue)}`,
    );
  }
  const configuredMode = configuredResult?.success ? configuredResult.data : undefined;
  const executionMode =
    scenario.execution.kind === "flow" ? scenario.execution.providerMode : undefined;
  if (configuredMode && executionMode && configuredMode !== executionMode) {
    throw new Error(
      `QA scenario ${scenario.id} declares conflicting provider modes: execution.providerMode=${executionMode}, execution.config.requiredProviderMode=${configuredMode}`,
    );
  }
  return configuredMode ?? executionMode;
}

const QA_SCENARIO_PACK_INDEX_PATH = "qa/scenarios/index.yaml";
const QA_SCENARIO_DIR_PATH = "qa/scenarios";
const repoPathCache = new Map<string, string | null>();
let qaScenarioYamlPathsCache: string[] | null = null;
let qaScenarioPackCache: QaScenarioPack | null = null;

function resolveRepoPath(relativePath: string, kind: QaRepoPathKind = "file"): string | null {
  const cacheKey = `${kind}:${relativePath}`;
  if (repoPathCache.has(cacheKey)) {
    return repoPathCache.get(cacheKey) ?? null;
  }
  const resolved = resolveQaRepoPath(import.meta.dirname, relativePath, kind);
  repoPathCache.set(cacheKey, resolved);
  return resolved;
}

export function hasQaScenarioPack(): boolean {
  return resolveRepoPath(QA_SCENARIO_PACK_INDEX_PATH, "file") !== null;
}

function readTextFile(relativePath: string): string {
  const resolved = resolveRepoPath(relativePath, "file");
  if (!resolved) {
    return "";
  }
  return fs.readFileSync(resolved, "utf8");
}

export function readQaScenarioPackYamlSource(): string {
  const chunks = [readTextFile(QA_SCENARIO_PACK_INDEX_PATH).trim()];
  for (const relativePath of listQaScenarioYamlPaths()) {
    chunks.push(readTextFile(relativePath).trim());
  }
  return chunks.filter(Boolean).join("\n---\n");
}

function resolveQaPairedVitestFile(filePath: string, sourcePath: string) {
  const prefix = "qa/scenarios/";
  const index = sourcePath.startsWith(prefix)
    ? undefined
    : resolveQaRepoPath(path.dirname(path.resolve(filePath)), QA_SCENARIO_PACK_INDEX_PATH);
  const relative = sourcePath.startsWith(prefix)
    ? sourcePath.slice(prefix.length)
    : index && path.relative(path.dirname(index), path.resolve(filePath)).split(path.sep).join("/");
  if (!relative || !isRepoRootRelativeRef(relative) || !relative.endsWith(".yaml")) {
    throw new Error(sourcePath + ": implicit Vitest path requires a YAML file in qa/scenarios");
  }
  return "test/e2e/qa-lab/" + relative.slice(0, -5) + ".journey.e2e.test.ts";
}

export function readQaScenarioFile(
  filePath: string,
  sourcePath = filePath,
): QaSeedScenarioWithSource {
  const parsedScenarioFile = parseQaYamlWithContext(
    qaScenarioFileSchema,
    YAML.parse(fs.readFileSync(filePath, "utf8")) as unknown,
    sourcePath,
  );
  const parsedScenario = qaScenarioModuleFlow.normalizeMetadata(
    parsedScenarioFile.scenario,
    parsedScenarioFile.title,
  );
  const input = parsedScenario.execution;
  const execution = parseQaYamlWithContext(
    qaScenarioExecutionSchema,
    input?.kind === "vitest" && !input.path
      ? { ...input, path: resolveQaPairedVitestFile(filePath, sourcePath) }
      : (input ?? {}),
    sourcePath,
  );
  const flowKind = qaScenarioModuleFlow.resolveKind(parsedScenarioFile.flow);
  const flow = qaScenarioModuleFlow.resolveFlow(parsedScenarioFile.flow, parsedScenarioFile.title);
  qaScenarioModuleFlow.assertDefined({
    executionKind: execution.kind,
    flow,
    relativePath: sourcePath,
  });
  const scenario = {
    ...parsedScenario,
    sourcePath,
    execution: {
      ...execution,
      ...(flow ? { flow, flowKind } : {}),
    },
  } satisfies QaSeedScenarioWithSource;
  resolveQaScenarioRequiredProviderMode(scenario);
  return scenario;
}

export function readQaScenarioPack(): QaScenarioPack {
  if (qaScenarioPackCache) {
    return qaScenarioPackCache;
  }
  const packYaml = readTextFile(QA_SCENARIO_PACK_INDEX_PATH);
  if (!packYaml.trim()) {
    qaScenarioPackCache = {
      version: 1,
      agent: { identityMarkdown: DEFAULT_QA_AGENT_IDENTITY_MARKDOWN },
      kickoffTask: "QA scenarios not available in this distribution.",
      scenarios: [],
    };
    return qaScenarioPackCache;
  }
  const parsedPackFile = parseQaYamlWithContext(
    qaScenarioPackFileSchema,
    YAML.parse(packYaml) as unknown,
    QA_SCENARIO_PACK_INDEX_PATH,
  );
  const scenarios = listQaScenarioYamlPaths().map((relativePath) => {
    const filePath = resolveRepoPath(relativePath, "file");
    if (!filePath) {
      throw new Error(`QA scenario file not found: ${relativePath}`);
    }
    return readQaScenarioFile(filePath, relativePath);
  });
  const seenScenarioIds = new Set<string>();
  for (const scenario of scenarios) {
    if (seenScenarioIds.has(scenario.id)) {
      throw new Error(`duplicate qa scenario id: ${scenario.id}`);
    }
    seenScenarioIds.add(scenario.id);
  }
  qaScenarioPackCache = {
    ...parsedPackFile.pack,
    scenarios,
  };
  return qaScenarioPackCache;
}

function listQaScenarioYamlPaths(): string[] {
  if (qaScenarioYamlPathsCache) {
    return qaScenarioYamlPathsCache;
  }
  const resolved = resolveRepoPath(QA_SCENARIO_DIR_PATH, "directory");
  if (!resolved) {
    return [];
  }
  const scan = walkDirectorySync(resolved, {
    symlinks: "skip",
    descend: (entry) => !entry.name.startsWith("."),
    include: (entry) =>
      entry.kind === "file" &&
      !entry.name.startsWith(".") &&
      entry.name.endsWith(".yaml") &&
      entry.name !== "index.yaml",
  });
  if (scan.failedDirs.length > 0) {
    throw scan.failedDirs[0]!.error;
  }
  qaScenarioYamlPathsCache = scan.entries
    .map((entry) => `${QA_SCENARIO_DIR_PATH}/${entry.relativePath.split(path.sep).join("/")}`)
    .toSorted();
  return qaScenarioYamlPathsCache;
}

export function readQaBootstrapScenarioCatalog() {
  const pack = readQaScenarioPack();
  return {
    agentIdentityMarkdown: pack.agent.identityMarkdown,
    kickoffTask: pack.kickoffTask,
    scenarios: pack.scenarios,
  };
}

export function readQaScenarioById(id: string): QaSeedScenarioWithSource {
  const scenario = readQaScenarioPack().scenarios.find((candidate) => candidate.id === id);
  if (!scenario) {
    throw new Error(`unknown qa scenario: ${id}`);
  }
  return scenario;
}

export function readQaScenarioExecutionConfig(id: string): Record<string, unknown> | undefined {
  return readQaScenarioPack().scenarios.find((candidate) => candidate.id === id)?.execution?.config;
}

import { resolve } from "node:path";
import { resolvePreparedClawHubMatrix } from "../clawhub-prepared-artifact.mjs";
import {
  booleanFlag,
  parseFlagArgs,
  stringFlag,
  stripLeadingPackageManagerSeparator,
} from "./arg-utils.mts";
import {
  collectPluginClawHubReleasePlan,
  type PublishablePluginPackage,
} from "./plugin-clawhub-release.ts";
import {
  parsePluginReleaseSelection,
  parsePluginReleaseSelectionMode,
  type NpmLatestVersionResolver,
  type PluginReleaseSelectionMode,
} from "./plugin-npm-release.ts";

type ClawHubPlanPackage = Pick<PublishablePluginPackage, "packageName">;

type ClawHubDispatchInputs = Record<string, string>;

type ClawHubDispatchTarget = {
  workflow: "plugin-clawhub-release.yml" | "plugin-clawhub-new.yml";
  ref: string;
  shouldDispatch: boolean;
  packages: string[];
  inputs: ClawHubDispatchInputs;
};

type OpenClawReleaseClawHubPlanArgs = {
  bootstrapWorkflowRef: string;
  bootstrapWorkflowSha: string;
  releaseTag: string;
  releaseSha: string;
  releasePublishBranch: string;
  releasePublishFullRef: string;
  releasePublishRunAttempt: string;
  releasePublishRunId: string;
  pluginPublishScope: PluginReleaseSelectionMode;
  plugins: string[];
  skipClawHub?: boolean;
  preparedArtifact?: string;
};

type OpenClawReleaseClawHubPlan = {
  warnings: string[];
  bootstrapWorkflowSha: string;
  clawHubWorkflowRef: string;
  releasePublishBranch: string;
  normal: ClawHubDispatchTarget;
  bootstrap: ClawHubDispatchTarget;
  summary: {
    normalCount: number;
    bootstrapCount: number;
    missingTrustedPublisherCount: number;
    normalPlugins: string;
    bootstrapPlugins: string;
    missingTrustedPlugins: string;
  };
  verifier: {
    clawHubWorkflowRef: string;
  };
};

function requireArg(value: string | undefined, label: string): string {
  const trimmed = value?.trim();
  if (!trimmed) {
    throw new Error(`${label} is required.`);
  }
  return trimmed;
}

function packageNames(packages: readonly ClawHubPlanPackage[]): string[] {
  return packages.map((plugin) => plugin.packageName);
}

function requireCommitSha(value: string | undefined, label: string): string {
  const sha = requireArg(value, label);
  if (!/^[a-f0-9]{40}$/u.test(sha)) {
    throw new Error(`${label} must be a full 40-character lowercase commit SHA.`);
  }
  return sha;
}

function requireBootstrapWorkflowRef(value: string | undefined): string {
  const ref = requireArg(value, "--bootstrap-workflow-ref");
  if (ref !== "main" && !/^release-publish\/[a-f0-9]{12}-[1-9][0-9]*$/u.test(ref)) {
    throw new Error("--bootstrap-workflow-ref must be main or a SHA-pinned release-publish tag.");
  }
  return ref;
}

function requirePositiveInteger(value: string | undefined, label: string): string {
  const result = requireArg(value, label);
  if (!/^[1-9][0-9]*$/u.test(result)) {
    throw new Error(`${label} must be a positive integer.`);
  }
  return result;
}

function assertNoPackageOverlap(
  normalPackages: readonly string[],
  bootstrapPackages: readonly string[],
) {
  const normalPackageSet = new Set(normalPackages);
  const overlap = bootstrapPackages.filter((packageName) => normalPackageSet.has(packageName));
  if (overlap.length > 0) {
    throw new Error(
      `ClawHub release plan routed package(s) to both normal and bootstrap workflows: ${overlap.join(", ")}.`,
    );
  }
}

export function parseOpenClawReleaseClawHubPlanArgs(
  argv: string[],
): OpenClawReleaseClawHubPlanArgs {
  const values = stripLeadingPackageManagerSeparator(argv);
  const stringFlags = [
    ["--prepared-artifact", "preparedArtifact"],
    ["--bootstrap-workflow-ref", "bootstrapWorkflowRef"],
    ["--bootstrap-workflow-sha", "bootstrapWorkflowSha"],
    ["--release-tag", "releaseTag"],
    ["--release-sha", "releaseSha"],
    ["--release-publish-branch", "releasePublishBranch"],
    ["--release-publish-full-ref", "releasePublishFullRef"],
    ["--release-publish-run-attempt", "releasePublishRunAttempt"],
    ["--release-publish-run-id", "releasePublishRunId"],
  ] as const;
  const parsed = {
    preparedArtifact: undefined as string | undefined,
    bootstrapWorkflowRef: undefined as string | undefined,
    bootstrapWorkflowSha: undefined as string | undefined,
    releaseTag: undefined as string | undefined,
    releaseSha: undefined as string | undefined,
    releasePublishBranch: undefined as string | undefined,
    releasePublishFullRef: undefined as string | undefined,
    releasePublishRunAttempt: undefined as string | undefined,
    releasePublishRunId: undefined as string | undefined,
    pluginPublishScope: undefined as PluginReleaseSelectionMode | undefined,
    plugins: [] as string[],
    skipClawHub: false,
  };
  let pluginsFlagProvided = false;
  const valueFlag = (flag: string, key: string, transform?: (value: string) => unknown) =>
    stringFlag(flag, key, {
      allowEmpty: true,
      allowInline: false,
      missingValueMessage: `${flag} requires a value.`,
      rejectShortOptions: true,
      repeatable: true,
      ...(transform ? { transform } : {}),
    });

  parseFlagArgs(
    values,
    parsed,
    [
      ...stringFlags.map(([flag, key]) => valueFlag(flag, key)),
      valueFlag("--plugin-publish-scope", "pluginPublishScope", parsePluginReleaseSelectionMode),
      valueFlag("--plugins", "plugins", (value) => {
        pluginsFlagProvided = true;
        return parsePluginReleaseSelection(value);
      }),
      booleanFlag("--skip-clawhub", "skipClawHub", true, { repeatable: true }),
    ],
    {
      ignoreDoubleDash: false,
      onUnhandledArg(arg) {
        throw new Error(`Unknown argument: ${arg}`);
      },
    },
  );

  const resolvedPluginPublishScope = parsed.pluginPublishScope ?? "all-publishable";
  if (pluginsFlagProvided && parsed.plugins.length === 0) {
    throw new Error("--plugins must include at least one package name.");
  }
  if (resolvedPluginPublishScope === "selected" && !pluginsFlagProvided) {
    throw new Error("plugin-publish-scope=selected requires --plugins.");
  }
  if (resolvedPluginPublishScope === "all-publishable" && pluginsFlagProvided) {
    throw new Error("plugin-publish-scope=all-publishable must not be combined with --plugins.");
  }

  return {
    bootstrapWorkflowRef: requireBootstrapWorkflowRef(parsed.bootstrapWorkflowRef),
    bootstrapWorkflowSha: requireCommitSha(parsed.bootstrapWorkflowSha, "--bootstrap-workflow-sha"),
    releaseTag: requireArg(parsed.releaseTag, "--release-tag"),
    releaseSha: requireCommitSha(parsed.releaseSha, "--release-sha"),
    releasePublishBranch: requireArg(parsed.releasePublishBranch, "--release-publish-branch"),
    releasePublishFullRef: requireArg(parsed.releasePublishFullRef, "--release-publish-full-ref"),
    releasePublishRunAttempt: requirePositiveInteger(
      parsed.releasePublishRunAttempt,
      "--release-publish-run-attempt",
    ),
    releasePublishRunId: requireArg(parsed.releasePublishRunId, "--release-publish-run-id"),
    pluginPublishScope: resolvedPluginPublishScope,
    plugins: parsed.plugins,
    skipClawHub: parsed.skipClawHub,
    ...(parsed.preparedArtifact ? { preparedArtifact: parsed.preparedArtifact } : {}),
  };
}

export async function buildOpenClawReleaseClawHubPlan(
  args: OpenClawReleaseClawHubPlanArgs,
  options: {
    rootDir?: string;
    fetchImpl?: typeof fetch;
    registryBaseUrl?: string;
    resolveLatestVersion?: NpmLatestVersionResolver;
  } = {},
): Promise<OpenClawReleaseClawHubPlan> {
  const bootstrapWorkflowRef = requireBootstrapWorkflowRef(args.bootstrapWorkflowRef);
  const bootstrapWorkflowSha = requireCommitSha(args.bootstrapWorkflowSha, "bootstrapWorkflowSha");
  const releaseTag = requireArg(args.releaseTag, "releaseTag");
  const releaseSha = requireCommitSha(args.releaseSha, "releaseSha");
  const releasePublishBranch = requireArg(args.releasePublishBranch, "releasePublishBranch");
  const releasePublishFullRef = requireArg(args.releasePublishFullRef, "releasePublishFullRef");
  const releasePublishRunAttempt = requirePositiveInteger(
    args.releasePublishRunAttempt,
    "releasePublishRunAttempt",
  );
  const releasePublishRunId = requireArg(args.releasePublishRunId, "releasePublishRunId");
  const prepared =
    !args.skipClawHub && args.preparedArtifact
      ? await resolvePreparedClawHubMatrix({
          descriptor: JSON.parse(args.preparedArtifact),
          candidateSha: releaseSha,
          toolingSha: bootstrapWorkflowSha,
          selectionMode: args.pluginPublishScope,
          plugins: args.plugins,
          sourceRoot: options.rootDir ?? resolve("."),
          token: process.env.GH_TOKEN,
          fetchImpl: options.fetchImpl,
        })
      : undefined;
  const plan =
    args.skipClawHub || prepared
      ? {
          candidates: prepared ?? [],
          bootstrapCandidates: [],
          missingTrustedPublisher: [],
          warnings: [],
        }
      : await collectPluginClawHubReleasePlan({
          rootDir: options.rootDir ?? resolve("."),
          selection: args.plugins,
          selectionMode: args.pluginPublishScope,
          fetchImpl: options.fetchImpl,
          registryBaseUrl: options.registryBaseUrl,
          resolveLatestVersion: options.resolveLatestVersion,
        });

  const normalPackages = packageNames(plan.candidates);
  const bootstrapPackages = [
    ...packageNames(plan.bootstrapCandidates),
    ...packageNames(plan.missingTrustedPublisher),
  ];
  const missingTrustedPlugins = packageNames(plan.missingTrustedPublisher);
  assertNoPackageOverlap(normalPackages, bootstrapPackages);

  const dispatchTarget = (
    kind: "normal" | "bootstrap",
    packages: readonly string[],
  ): ClawHubDispatchTarget => ({
    workflow: kind === "normal" ? "plugin-clawhub-release.yml" : "plugin-clawhub-new.yml",
    ref: bootstrapWorkflowRef,
    shouldDispatch: packages.length > 0,
    packages: [...packages],
    inputs: packages.length
      ? {
          ...(kind === "normal" ? { publish_scope: "selected" } : {}),
          ref: releaseSha,
          ...(kind === "bootstrap" ? { bootstrap_workflow_sha: bootstrapWorkflowSha } : {}),
          release_tag: releaseTag,
          release_publish_run_attempt: releasePublishRunAttempt,
          ...(kind === "normal"
            ? {
                release_publish_full_ref: releasePublishFullRef,
                release_publish_workflow_sha: bootstrapWorkflowSha,
              }
            : {}),
          plugins: packages.join(","),
          release_publish_run_id: releasePublishRunId,
          release_publish_branch: releasePublishBranch,
        }
      : {},
  });
  const result = {
    warnings: plan.warnings,
    bootstrapWorkflowSha,
    clawHubWorkflowRef: bootstrapWorkflowRef,
    releasePublishBranch,
    normal: dispatchTarget("normal", normalPackages),
    bootstrap: dispatchTarget("bootstrap", bootstrapPackages),
    summary: {
      normalCount: normalPackages.length,
      bootstrapCount: bootstrapPackages.length,
      missingTrustedPublisherCount: missingTrustedPlugins.length,
      normalPlugins: normalPackages.join(","),
      bootstrapPlugins: bootstrapPackages.join(","),
      missingTrustedPlugins: missingTrustedPlugins.join(","),
    },
    verifier: {
      clawHubWorkflowRef: bootstrapWorkflowRef,
    },
  };
  if (args.preparedArtifact && result.normal.shouldDispatch) {
    result.normal.inputs.publish_scope = args.pluginPublishScope;
    delete result.normal.inputs.plugins;
    if (args.plugins.length > 0) {
      result.normal.inputs.plugins = args.plugins.join(",");
    }
    result.normal.inputs.prepared_artifact = args.preparedArtifact;
  }
  return result;
}

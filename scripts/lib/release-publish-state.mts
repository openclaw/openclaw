import { execFileSync } from "node:child_process";
import { lt as semverLt, parse as parseSemver } from "semver";
import { runTasksWithConcurrency } from "../../src/utils/run-with-concurrency.js";
import { validateNpmPublishBoundary } from "../openclaw-npm-extended-stable-release.mjs";
import corePackagePolicy from "./npm-core-release-packages.json" with { type: "json" };
import {
  fetchNpmRegistryPackumentWithRetry,
  resolveNpmPublishPlan,
  resolveNpmVersionPublicationDecision,
} from "./npm-publish-plan.mjs";
import {
  collectPluginReleaseVersionFloorErrors,
  parsePluginReleaseSelection,
  resolveSelectedPublishablePluginPackages,
} from "./plugin-npm-release.ts";
import {
  collectPublishablePluginPackagesFromCandidates,
  type PluginPackageJson,
  type PublishablePluginPackage,
} from "./plugin-publication-collector.ts";
import { isPluginPublicationEnabled } from "./plugin-publication-target.mjs";
import { isRecord } from "./record-shared.mjs";
import type { ReleasePublishGate } from "./release-publish-gates.mts";
import type { ReleaseNpmDecision } from "./release-publish-inputs.mjs";
import {
  createPublishPreflightGh,
  publishPreflightGhError,
  readPublishPreflightRelease,
  type PublishPreflightGh,
} from "./release-publish-preflight-evidence.mts";
import { collectReleaseVersionFloorErrors } from "./release-version.mjs";

type InventorySource = { rootDir: string; sourceSha: string };
function publicationTree(input: InventorySource) {
  if (!/^[a-f0-9]{40}$/u.test(input.sourceSha)) {
    throw new Error("Package inventory requires an exact lowercase 40-character source SHA.");
  }
  const git = (args: string[]) =>
    execFileSync("git", args, {
      cwd: input.rootDir,
      encoding: "utf8",
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
      maxBuffer: 8 * 1024 * 1024,
    });
  try {
    git(["cat-file", "-e", `${input.sourceSha}^{commit}`]);
  } catch {
    throw new Error(
      `Release source ${input.sourceSha} is not available locally. Run git fetch --no-tags origin ${input.sourceSha}, then repeat preflight.`,
    );
  }
  const paths = new Set(
    git([
      "ls-tree",
      "-r",
      "--name-only",
      "-z",
      input.sourceSha,
      "--",
      "extensions",
      "packages",
    ]).split("\0"),
  );
  const read = (path: string) => git(["show", `${input.sourceSha}:${path}`]);
  return { paths, read };
}

export function readNpmBetaFloorRoster(input: InventorySource) {
  const { paths, read } = publicationTree(input);
  const root = JSON.parse(read("package.json")) as PluginPackageJson;
  const policy: unknown = JSON.parse(read("scripts/lib/npm-core-release-packages.json"));
  if (!Array.isArray(policy) || !policy.length) {
    throw new Error("Invalid core npm package policy.");
  }
  const roster = new Set(["openclaw"]);
  for (const entry of policy) {
    if (
      !isRecord(entry) ||
      typeof entry.path !== "string" ||
      !/^packages\/[a-z0-9-]+$/u.test(entry.path) ||
      typeof entry.name !== "string" ||
      !/^@openclaw\/[a-z0-9-]+$/u.test(entry.name)
    ) {
      throw new Error("Invalid core npm package policy entry.");
    }
    const path = `${entry.path}/package.json`;
    const included =
      entry.dependency !== undefined
        ? typeof entry.dependency === "string" &&
          typeof root.dependencies?.[entry.dependency] === "string"
        : paths.has(path) &&
          (JSON.parse(read(path)) as PluginPackageJson).openclaw?.release?.publishToNpm === true;
    if (included) {
      roster.add(entry.name);
    }
  }
  for (const path of paths) {
    if (!/^extensions\/[^/]+\/package\.json$/u.test(path)) {
      continue;
    }
    const plugin = JSON.parse(read(path)) as PluginPackageJson;
    if (!isPluginPublicationEnabled(plugin, "npm")) {
      continue;
    }
    if (
      plugin.private === true ||
      typeof plugin.name !== "string" ||
      !/^@openclaw\/[a-z0-9][a-z0-9._-]*$/u.test(plugin.name)
    ) {
      throw new Error(`Invalid npm sync plugin: ${path}.`);
    }
    roster.add(plugin.name);
  }
  return roster;
}

export function readReleasePublicationPackages(input: {
  rootDir: string;
  sourceSha: string;
  npmDistTag: string;
  pluginPublishScope: "selected" | "all-publishable";
  plugins?: string;
}) {
  const { paths, read } = publicationTree(input);
  const root: unknown = JSON.parse(read("package.json"));
  if (!isRecord(root) || typeof root.version !== "string") {
    throw new Error("Release source package.json is missing its version.");
  }
  const version = root.version;
  const dependencies = isRecord(root.dependencies) ? root.dependencies : {};
  const corePackages = corePackagePolicy.flatMap((policy) => {
    const path = `${policy.path}/package.json`;
    const requiredDependency =
      policy.dependency && typeof dependencies[policy.dependency] === "string";
    if (!paths.has(path)) {
      if (requiredDependency) {
        throw new Error(`Publishable core package manifest is missing: ${path}`);
      }
      return [];
    }
    const manifest = JSON.parse(read(path)) as PluginPackageJson;
    if (
      policy.dependency ? !requiredDependency : manifest.openclaw?.release?.publishToNpm !== true
    ) {
      return [];
    }
    if (manifest.name !== policy.name || manifest.version !== version) {
      throw new Error(`${path} must publish ${policy.name}@${version}.`);
    }
    return [{ packageName: policy.name, version }];
  });
  const candidates = [...paths]
    .filter((path) => /^extensions\/[^/]+\/package\.json$/u.test(path))
    .map((path) => {
      const packageDir = path.slice(0, -"/package.json".length);
      return {
        extensionId: packageDir.slice("extensions/".length),
        packageDir,
        packageJson: JSON.parse(read(path)) as PluginPackageJson,
        readmeText: paths.has(`${packageDir}/README.md`)
          ? read(`${packageDir}/README.md`)
          : undefined,
      };
    });
  const selection = parsePluginReleaseSelection(input.plugins);
  if (input.pluginPublishScope === "selected" && selection.length === 0) {
    throw new Error("plugin_publish_scope=selected requires a nonempty plugins selection.");
  }
  const select = (target: "npm" | "clawhub") => {
    const plugins = collectPublishablePluginPackagesFromCandidates(candidates, target, {
      ...(input.pluginPublishScope === "selected" ? { packageNames: selection } : {}),
      ...(target === "npm" && input.npmDistTag === "extended-stable"
        ? { npmDistTag: "extended-stable", rootVersion: version }
        : {}),
    });
    return input.pluginPublishScope === "selected"
      ? resolveSelectedPublishablePluginPackages({ plugins, selection })
      : plugins;
  };
  return { version, corePackages, npmPlugins: select("npm"), clawhubPlugins: select("clawhub") };
}

export async function observeReleaseNpmState(input: {
  version: string;
  npmDistTag: string;
  plugins: readonly PublishablePluginPackage[];
  corePackages?: readonly { packageName: string; version: string }[];
  publishOpenclawNpm?: boolean;
  betaFloorRoster?: ReadonlySet<string>;
  npmDecisions?: readonly ReleaseNpmDecision[];
}) {
  const gates: ReleasePublishGate[] = [];
  const corePackages = input.publishOpenclawNpm === false ? [] : (input.corePackages ?? []);
  const coreNames = new Set(["openclaw", ...corePackages.map((pkg) => pkg.packageName)]);
  const floorErrors = [
    ...(input.publishOpenclawNpm === false ? [] : collectReleaseVersionFloorErrors(input.version)),
    ...collectPluginReleaseVersionFloorErrors(input.plugins),
    ...collectPluginReleaseVersionFloorErrors(corePackages),
  ];
  gates.push({
    id: "npm.version-floors",
    status: floorErrors.length ? "FAIL" : "PASS",
    message: floorErrors.length
      ? floorErrors.join(" ")
      : "Selected packages satisfy release version floors.",
    remediation: floorErrors.length
      ? "Select a release candidate whose package versions satisfy the canonical release floors."
      : "",
  });
  const packages = [
    ...(input.publishOpenclawNpm === false
      ? []
      : [{ packageName: "openclaw", version: input.version }]),
    ...corePackages,
    ...input.plugins,
  ];
  const observed = await runTasksWithConcurrency({
    limit: 8,
    tasks: packages.map((pkg) => async () => {
      const id = `npm.package.${pkg.packageName}`;
      try {
        const core = coreNames.has(pkg.packageName);
        const sealed = input.npmDecisions?.find(
          (entry) => entry.packageName === pkg.packageName && entry.packageVersion === pkg.version,
        );
        if (input.npmDecisions && !sealed) {
          throw new Error("Selected package is absent from the sealed publication decisions.");
        }
        let published: boolean;
        let bootstrap: boolean;
        let plan: ReturnType<typeof resolveNpmPublishPlan>;
        let route: ReleaseNpmDecision["route"];
        let supersededBy: string | null;
        let tags: Record<string, unknown> = {};
        let versions: Record<string, unknown> = {};
        let missing = false;
        if (!sealed || input.betaFloorRoster) {
          const registry = await fetchNpmRegistryPackumentWithRetry({
            packageName: pkg.packageName,
            packageUrl: `https://registry.npmjs.org/${encodeURIComponent(pkg.packageName)}`,
            maxBytes: 16 * 1024 * 1024,
            timeoutMs: 15_000,
            attempts: 2,
            redirect: "manual",
            exactVersion: pkg.version,
          });
          if (
            registry.status !== 404 &&
            (!registry.ok ||
              !isRecord(registry.packument) ||
              !isRecord(registry.packument.versions))
          ) {
            throw new Error(
              `npm returned HTTP ${registry.status} or an invalid package inventory.`,
            );
          }
          const packument = isRecord(registry.packument) ? registry.packument : {};
          versions = isRecord(packument.versions) ? packument.versions : {};
          missing = registry.status === 404;
          tags = isRecord(packument["dist-tags"]) ? packument["dist-tags"] : {};
          if (input.betaFloorRoster && !missing && !isRecord(packument["dist-tags"])) {
            throw new Error("Cannot project the beta floor without npm dist-tags.");
          }
        }
        if (sealed) {
          published = sealed.decision !== "plan";
          bootstrap = sealed.bootstrap;
          plan = sealed.plan;
          route = sealed.route;
          supersededBy = sealed.supersededBy;
        } else {
          published = Object.hasOwn(versions, pkg.version);
          bootstrap = missing;
          plan = resolveNpmPublishPlan(
            pkg.version,
            typeof tags.beta === "string" ? tags.beta : undefined,
            input.npmDistTag === "extended-stable" ? input.npmDistTag : undefined,
          );
          if (core) {
            validateNpmPublishBoundary(pkg.version, input.npmDistTag);
            if (input.npmDistTag === "beta") {
              plan.publishTag = "beta";
              plan.mirrorDistTags = [];
            }
          }
          if (!bootstrap && Object.keys(versions).length === 0) {
            throw new Error(
              "The package exists with empty version history; missing-package bootstrap cannot be inferred.",
            );
          }
          if (bootstrap && core) {
            throw new Error(
              "Core publication requires an existing package configured for trusted publishing; plugin token-bootstrap approval does not apply.",
            );
          }
          ({ route, supersededBy } = bootstrap
            ? { route: null, supersededBy: null }
            : resolveNpmVersionPublicationDecision({
                packageVersion: pkg.version,
                publishPlan: plan,
                distTags: tags,
                published,
              }));
        }
        const pluginSelectorRepair = !core && route && route !== "npm-readback";
        const gate: ReleasePublishGate = {
          id,
          status: pluginSelectorRepair ? "FAIL" : bootstrap || published ? "WARN" : "PASS",
          message: `${pkg.packageName}@${pkg.version}: ${bootstrap ? "not visible in npm; possible token bootstrap" : supersededBy ? `already published; dist-tag ${plan.publishTag} stays at ${supersededBy} (superseded)` : published ? `already published (${route})` : `not published; ${plan.publishTag} publication planned`}.`,
          remediation: pluginSelectorRepair
            ? "Repair the reported npm dist-tag through credential-isolated release tooling, then repeat preflight; this plugin publisher only reads back existing versions."
            : supersededBy
              ? "No publication or dist-tag move; the newer release keeps the selector. Retain the exact selection."
              : bootstrap
                ? "Reconcile any recent publication first. Otherwise verify bootstrap approval eligibility and ask the release credential owner to confirm NPM_TOKEN readiness and scope/package-creation access."
                : published && pkg.packageName === "openclaw"
                  ? "Supply openclaw_npm_resume_run_id for the verified original successful publisher; resume rechecks immutable tarball identity."
                  : published
                    ? "Retain the exact selection; published package versions are reused."
                    : "",
        };
        if (input.betaFloorRoster && gate.status !== "FAIL") {
          if (missing && !bootstrap) {
            throw new Error("Cannot project the beta floor for a missing existing package.");
          }
          const selector = (name: "latest" | "beta") => {
            const value = tags[name];
            if (value === undefined) {
              return undefined;
            }
            const parsed = typeof value === "string" ? parseSemver(value) : null;
            if (!parsed || parsed.patch >= 33) {
              throw new Error(`Unsupported regular npm ${name} selector.`);
            }
            return parsed.version;
          };
          // A sealed plan predates any accepted write. The publisher reads back
          // already-public bytes instead of advancing their primary selector.
          const alreadyVisible = Object.hasOwn(versions, pkg.version);
          const writes = !alreadyVisible && !published;
          if (alreadyVisible && !published) {
            gate.status = "WARN";
            gate.message = `${pkg.packageName}@${pkg.version}: already visible despite the sealed plan; projecting unchanged selectors.`;
            gate.remediation =
              "Reconcile the original publisher and immutable bytes before dispatch.";
          }
          const currentLatest = selector("latest");
          const currentBeta = selector("beta");
          const projected = writes && plan.publishTag === "latest" ? pkg.version : currentLatest;
          const beta = writes && plan.publishTag === "beta" ? pkg.version : currentBeta;
          if (!projected) {
            gate.message += " No projected latest selector.";
          } else if (beta && !semverLt(beta, projected)) {
            gate.message += ` Projected latest=${projected}; ${beta === currentBeta ? "preserve" : "publish"} ${beta} on beta.`;
          } else if (!input.betaFloorRoster.has(pkg.packageName)) {
            throw new Error(
              `beta=${beta ?? "missing"} below projected latest=${projected}; missing from the main sync_beta_to_stable roster.`,
            );
          } else {
            gate.status = "WARN";
            gate.message += ` beta=${beta ?? "missing"} below projected latest=${projected}; sync_beta_to_stable required.`;
            gate.remediation +=
              " Verify the release-ledger sync route before writing and read back both selectors after sync.";
          }
        }
        return { gate, pkg, bootstrap, published, known: true };
      } catch (error) {
        return {
          gate: {
            id,
            status: "FAIL",
            message: `${pkg.packageName}@${pkg.version}: ${error instanceof Error ? error.message : String(error)}`,
            remediation:
              "Resolve the registry or canonical publication-route error and repeat preflight before dispatch.",
          } satisfies ReleasePublishGate,
          pkg,
          bootstrap: false,
          published: false,
          known: false,
        };
      }
    }),
  });
  if (observed.hasError) {
    throw observed.firstError;
  }
  gates.push(...observed.results.map((result) => result.gate));
  return {
    gates,
    bootstrapCandidates: observed.results
      .filter((result) => result.bootstrap)
      .map((result) => result.pkg),
    publishedPackages: observed.results
      .filter((result) => result.published)
      .map((result) => result.pkg),
    unknownPackages: observed.results.filter((result) => !result.known).map((result) => result.pkg),
  };
}

type Run = {
  id: number;
  run_attempt: number;
  status: string;
  event: string;
  display_title: string;
  head_branch?: string;
  html_url: string;
};

export function observeReleaseGitHubState(input: {
  repository: string;
  releaseTag: string;
  sourceSha: string;
  npmDistTag: string;
  runGh?: PublishPreflightGh;
  budgetMs?: number;
  now?: () => number;
  onProgress?: (message: string) => void;
}) {
  const gates: ReleasePublishGate[] = [];
  const now = input.now ?? Date.now;
  const budgetMs =
    input.budgetMs ?? Number(process.env.OPENCLAW_RELEASE_OBSERVATION_BUDGET_MS ?? 180_000);
  if (!Number.isSafeInteger(budgetMs) || budgetMs < 1) {
    throw new Error("GitHub observation budget must be a positive integer in milliseconds.");
  }
  const deadline = now() + budgetMs;
  const progress =
    input.onProgress ??
    ((message: string) =>
      process.stderr.write(`[release-publish-preflight] github.observation ${message}\n`));
  const execute = input.runGh ?? createPublishPreflightGh();
  let readCommand = "";
  const runGh: PublishPreflightGh = (args) => {
    readCommand = ["gh", ...args]
      .map((arg) => (/^[-\w]+$/u.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`))
      .join(" ");
    const remaining = deadline - now();
    if (remaining <= 0) {
      throw new Error(
        `GitHub observation budget exhausted (${budgetMs} ms); not inspected: ${readCommand}`,
      );
    }
    return execute(args, { timeoutMs: Math.min(60_000, remaining) });
  };
  const raw = (endpoint: string) =>
    runGh([
      "api",
      `repos/${input.repository}/${endpoint}`,
      "--method",
      "GET",
      ...(endpoint.endsWith("/logs") ? ["--allow-escape-sequences"] : []),
    ]);
  const api = (endpoint: string): unknown => JSON.parse(raw(endpoint));
  let release: Record<string, unknown> | undefined;
  try {
    const lookup = readPublishPreflightRelease(runGh, input.repository, input.releaseTag, progress);
    release = lookup.state === "found" ? lookup.release : undefined;
    gates.push({
      id: "github.release",
      status: lookup.state === "absent" ? "PASS" : "WARN",
      message:
        lookup.state === "found"
          ? `${lookup.release.draft ? "Draft" : "Published"} GitHub release already exists: ${lookup.release.html_url}`
          : lookup.state === "unresolved"
            ? lookup.message
            : "No GitHub release exists for the tag.",
      remediation: release
        ? "Resume the existing release and preserve its assets and publication evidence."
        : lookup.state === "unresolved"
          ? "Inspect the release with credentials that can view drafts before dispatch."
          : "",
    });
  } catch (error) {
    gates.push({
      id: "github.release",
      status: "WARN",
      message: `GitHub release state could not be read: ${publishPreflightGhError(error)}`,
      remediation: `Inspect authenticated release visibility and exact tag ${input.releaseTag}: ${readCommand}`,
    });
  }
  for (const workflow of ["openclaw-release-publish.yml", "plugin-npm-release.yml"]) {
    const runs = new Map<number, Run>();
    const unresolved: string[] = [];
    const unreadCommands: string[] = [];
    for (const status of [
      "in_progress",
      "queued",
      "waiting",
      "pending",
      "requested",
      "action_required",
    ]) {
      const endpoint = `actions/workflows/${workflow}/runs?status=${status}&per_page=100`;
      progress(`workflow ${workflow} inventory ${status} (${runs.size} active runs found)`);
      try {
        const response = api(endpoint);
        if (
          !isRecord(response) ||
          !Array.isArray(response.workflow_runs) ||
          typeof response.total_count !== "number"
        ) {
          throw new Error("Invalid run inventory.");
        }
        for (const run of response.workflow_runs) {
          if (
            !isRecord(run) ||
            typeof run.id !== "number" ||
            typeof run.run_attempt !== "number" ||
            typeof run.status !== "string" ||
            typeof run.event !== "string" ||
            typeof run.display_title !== "string" ||
            typeof run.html_url !== "string"
          ) {
            throw new Error("Invalid workflow run record.");
          }
          runs.set(run.id, run as Run);
        }
        if (response.total_count > 100) {
          throw new Error("Active-run inventory exceeds the bounded first page.");
        }
      } catch (error) {
        unresolved.push(`${status}: ${publishPreflightGhError(error)}`);
        unreadCommands.push(`gh api 'repos/${input.repository}/${endpoint}' --method GET`);
      }
    }
    if (unresolved.length) {
      gates.push({
        id: `concurrency.${workflow}.inventory`,
        status: "WARN",
        message: `Active-run inventory unresolved: ${unresolved.join("; ")}`,
        remediation: unreadCommands.join("\n"),
      });
    }
    let candidates = 0;
    for (const run of runs.values()) {
      if (run.event !== "workflow_dispatch") {
        continue;
      }
      const parent = workflow === "openclaw-release-publish.yml";
      if (
        parent &&
        typeof run.head_branch === "string" &&
        /^release-publish\/[a-f0-9]{12}-[1-9][0-9]*$/u.test(run.head_branch) &&
        /^ClawHub registry update \[[^\]\r\n]+\]$/u.test(run.display_title)
      ) {
        continue;
      }
      const npm = workflow === "plugin-npm-release.yml";
      const titleSha = npm
        ? /^Plugin NPM (?:Release|Artifact Preflight|Trusted Publisher Preflight) \[(?:default|extended-stable)\] ([a-f0-9]{40})$/u.exec(
            run.display_title,
          )?.[1]
        : undefined;
      if (titleSha && titleSha !== input.sourceSha) {
        continue;
      }
      let match = titleSha === input.sourceSha;
      let evidence = match ? "exact workflow run title" : "dispatch inputs unavailable";
      let parentRunId: string | undefined;
      if (!match && candidates++ < 10) {
        progress(
          `workflow ${workflow}: inspecting candidate run ${run.id} ${candidates}/${runs.size} via job log (attempt ${run.run_attempt})`,
        );
        try {
          const jobs = api(`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`);
          const job =
            isRecord(jobs) && Array.isArray(jobs.jobs)
              ? jobs.jobs.find(
                  (entry) =>
                    isRecord(entry) && entry.status === "completed" && typeof entry.id === "number",
                )
              : undefined;
          if (isRecord(job) && typeof job.id === "number") {
            const log = raw(`actions/jobs/${job.id}/logs`);
            const env = (key: string) => {
              const values = [
                ...log.matchAll(new RegExp(`^\\S+ +${key}: ([^\\r\\n]*)$`, "gmu")),
              ].map((value) => value[1]);
              return values.length && new Set(values).size === 1 ? values[0] : undefined;
            };
            const value = env(parent ? "RELEASE_NPM_DIST_TAG" : "TARGET_REF");
            if (value !== undefined && value !== (parent ? input.npmDistTag : input.sourceSha)) {
              continue;
            }
            match = value === (parent ? input.npmDistTag : input.sourceSha);
            evidence = match
              ? `exact job ${job.id} dispatch environment`
              : "dispatch inputs incomplete in available job log";
            parentRunId = env("RELEASE_PUBLISH_RUN_ID");
          }
        } catch (error) {
          evidence = `dispatch inputs unavailable: ${publishPreflightGhError(error)}; read: ${readCommand}`;
        }
      } else if (!match) {
        evidence = "candidate inspection limit (10) reached; dispatch inputs not inspected";
      }
      let orphan = "";
      if (match && parentRunId && /^[1-9][0-9]*$/u.test(parentRunId)) {
        try {
          progress(`candidate run ${run.id}: inspecting parent ${parentRunId}`);
          const producer = api(`actions/runs/${parentRunId}`);
          if (isRecord(producer) && producer.status === "completed") {
            orphan = ` Parent ${parentRunId} is terminal (${String(producer.conclusion)}); this may be a detached child or orphan.`;
          }
        } catch (error) {
          gates.push({
            id: `concurrency.${workflow}.${run.id}.parent`,
            status: "WARN",
            message: `Parent ${parentRunId} ownership unresolved: ${publishPreflightGhError(error)}`,
            remediation: readCommand,
          });
        }
      }
      gates.push({
        id: `concurrency.${workflow}.${run.id}`,
        status: match ? "FAIL" : "WARN",
        message: `${run.status} run ${run.id}: ${match ? "same concurrency group" : "possible concurrency blocker"} (${evidence}).${orphan} ${run.html_url}`,
        remediation: match
          ? `Inspect and reconcile run ${run.id} before dispatch; do not cancel without checking parent ownership. gh api repos/${input.repository}/actions/runs/${run.id} --method GET`
          : `Resolve the run's exact ${parent ? "npm_dist_tag" : "ref"} inputs before dispatch: gh api 'repos/${input.repository}/actions/runs/${run.id}/jobs?per_page=100' --method GET`,
      });
    }
    if (
      !unresolved.length &&
      !gates.some((gate) => gate.id.startsWith(`concurrency.${workflow}.`))
    ) {
      gates.push({
        id: `concurrency.${workflow}.clear`,
        status: "PASS",
        message: "No matching active dispatch runs found in the current concurrency inventory.",
        remediation: "",
      });
    }
  }
  return { gates, release };
}

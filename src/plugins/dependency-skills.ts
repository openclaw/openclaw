import path from "node:path";
import { redactSensitiveUrl } from "@openclaw/net-policy/redact-sensitive-url";
import type {
  PluginsSkillsReadParams,
  PluginsSkillsReadResult,
} from "../../packages/gateway-protocol/src/schema/plugin-skills.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { fetchClawHubPluginSkill } from "../infra/clawhub-plugin-skills.js";
import { sha256Hex } from "../infra/crypto-digest.js";
import { buildWorkspaceSkillStatus } from "../skills/discovery/status.js";
import {
  parseSkillFrontmatter,
  resolveSkillManifestMetadata,
} from "../skills/loading/frontmatter.js";
import { validatePluginSkillPath } from "../skills/loading/plugin-skill-bundle.js";
import { createSyntheticSourceInfo } from "../skills/loading/skill-contract.js";
import type { SkillEntry } from "../skills/types.js";
import { resolvePluginDiscoveryIdentity } from "./catalog-discovery.js";
import { ManagedPluginLifecycleError } from "./management-lifecycle-error.js";
import { readManagedPluginSkill } from "./management-skill-read.js";

export async function readDependencySkill(
  source: PluginsSkillsReadParams,
  config: OpenClawConfig,
  options?: { includeBinary: boolean },
): Promise<PluginsSkillsReadResult> {
  if (source.path !== undefined) {
    try {
      validatePluginSkillPath(source.path);
    } catch {
      throw new ManagedPluginLifecycleError("Invalid plugin skill bundle path.");
    }
  }
  if (source.source === "installed") {
    return readManagedPluginSkill({
      config,
      pluginId: source.pluginId,
      skillName: source.skillName,
      path: source.path,
      version: source.version,
      ...(options?.includeBinary ? { includeBinary: true } : {}),
    });
  }
  const identity = resolvePluginDiscoveryIdentity(source.catalogId);
  if (!identity || identity.origin !== "clawhub") {
    throw new ManagedPluginLifecycleError("Unknown ClawHub plugin identity.");
  }
  return fetchClawHubPluginSkill({
    packageName: identity.identity,
    version: source.version,
    skillName: source.skillName,
    path: source.path,
    ...(options?.includeBinary ? { includeBinary: true } : {}),
  });
}

function dependencyEntry(bundle: PluginsSkillsReadResult, baseDir: string): SkillEntry {
  const file = bundle.files.find((candidate) => candidate.path === bundle.entryPath);
  if (!bundle.inventoryComplete || file?.status !== "ready" || file.content === undefined) {
    throw new Error("Plugin skill requirements are unavailable. No dependencies were installed.");
  }
  const frontmatter = parseSkillFrontmatter(file.content);
  const filePath = path.join(baseDir, bundle.entryPath);
  return {
    frontmatter,
    metadata: resolveSkillManifestMetadata(frontmatter),
    skill: {
      name: bundle.name,
      description: frontmatter.description ?? "",
      baseDir,
      filePath,
      source: "openclaw-resources",
      fileHost: "gateway",
      sourceInfo: createSyntheticSourceInfo(filePath, { source: "openclaw-resources" }),
      disableModelInvocation: true,
    },
  };
}

export async function describePluginSkillDependencies(
  bundle: PluginsSkillsReadResult,
  config: OpenClawConfig,
): Promise<NonNullable<PluginsSkillsReadResult["dependencies"]>> {
  const entry = dependencyEntry(bundle, ".");
  const report = buildWorkspaceSkillStatus(".", { config, entries: [entry], files: [] });
  const status = report.skills[0]!;
  const { resolveInstallerKindReadiness } = await import("../skills/lifecycle/install.js");
  const installers = await Promise.all(
    status.install.map(async (option) => {
      const readiness = await resolveInstallerKindReadiness(option.kind);
      const spec = entry.metadata?.install?.find(
        (candidate, index) => (candidate.id ?? candidate.kind + "-" + index).trim() === option.id,
      );
      if (!spec) {
        throw new Error("Selected skill installer is unavailable.");
      }
      const specifier =
        spec?.formula ??
        spec?.package ??
        spec?.module ??
        (spec?.url ? redactSensitiveUrl(spec.url) : undefined);
      return { ...option, ...readiness, specifier, recipeDigest: sha256Hex(JSON.stringify(spec)) };
    }),
  );
  const bins = status.requirements.bins;
  const anyBins = status.requirements.anyBins;
  const anyChoice =
    anyBins.find((bin) => !status.missing.anyBins.includes(bin)) ??
    anyBins.find((bin) => installers.some((installer) => installer.bins.includes(bin))) ??
    anyBins[0];
  return {
    digest: sha256Hex(bundle.files.find((file) => file.path === bundle.entryPath)!.content!),
    binaries: [
      ...bins.map((name) => ({ name, installed: !status.missing.bins.includes(name) })),
      ...(anyChoice
        ? [{ name: anyChoice, installed: !status.missing.anyBins.includes(anyChoice) }]
        : []),
    ],
    installers,
  };
}

export async function installPluginSkillDependency(params: {
  source: PluginsSkillsReadParams;
  digest: string;
  installId: string;
  config: OpenClawConfig;
  timeoutMs?: number;
  beforePersistentApply: () => void;
}) {
  const source = { ...params.source, path: undefined };
  if (source.source === "catalog") {
    const identity = resolvePluginDiscoveryIdentity(source.catalogId);
    if (!identity || identity.origin !== "clawhub") {
      throw new ManagedPluginLifecycleError("Unknown ClawHub plugin identity.");
    }
    const { checkClawHubPackageTrust } = await import("../infra/clawhub-install-trust.js");
    const trust = await checkClawHubPackageTrust({
      subject: { kind: "plugin", packageName: identity.identity },
      version: source.version,
      confirmInstall: (warning) => !warning,
    });
    if (!trust.ok) {
      throw new Error(
        trust.warning && !trust.code
          ? "Review this plugin’s security warning in plugin details before installing its dependencies."
          : trust.error,
      );
    }
  }
  const bundle = await readDependencySkill(source, params.config, { includeBinary: true });
  const dependencies = await describePluginSkillDependencies(bundle, params.config);
  if (dependencies.digest !== params.digest) {
    throw new Error("Plugin skill requirements changed. Review the install card again.");
  }
  const installer = dependencies.installers.find((option) => option.id === params.installId);
  if (!installer) {
    throw new Error(
      "The selected installer is no longer available. Review the install card again.",
    );
  }
  if (
    installer.bins.length &&
    installer.bins.every((bin) =>
      dependencies.binaries.some((binary) => binary.name === bin && binary.installed),
    )
  ) {
    return {
      ok: true,
      message: "Required binaries are already installed.",
      stdout: "",
      stderr: "",
      code: 0,
    };
  }
  if (!installer.ready) {
    throw new Error("Required installer is unavailable: " + (installer.reason ?? installer.kind));
  }
  const files = [];
  for (const file of bundle.files) {
    const current =
      file.status === "deferred"
        ? (
            await readDependencySkill({ ...source, path: file.path }, params.config, {
              includeBinary: true,
            })
          ).files.find((candidate) => candidate.path === file.path)
        : file;
    if (
      !current ||
      (current.status !== "ready" && current.status !== "binary") ||
      current.content === undefined
    ) {
      throw new Error(
        "The complete skill source is required to review its installer. Open plugin details.",
      );
    }
    files.push({
      path: file.path,
      content: current.content,
      ...(current.encoding ? { encoding: current.encoding } : {}),
    });
  }
  const { installSkillEntry, withSkillInstallBundle } =
    await import("../skills/lifecycle/install.js");
  return withSkillInstallBundle(
    { name: bundle.name, description: "Plugin dependency install review" },
    files,
    (baseDir) =>
      installSkillEntry({
        skillName: bundle.name,
        installId: params.installId,
        workspaceDir: baseDir,
        config: params.config,
        timeoutMs: params.timeoutMs,
        beforePersistentApply: params.beforePersistentApply,
        entry: dependencyEntry(bundle, baseDir),
        gatewayHost: true,
      }),
  );
}

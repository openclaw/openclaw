import type { OpenClawConfig } from "../config/types.openclaw.js";
import { templateAddCapabilityChange } from "./application-plan.js";
import type { TemplateDirectorySnapshot } from "./dependency-directory.js";
import { preflightTemplatePackage } from "./package-preflight.js";
import { templateManifestWorkspaceConflictsWithPath } from "./schema.js";
import type {
  TemplateAddPlanAction,
  TemplateBundledDependency,
  TemplateDiagnostic,
  TemplateManifest,
  TemplatePackagePreflight,
} from "./types.js";

/** Bind local dependency identity, native preflight and destination ownership to one reviewed action. */
export async function planBundledTemplateDependency(params: {
  dependency: TemplateBundledDependency;
  manifest: TemplateManifest;
  declarationPath: string;
  packageRoot: string;
  workspace: string;
  snapshot?: TemplateDirectorySnapshot;
  config?: OpenClawConfig;
  packagePreflight?: TemplatePackagePreflight;
  skillNames: Set<string>;
  skillTargets: Set<string>;
  referencedSkillTargets: ReadonlySet<string>;
  /** Bundled plugin install ID to the first folder that declared it. */
  pluginTargets: Map<string, string>;
}) {
  const { dependency, workspace, packageRoot, snapshot } = params;
  const preflight = params.packagePreflight
    ? await params.packagePreflight(dependency, workspace, { packageRoot, snapshot })
    : await preflightTemplatePackage(dependency, workspace, {
        packageRoot,
        snapshot,
        config: params.config,
        prepareDependencies: false,
      });
  const collision =
    dependency.kind === "skill" &&
    preflight.installId &&
    (params.referencedSkillTargets.has(preflight.installId.toLowerCase()) ||
      params.skillTargets.has(preflight.installId.toLowerCase()) ||
      (preflight.name && params.skillNames.has(preflight.name.normalize("NFC").toLowerCase())) ||
      templateManifestWorkspaceConflictsWithPath(params.manifest, `skills/${preflight.installId}`));
  const pluginCollision =
    dependency.kind === "plugin" && preflight.installId
      ? params.pluginTargets.get(preflight.installId)
      : undefined;
  const incompletePlugin =
    dependency.kind === "plugin" &&
    (!preflight.detectedFormat ||
      !preflight.adapterIdentity ||
      !preflight.declaredCapabilities ||
      !preflight.capabilityGrants ||
      !preflight.capabilityGrantsByPluginId ||
      Object.keys(preflight.capabilityGrantsByPluginId).length === 0);
  const blocked =
    !preflight.ok ||
    !preflight.snapshot ||
    !preflight.name ||
    !preflight.installId ||
    Boolean(collision) ||
    pluginCollision !== undefined ||
    incompletePlugin;
  if (dependency.kind === "skill") {
    if (preflight.name) {
      params.skillNames.add(preflight.name.normalize("NFC").toLowerCase());
    }
    if (preflight.installId) {
      params.skillTargets.add(preflight.installId.toLowerCase());
    }
  } else if (preflight.installId && pluginCollision === undefined) {
    params.pluginTargets.set(preflight.installId, dependency.path);
  }
  const diagnostic: TemplateDiagnostic | undefined = blocked
    ? {
        level: "error",
        phase: "plan",
        path: params.declarationPath,
        code: collision
          ? "bundled_skill_collision"
          : pluginCollision !== undefined
            ? "bundled_plugin_collision"
            : (preflight.code ??
              (incompletePlugin
                ? "plugin_capability_provenance_incomplete"
                : "bundled_dependency_invalid")),
        message: collision
          ? "Bundled skill identity or destination conflicts with another declaration."
          : pluginCollision !== undefined
            ? `Bundled plugins ${pluginCollision} and ${dependency.path} both have plugin id ${JSON.stringify(preflight.installId)}; keep one of them.`
            : (preflight.message ?? "Bundled dependency identity is incomplete."),
        ...(!collision &&
        pluginCollision === undefined &&
        preflight.code === "plugin_disabled" &&
        preflight.allowlistPluginId
          ? { allowlistPluginId: preflight.allowlistPluginId }
          : {}),
      }
    : undefined;
  const action: TemplateAddPlanAction = {
    kind: "package",
    id: `${dependency.kind}:bundled:${dependency.path}`,
    action: preflight.action === "reuse" ? "reuse" : "install",
    target: `bundled:${dependency.path}`,
    digest: preflight.snapshot?.digest,
    blocked,
    details: {
      ...dependency,
      name: preflight.name,
      installId: preflight.installId,
      snapshot: preflight.snapshot,
      ownerAction: preflight.action ?? "install",
      requirementState: blocked
        ? "conflicting"
        : preflight.action === "reuse"
          ? "satisfied"
          : "missing-installable",
      ...(preflight.warning ? { riskWarning: preflight.warning } : {}),
      ...(preflight.installPolicyWarningDigest
        ? { installPolicyWarningDigest: preflight.installPolicyWarningDigest }
        : {}),
      ...(preflight.declaredCapabilities
        ? { declaredCapabilities: preflight.declaredCapabilities }
        : {}),
      ...(preflight.capabilityGrants ? { capabilityGrants: preflight.capabilityGrants } : {}),
      ...(preflight.capabilityGrantsByPluginId
        ? { capabilityGrantsByPluginId: preflight.capabilityGrantsByPluginId }
        : {}),
      ...(preflight.installId && preflight.detectedFormat && preflight.adapterIdentity
        ? {
            extension: {
              id: preflight.installId,
              format: preflight.detectedFormat,
              detectedFormat: preflight.detectedFormat,
              mapped: preflight.mapped ?? [],
              unavailable: preflight.unavailable ?? [],
              adapterIdentity: preflight.adapterIdentity,
            },
          }
        : {}),
      ...(preflight.requirements ? { prerequisites: preflight.requirements } : {}),
    },
  };
  return {
    action,
    diagnostic,
    requirements: preflight.ok ? (preflight.requirements ?? []) : [],
    capabilityChange: templateAddCapabilityChange({
      kind: "package",
      id: action.id,
      path: `${dependency.kind === "skill" ? "skills" : "plugins"}.${dependency.path}`,
      action: action.action === "reuse" ? "reuse" : "install",
      reason: "The Template includes bundled dependency content.",
      effect: {
        ...dependency,
        name: preflight.name ?? dependency.path,
        digest: preflight.snapshot?.digest ?? "unresolved",
      },
    }),
  };
}

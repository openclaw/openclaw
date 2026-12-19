import path from "node:path";
import { normalizeAgentId } from "@openclaw/normalization-core/agent-id";
import { z } from "zod";
import { isAvatarWorkspacePath } from "../shared/avatar-policy.js";
import { sha256Hex } from "./crypto-digest.js";
import { isPathInside, normalizeWindowsPathPreservingCase } from "./path-guards.js";

export const UPDATE_CANDIDATE_PLUGIN_PLAN_FILENAME = "plugin-copy-plan.json";

export const UpdateStateDatabaseOwnerSchema = z.discriminatedUnion("role", [
  z.object({ role: z.literal("global") }),
  z.object({ role: z.literal("agent"), agentId: z.string().min(1) }),
]);
export type UpdateStateDatabaseOwner = z.infer<typeof UpdateStateDatabaseOwnerSchema>;

export function recoveryOwner(owner: UpdateStateDatabaseOwner): UpdateStateDatabaseOwner[] {
  if (owner.role !== "agent") {
    return [owner];
  }
  const agentId = normalizeAgentId(owner.agentId);
  return agentId === owner.agentId.toLowerCase() ? [{ role: "agent", agentId }] : [];
}
export const StateDatabaseDiscoverySchema = z.object({
  spellings: z.tuple([z.string()], z.string()),
  owners: z.array(UpdateStateDatabaseOwnerSchema).optional(),
  ownerIsInferred: z.literal(true).optional(),
  registeredPaths: z.array(z.string()).optional(),
});
export type StateDatabaseDiscovery = z.infer<typeof StateDatabaseDiscoverySchema>;

export function resolveUpdateCandidateStateIdentity(sourceRoot: string, source: string): string {
  return process.platform === "win32" &&
    path.normalize(source) === source &&
    isPathInside(sourceRoot, source)
    ? normalizeWindowsPathPreservingCase(source)
    : source;
}

export function queueStateDatabaseSpelling(
  files: Map<string, StateDatabaseDiscovery>,
  stateRoot: string,
  file: string,
  owner?: UpdateStateDatabaseOwner,
  registeredPath?: string,
  ownerIsInferred = false,
): void {
  const identity = resolveUpdateCandidateStateIdentity(stateRoot, file);
  const discovery = files.get(identity);
  if (discovery) {
    if (!discovery.spellings.includes(file)) {
      discovery.spellings.push(file);
    }
    if (registeredPath !== undefined) {
      (discovery.registeredPaths ??= []).push(registeredPath);
    }
    // Keep an unconfigured directory name only until a registration or config claims this path.
    if (owner && discovery.ownerIsInferred && !ownerIsInferred) {
      delete discovery.owners;
      delete discovery.ownerIsInferred;
    }
    if (
      owner &&
      (!ownerIsInferred || !discovery.owners?.length || discovery.ownerIsInferred) &&
      !discovery.owners?.some(
        (current) =>
          current.role === owner.role &&
          (current.role !== "agent" ||
            (owner.role === "agent" && current.agentId === owner.agentId)),
      )
    ) {
      (discovery.owners ??= []).push(owner);
      if (ownerIsInferred) {
        discovery.ownerIsInferred = true;
      }
    }
    return;
  }
  files.set(identity, {
    spellings: [file],
    ...(owner ? { owners: [owner] } : {}),
    ...(owner && ownerIsInferred ? { ownerIsInferred: true } : {}),
    ...(registeredPath === undefined ? {} : { registeredPaths: [registeredPath] }),
  });
}

export function resolveUpdateCandidateStatePath(
  sourceRoot: string,
  targetRoot: string,
  source: string,
): string {
  if (path.normalize(source) === source && isPathInside(sourceRoot, source)) {
    const projectionRoot =
      process.platform === "win32" ? normalizeWindowsPathPreservingCase(sourceRoot) : sourceRoot;
    return path.join(
      targetRoot,
      path.relative(projectionRoot, resolveUpdateCandidateStateIdentity(sourceRoot, source)),
    );
  }
  return path.join(targetRoot, "candidate-external", sha256Hex(source));
}

export function resolveUpdateCandidatePluginPath(
  sourceRoot: string,
  targetRoot: string,
  source: string,
): string {
  const managed = ["npm", "extensions"].some((directory) =>
    isPathInside(path.join(sourceRoot, directory), source),
  );
  if (managed) {
    return resolveUpdateCandidateStatePath(sourceRoot, targetRoot, source);
  }
  const root = path.parse(source).root;
  return path.join(targetRoot, "candidate-plugins", sha256Hex(root), path.relative(root, source));
}

export function resolveUpdateCandidatePluginSourcePath(
  rehearsalRoot: string,
  copiedPath: string,
): string | undefined {
  const root = path.parse(copiedPath).root;
  const namespace = path.join(rehearsalRoot, "candidate-plugins", sha256Hex(root));
  if (
    !root ||
    path.normalize(copiedPath) !== copiedPath ||
    !isPathInside(namespace, copiedPath) ||
    namespace === copiedPath
  ) {
    return undefined;
  }
  const source = path.join(root, path.relative(namespace, copiedPath));
  return resolveUpdateCandidatePluginPath(rehearsalRoot, rehearsalRoot, source) === copiedPath
    ? source
    : undefined;
}

export function resolveUpdateCandidateAvatar(sourceWorkspaceDir: string, avatar: string): string {
  const value = avatar.trim();
  if (!isAvatarWorkspacePath(value)) {
    return avatar;
  }
  const workspaceRoot = path.resolve(sourceWorkspaceDir);
  const resolved = path.resolve(workspaceRoot, value);
  if (!isPathInside(workspaceRoot, resolved)) {
    return resolved;
  }
  const plain = (input: string) =>
    process.platform === "win32" ? normalizeWindowsPathPreservingCase(input) : input;
  return `.${path.sep}${path.relative(plain(workspaceRoot), plain(resolved))}`;
}

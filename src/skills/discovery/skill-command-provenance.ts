import path from "node:path";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import type { SkillFileHost } from "../skill-file-host.js";
import type { ExplicitSkillSelection, SkillCommandSpec } from "../types.js";

const fileHosts = new WeakMap<SkillCommandSpec, { host: SkillFileHost; binding?: string }>();
const selectionFileHosts = new WeakMap<ExplicitSkillSelection, SkillFileHost>();

export function recordSkillCommandFileHost(
  command: SkillCommandSpec,
  host: SkillFileHost,
  workspaceDir: string,
): void {
  fileHosts.set(
    command,
    host === "workspace" ? { host, binding: path.resolve(workspaceDir) } : { host },
  );
}

const namedBundleCommands = new WeakSet<SkillCommandSpec>();
const recoveredSkillCommands = new WeakSet<object>();

export function recordRecoveredSkillCommand<T extends object>(command: T): T {
  recoveredSkillCommands.add(command);
  return command;
}

export function isRecoveredSkillCommand(command: object): boolean {
  return recoveredSkillCommands.has(command);
}

export function recordNamedBundleCommand(command: SkillCommandSpec): SkillCommandSpec {
  namedBundleCommands.add(command);
  return command;
}

export function isNamedBundleCommand(command: SkillCommandSpec): boolean {
  return namedBundleCommands.has(command);
}

export function skillCommandCatalogKey(command: SkillCommandSpec): string {
  if (!command.sourceFilePath) {
    return normalizeOptionalLowercaseString(command.skillName) ?? command.name;
  }
  return isNamedBundleCommand(command)
    ? `${command.sourceFilePath}\0${command.skillName}`
    : command.sourceFilePath;
}

export function resolveSkillCommandFileHost(command: SkillCommandSpec): SkillFileHost | undefined {
  return fileHosts.get(command)?.host;
}

export function skillCommandTargetKey(command: SkillCommandSpec): string {
  const location = fileHosts.get(command);
  const host = command.sourceFilePath ? "bundle" : (location?.host ?? "gateway");
  const file = command.sourceFilePath ?? command.skillFile ?? "";
  const name = normalizeOptionalLowercaseString(command.skillName) ?? command.name;
  return `${host}\0${location?.binding ?? ""}\0${file}\0${name}`;
}

export function recordExplicitSkillSelectionFileHost<T extends ExplicitSkillSelection>(
  selection: T,
  host: SkillFileHost,
): T {
  selectionFileHosts.set(selection, host);
  return selection;
}

export function resolveExplicitSkillSelectionFileHost(
  selection: ExplicitSkillSelection,
): SkillFileHost | undefined {
  return selectionFileHosts.get(selection);
}

export function copyExplicitSkillSelectionFileHost<T extends ExplicitSkillSelection>(
  source: ExplicitSkillSelection,
  target: T,
): T {
  const host = resolveExplicitSkillSelectionFileHost(source);
  return host ? recordExplicitSkillSelectionFileHost(target, host) : target;
}

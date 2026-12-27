import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { ConfigSnapshot } from "../../api/types.ts";
import { resolveEditableSnapshotConfig } from "../config/config-state-model.ts";
import { storedSecretSource, type StoredSecretSource } from "../config/stored-secret-source.ts";

export function storedSkillApiKeySource(
  snapshot: ConfigSnapshot | null | undefined,
  skillKey: string,
): StoredSecretSource | null | undefined {
  const config = resolveEditableSnapshotConfig(snapshot);
  if (!config || snapshot?.valid === false) {
    return undefined;
  }
  const skills = config.skills;
  const entry = isRecord(skills) && isRecord(skills.entries) ? skills.entries[skillKey] : undefined;
  if (!isRecord(entry) || entry.apiKey === undefined) {
    return null;
  }
  return storedSecretSource(snapshot, ["skills", "entries", skillKey, "apiKey"]);
}

export function skillApiKeyReplaceable(
  snapshot: ConfigSnapshot | null | undefined,
  skillKey: string,
): boolean | undefined {
  const source = storedSkillApiKeySource(snapshot, skillKey);
  return source === undefined ? undefined : source === null || source.kind === "literal";
}

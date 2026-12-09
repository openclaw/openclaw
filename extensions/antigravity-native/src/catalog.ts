import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";

const MAX_CATALOG_BYTES = 1024 * 1024;
const MAX_MODELS = 512;
const MODEL_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/u;

export type AgyCatalog = readonly Readonly<{ id: string; label: string }>[];
export type ResolveAllowedAgyModel =
  OpenClawPluginApi["runtime"]["modelConfig"]["resolveAllowedModelRef"];

export function prepareAgyModelPolicy(params: {
  cfg: Parameters<ResolveAllowedAgyModel>[0]["cfg"];
  agentId: string;
  models: AgyCatalog;
  resolveAllowedModelRef: ResolveAllowedAgyModel;
}) {
  const provider = "antigravity-native";
  const catalog = params.models.map(({ id, label }) => ({ id, name: label, provider }));
  return (id: string) => {
    const result = params.resolveAllowedModelRef({
      cfg: params.cfg,
      agentId: params.agentId,
      catalog,
      defaultProvider: provider,
      raw: `${provider}/${id}`,
    });
    return "ref" in result && result.ref.provider === provider && result.ref.model === id;
  };
}

type AgyEffortProfile = {
  defaultLevel: string;
  variants: ReadonlyMap<string, string>;
};

/** Stock agy lists concrete effort variants as stable slugs and labels.
 * Keep the exact public model IDs and only offer siblings this enrollment listed.
 * https://antigravity.google/docs/cli/headless#select-a-model-effort-or-agent
 */
export function describeAgyModelEfforts(models: AgyCatalog): Map<string, AgyEffortProfile> {
  const families = new Map<string, Map<string, string>>();
  const variants = [];
  for (const { id, label } of models) {
    const slug = /^(.+)-(low|medium|high|xhigh|max)$/u.exec(id);
    const display = /^(.+) \((low|medium|high|xhigh|max)\)$/iu.exec(label);
    const level = slug?.[2];
    if (!slug || !display || !level || level !== display[2]?.toLowerCase()) {
      continue;
    }
    const key = JSON.stringify([slug[1], display[1]]);
    let family = families.get(key);
    if (!family) {
      family = new Map();
      families.set(key, family);
    }
    family.set(level, id);
    variants.push({ id, defaultLevel: level, family });
  }
  return new Map(
    variants
      .filter(({ family }) => family.size > 1)
      .map(({ id, defaultLevel, family }) => [id, { defaultLevel, variants: family }]),
  );
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? Reflect.get(value, key)
    : undefined;
}

/** Decode only agy's supported machine-readable catalog; an unparseable result is not empty. */
export function decodeAgyCatalog(stdout: string): AgyCatalog {
  if (Buffer.byteLength(stdout) > MAX_CATALOG_BYTES) {
    throw new Error("Antigravity model catalog exceeds the native size limit.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error("Antigravity did not return a machine-readable model catalog.");
  }
  const command = field(parsed, "command");
  const rows = field(field(command, "data"), "models");
  if (field(command, "name") !== "models" || !Array.isArray(rows) || rows.length > MAX_MODELS) {
    throw new Error("Antigravity returned an invalid model catalog envelope.");
  }
  const ids = new Set<string>();
  const entries: { id: string; label: string }[] = [];
  for (const row of rows) {
    const id = field(row, "id");
    const label = field(row, "label");
    if (
      typeof id !== "string" ||
      !MODEL_ID.test(id) ||
      ids.has(id) ||
      typeof label !== "string" ||
      !label.trim() ||
      label.length > 256 ||
      /\p{Cc}/u.test(label)
    ) {
      throw new Error("Antigravity model catalog has an invalid or ambiguous model row.");
    }
    ids.add(id);
    entries.push({ id, label });
  }
  return entries;
}

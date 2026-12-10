import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { t } from "./i18n/index.js";
import { listWords, SCRIBES, type ScribeDefinition } from "./scribes-catalog.js";

const DRAFTED_SCHEDULE = "0 7 * * *";
const DRAFTED_PREFIX = "knowledge:";
export const isDrafted = (scribe: ScribeDefinition) => scribe.id.startsWith(DRAFTED_PREFIX);

export const DRAFTED_TOOLS = [
  "skills_read",
  ...[
    "annotate",
    "attach",
    "attachment",
    "connections",
    "correct",
    "create_claim",
    "create_relationship",
    "edit_body",
    "evidence_read",
    "extract_section",
    "grep",
    "history",
    "lookup",
    "merge",
    "mutation",
    "ontology",
    "publish_batch",
    "record",
    "records",
    "remember",
    "resume",
    "save_page",
    "scribe_checkpoint",
    "source_check",
    "status",
    "supersede",
    "timeline",
    "verify",
    "withdraw",
  ].map((tool) => `knowledge_${tool}`),
];

const ID = /^[a-z0-9][a-z0-9._-]*$/;
const ESCAPES: Record<string, string> = { "-": "--", ".": "-d", _: "-u" };
const draftId = (kind: "p" | "s", id: string) => {
  const name = `${kind}-${id.replace(/[-._]/g, (c) => ESCAPES[c]!)}`;
  return ID.test(id) && name.length <= 48 ? `${DRAFTED_PREFIX}${name}` : undefined;
};
const label = (value: unknown) =>
  typeof value === "string" && value.trim() && value.length <= 80 && !value.includes("\n")
    ? value.trim()
    : undefined;

type Skill = { name: string; file: string };
type Source = { id: string; name: string; skills: Skill[] };

function draftScribe({ id, name, skills }: Source): ScribeDefinition {
  return {
    id,
    title: `Learn from ${name}`,
    skill: "knowledge-source-ingest",
    icon: "box",
    tone: "teal",
    modes: ["ongoing"],
    drafted: { source: name, skills },
    supplied: {
      plugin: "Knowledge",
      blurb: t("knowledge.scribes.suggested.blurb", { source: name }),
      work: "",
      counts: "items read, already in Knowledge, saved, pages and claims written",
      schedule: DRAFTED_SCHEDULE,
      settings: [],
    },
  };
}

export function assessedScribe(
  scribe: ScribeDefinition & { drafted: NonNullable<ScribeDefinition["drafted"]> },
  reason: string,
  recipe: string,
): ScribeDefinition {
  const { source, skills } = scribe.drafted;
  const names = listWords(skills.map((skill) => skill.name));
  return {
    ...scribe,
    supplied: {
      ...scribe.supplied!,
      blurb: reason,
      work: `Read what is new in ${source}. Open the ${names} skill${skills.length > 1 ? "s" : ""} with skills_read, and read files inside a skill's folder with skills_read and their path in that folder as relativePath. This run has only skills_read and Knowledge's tools, so it can't open other files or change ${source}.\n\n${recipe}\n\nFollow the knowledge-source-ingest skill so each run starts where the last one stopped, and save the decisions, commitments, project news and facts worth remembering through knowledge-ingest. If ${source} holds nothing new worth remembering, say so in the status line.`,
    },
  };
}

export async function suggestScribes(
  host: Pick<ControlUiHost, "request">,
  agentId: string,
  supplied: readonly ScribeDefinition[],
): Promise<ScribeDefinition[]> {
  const covered = new Set([
    "knowledge",
    ...SCRIBES.flatMap((scribe) => scribe.plugin?.id ?? []),
    ...supplied.map((scribe) => scribe.id.split(":")[0]),
  ]);
  const [plugins, status] = await Promise.all([
    host.request<{ plugins?: unknown[] }>("plugins.list", {}).catch(() => undefined),
    host.request<{ skills?: unknown[] }>("skills.status", { agentId }).catch(() => undefined),
  ]);
  const usable = (status?.skills ?? []).filter(
    (skill): skill is Record<string, unknown> & { name: string } =>
      isRecord(skill) &&
      typeof skill.name === "string" &&
      ID.test(skill.name) &&
      skill.eligible === true &&
      skill.disabled !== true &&
      skill.blockedByAllowlist !== true &&
      skill.blockedByAgentFilter !== true &&
      skill.modelVisible !== false,
  );
  const visible = new Map(
    usable.flatMap((skill) =>
      typeof skill.filePath === "string" ? [[skill.name, skill.filePath] as const] : [],
    ),
  );
  const fromPlugins = await Promise.all(
    (plugins?.plugins ?? []).flatMap((plugin) => {
      const name = isRecord(plugin) ? label(plugin.name) : undefined;
      const id =
        isRecord(plugin) &&
        typeof plugin.id === "string" &&
        plugin.enabled === true &&
        plugin.origin !== "bundled" &&
        !covered.has(plugin.id)
          ? draftId("p", plugin.id)
          : undefined;
      return isRecord(plugin) && name && id
        ? [
            host
              .request<{ components?: { skills?: unknown } }>("plugins.inspect", {
                pluginId: plugin.id,
              })
              .then(({ components }) => ({
                id,
                name,
                skills: Array.isArray(components?.skills)
                  ? components.skills.flatMap((skill) =>
                      typeof skill === "string" && visible.has(skill)
                        ? [{ name: skill, file: visible.get(skill)! }]
                        : [],
                    )
                  : [],
              }))
              .catch(() => undefined),
          ]
        : [];
    }),
  );
  const fromClawHub = usable.flatMap((skill) => {
    const id =
      isRecord(skill.clawhub) && skill.clawhub.valid === true
        ? draftId("s", skill.name)
        : undefined;
    const file = visible.get(skill.name);
    return id && file ? [{ id, name: skill.name, skills: [{ name: skill.name, file }] }] : [];
  });
  return [...fromPlugins, ...fromClawHub].flatMap((source) =>
    source?.skills.length ? [draftScribe(source)] : [],
  );
}

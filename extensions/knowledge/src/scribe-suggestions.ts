import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { t } from "./i18n/index.js";
import { listWords, SCRIBES, type ScribeDefinition } from "./scribes-catalog.js";

/** Schedule of a scribe Knowledge drafts for an installed plugin or skill: daily at 7:00 AM. */
const DRAFTED_SCHEDULE = "0 7 * * *";

const NAME = /^[A-Za-z0-9][\w.-]{0,63}$/;
const names = (value: unknown) =>
  Array.isArray(value) ? value.filter((entry): entry is string => NAME.test(entry)) : [];
const label = (value: unknown) =>
  typeof value === "string" && value.trim() && value.length <= 80 && !value.includes("\n")
    ? value.trim()
    : undefined;
const slug = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 40);

type Source = { key: string; name: string; skills: string[]; servers: string[] };

/** Knowledge's own reading recipe for one installed source, run like a supplied scribe. */
export function draftScribe({ key, name, skills, servers }: Source): ScribeDefinition {
  const through = [
    skills.length ? `the ${listWords(skills)} skill${skills.length > 1 ? "s" : ""}` : "",
    servers.length
      ? `the tools of the ${listWords(servers)} MCP server${servers.length > 1 ? "s" : ""}`
      : "",
  ].filter(Boolean);
  return {
    id: `knowledge:${key}`,
    title: `Learn from ${name}`,
    skill: "knowledge-source-ingest",
    icon: "box",
    tone: "teal",
    modes: ["ongoing"],
    supplied: {
      plugin: "Knowledge",
      blurb: t("knowledge.scribes.suggested.blurb", { source: name }),
      work: `Read what is new in ${name} through ${listWords(through)}. Only read: never create, change, send or delete anything there. Follow the knowledge-source-ingest skill so each run starts where the last one stopped, and save the decisions, commitments, project news and facts worth remembering through knowledge-ingest. If ${name} holds nothing worth remembering, say so in the status line.`,
      counts: "items read, already in Knowledge, saved, pages and claims written",
      schedule: DRAFTED_SCHEDULE,
      settings: [],
    },
  };
}

/**
 * Scribes Knowledge drafts for what the user installed: each enabled plugin that isn't bundled
 * and brings skills or MCP servers, and each skill installed from ClawHub. A plugin that offers
 * its own scribe, or that a built-in scribe reads, gets no draft.
 */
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
  const [plugins, skills] = await Promise.all([
    host.request<{ plugins?: unknown[] }>("plugins.list", {}).catch(() => undefined),
    host.request<{ skills?: unknown[] }>("skills.status", { agentId }).catch(() => undefined),
  ]);
  const fromPlugins = await Promise.all(
    (plugins?.plugins ?? []).flatMap((plugin) => {
      const name = isRecord(plugin) ? label(plugin.name) : undefined;
      return isRecord(plugin) &&
        name &&
        typeof plugin.id === "string" &&
        plugin.enabled === true &&
        plugin.origin !== "bundled" &&
        !covered.has(plugin.id)
        ? [
            host
              .request<{ components?: { skills?: unknown; mcpServers?: unknown } }>(
                "plugins.inspect",
                { pluginId: plugin.id },
              )
              .then(({ components }) => ({
                key: `plugin-${slug(plugin.id as string)}`,
                name,
                skills: names(components?.skills),
                servers: names(components?.mcpServers),
              }))
              .catch(() => undefined),
          ]
        : [];
    }),
  );
  const fromSkills = (skills?.skills ?? []).flatMap((skill) =>
    isRecord(skill) &&
    skill.source === "openclaw-managed" &&
    skill.eligible === true &&
    skill.disabled !== true &&
    typeof skill.name === "string" &&
    NAME.test(skill.name)
      ? [{ key: `skill-${slug(skill.name)}`, name: skill.name, skills: [skill.name], servers: [] }]
      : [],
  );
  return [...fromPlugins, ...fromSkills].flatMap((source) =>
    source && (source.skills.length || source.servers.length) ? [draftScribe(source)] : [],
  );
}

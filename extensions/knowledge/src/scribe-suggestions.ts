import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { isRecord, truncateUtf16Safe } from "openclaw/plugin-sdk/string-coerce-runtime";
import { t } from "./i18n/index.js";
import { SCRIBE_ASSESSMENT_LIMITS as limits } from "./limits.js";
import {
  DRAFTED_TOOLS,
  DRAFT_WORKFLOW_TOOLS,
  listWords,
  SCRIBE_NAME,
  scribeDeclarationKey,
  SCRIBES,
  type ScribeDefinition,
} from "./scribes-catalog.js";
import type { ScribeJob } from "./scribes-state.js";

const DRAFTED_SCHEDULE = "0 7 * * *";
const DRAFTED_PREFIX = "knowledge:";

const ESCAPES: Record<string, string> = { "-": "--", ".": "-d", _: "-u" };
function sourceHash(identity: string) {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(identity)) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  }
  return hash.toString(16);
}
export const draftId = (kind: "p" | "s" | "retired", id: string) => {
  const escaped = id.replace(
    /[^a-z0-9]/gu,
    (c) => ESCAPES[c] ?? `-x${c.codePointAt(0)!.toString(16)}-`,
  );
  const name = `${kind}-${escaped}`;
  return DRAFTED_PREFIX + (SCRIBE_NAME.test(name) ? name : `${kind}--h${sourceHash(id)}`);
};
const linkedPrefix = (name: string) => `${DRAFTED_PREFIX}s--c${sourceHash(name)}-`;
const linkHash = (link: { registry: string; slug: string }) =>
  sourceHash(JSON.stringify([link.registry, link.slug]));

export function linkedDraftId(scribe: ScribeDefinition) {
  const draft = scribe.drafted;
  return draft?.clawhub ? linkedPrefix(draft.source) + linkHash(draft.clawhub) : undefined;
}

const label = (value: unknown) =>
  typeof value === "string" &&
  value.trim() &&
  value.length <= limits.sourceChars &&
  !value.includes("\n")
    ? value.trim()
    : undefined;

type Skill = { name: string; file: string };
type Tool = { id: string; description: string };
type Source = {
  id: string;
  name: string;
  skills: Skill[];
  tools: Tool[];
  agentId: string;
  pluginId?: string;
  clawhub?: { slug: string; registry: string };
};

function draftScribe({ id, name, tools, ...reader }: Source): ScribeDefinition {
  const selectedTools = tools.slice(0, limits.tools);
  return {
    id,
    title: `Learn from ${name}`,
    skill: "knowledge-source-ingest",
    icon: "box",
    tone: "teal",
    modes: ["ongoing"],
    drafted: { ...reader, source: name, tools: selectedTools },
    supplied: {
      plugin: "Knowledge",
      blurb: t("knowledge.scribes.suggested.blurb", { source: name }),
      work: "",
      counts: "items read, already in Knowledge, and claims saved",
      schedule: DRAFTED_SCHEDULE,
      settings: [],
      tools: [
        ...(reader.skills.length ? ["skills_read"] : []),
        ...DRAFTED_TOOLS,
        ...selectedTools.map((tool) => tool.id),
      ],
    },
  };
}

export const offersReading = ({ drafted }: ScribeDefinition) =>
  !drafted || drafted.skills.length > 0 || drafted.tools.length > 0;

export function assessedScribe(
  scribe: ScribeDefinition & { drafted: NonNullable<ScribeDefinition["drafted"]> },
  reason: string,
  recipe: string,
): ScribeDefinition {
  const { source, skills, tools, clawhub } = scribe.drafted;
  const progress = clawhub
    ? `${scribeDeclarationKey(draftId("s", source))}:${linkHash(clawhub)}`
    : scribeDeclarationKey(scribe.id);
  const reads = [
    ...(skills.length
      ? [
          `open the ${listWords(skills.map((skill) => skill.name))} skill${skills.length > 1 ? "s" : ""} with skills_read and read files inside a skill's folder with skills_read and their path in that folder as relativePath`,
        ]
      : []),
    ...(tools.length
      ? [`call ${listWords(tools.map((tool) => tool.id))}, which the server marks as read-only`]
      : []),
  ];
  return {
    ...scribe,
    supplied: {
      ...scribe.supplied!,
      blurb: reason,
      work: `Read what is new in ${source}: ${reads.join(", and ")}. Use only those readers and Knowledge's tools. Do not modify ${source}.\n\n${recipe}\n\nUse only the per-item progress rule from the Scribe runs section of knowledge-source-ingest. Skip the manifest scripts. Before reading, call ${DRAFT_WORKFLOW_TOOLS.checkpoint} with operation "read", scribe "drafted" and prefix "${progress}/". Follow next as after. Use that prefix plus a stable item ID as the key. Skip only items whose saved version still matches. For new or changed items, check ${DRAFT_WORKFLOW_TOOLS.grep} and ${DRAFT_WORKFLOW_TOOLS.ontology}. For each new fact, pass the completed read’s readRef to ${DRAFT_WORKFLOW_TOOLS.attach}, use its returned evidence in ${DRAFT_WORKFLOW_TOOLS.createClaim}, then check the saved record with ${DRAFT_WORKFLOW_TOOLS.verify}. Only after verifying an item, call ${DRAFT_WORKFLOW_TOOLS.checkpoint} with operation "record", the same scribe and an entry containing its key and version in state. Leave incomplete items pending, including failed attachments, and never infer deletion from a partial read. If ${source} holds nothing new worth remembering, say so in the status line.`,
    },
  };
}

export async function readConnectionTools(
  host: Pick<ControlUiHost, "request">,
  agentId: string,
  sessionKey?: string,
): Promise<(Tool & { pluginId: string; server?: string })[]> {
  const effective = await host.request<{ groups?: { tools?: unknown[] }[]; notices?: unknown[] }>(
    "tools.effective",
    { agentId, sessionKey: sessionKey ?? `agent:${agentId}:main` },
  );
  const tools =
    effective?.groups
      ?.flatMap((group) => group.tools ?? [])
      .filter((tool) => isRecord(tool) && tool.source === "mcp") ?? [];
  if (sessionKey && !tools.length) {
    const cold = effective?.notices?.find((n) => isRecord(n) && n.id === "mcp-not-yet-connected");
    if (isRecord(cold) && Array.isArray(cold.servers)) {
      const configured = new Set(cold.servers);
      return (await readConnectionTools(host, agentId)).filter(
        (tool) => tool.server && configured.has(tool.server),
      );
    }
  }
  return tools.flatMap((tool) => {
    if (
      !isRecord(tool) ||
      tool.mcpReadOnly !== true ||
      tool.deniedBySession === true ||
      typeof tool.pluginId !== "string" ||
      typeof tool.id !== "string" ||
      !tool.id ||
      tool.id.length > limits.toolIdChars
    ) {
      return [];
    }
    return [
      {
        id: tool.id,
        pluginId: tool.pluginId,
        server: typeof tool.mcpServer === "string" ? tool.mcpServer : undefined,
        description:
          typeof tool.description === "string"
            ? truncateUtf16Safe(tool.description, limits.descriptionChars)
            : "",
      },
    ];
  });
}

export async function suggestScribes(
  host: Pick<ControlUiHost, "request">,
  agentId: string,
  supplied: readonly ScribeDefinition[] | undefined,
) {
  const covered = new Set([
    "knowledge",
    ...SCRIBES.flatMap((scribe) => scribe.plugin?.id ?? []),
    ...(supplied ?? []).map((scribe) => scribe.id.split(":")[0]),
  ]);
  const [plugins, status] = await Promise.all([
    host.request<{ plugins?: unknown[] }>("plugins.list", {}).catch(() => undefined),
    host
      .request<{ skills?: unknown[]; clawhubInventoryComplete?: boolean }>("skills.status", {
        agentId,
      })
      .catch(() => undefined),
  ]);
  const skills = Array.isArray(status?.skills) ? status.skills : undefined;
  const installed = supplied && Array.isArray(plugins?.plugins) ? plugins.plugins : undefined;
  const usable = (skills ?? []).filter(
    (skill): skill is Record<string, unknown> & { name: string } =>
      isRecord(skill) &&
      typeof skill.name === "string" &&
      skill.name.trim().length > 0 &&
      skill.name.length <= limits.skillNameChars &&
      skill.eligible === true &&
      skill.disabled !== true &&
      skill.blockedByAllowlist !== true &&
      skill.blockedByAgentFilter !== true &&
      skill.modelVisible !== false,
  );
  const sources = new Map<string, Source>();
  for (const plugin of installed ?? []) {
    if (
      !isRecord(plugin) ||
      typeof plugin.id !== "string" ||
      plugin.origin === "bundled" ||
      plugin.installed === false ||
      plugin.enabled !== true ||
      covered.has(plugin.id) ||
      plugin.id === "bundle-mcp"
    ) {
      continue;
    }
    const id = draftId("p", plugin.id);
    const name = label(plugin.name);
    if (name) {
      sources.set(plugin.id, { id, name, agentId, pluginId: plugin.id, skills: [], tools: [] });
    }
  }
  let needsConversation = false;
  if (sources.size) {
    const readers = await readConnectionTools(host, agentId).catch(() => undefined);
    if (!readers) {
      const main = await host
        .request<{ session: unknown }>("sessions.describe", { key: `agent:${agentId}:main` })
        .catch(() => undefined);
      needsConversation = main?.session === null;
    }
    for (const { id, pluginId, description } of readers ?? []) {
      sources.get(pluginId)?.tools.push({ id, description });
    }
  }
  const fromClawHub: Source[] = [];
  for (const skill of usable) {
    if (
      typeof skill.filePath !== "string" ||
      skill.fileHost === "workspace" ||
      skill.filePath.startsWith("node://")
    ) {
      continue;
    }
    const reader = { name: skill.name, file: skill.filePath };
    if (typeof skill.pluginId === "string") {
      sources.get(skill.pluginId)?.skills.push(reader);
      continue;
    }
    const id = draftId("s", skill.name);
    const link = skill.clawhub;
    if (
      isRecord(link) &&
      link.valid === true &&
      typeof link.slug === "string" &&
      typeof link.registry === "string"
    ) {
      fromClawHub.push({
        id,
        agentId,
        name: skill.name,
        skills: [reader],
        tools: [],
        clawhub: { slug: link.slug, registry: link.registry },
      });
    }
  }
  return {
    needsConversation,
    drafts: [...sources.values(), ...fromClawHub].map(draftScribe),
    isRetiredDraft: (id: string, job: ScribeJob): boolean => {
      if (id.startsWith(`${DRAFTED_PREFIX}p-`)) {
        return (
          installed !== undefined &&
          !installed.some(
            (plugin) =>
              isRecord(plugin) &&
              plugin.installed !== false &&
              typeof plugin.id === "string" &&
              draftId("p", plugin.id) === id &&
              !covered.has(plugin.id),
          )
        );
      }
      if (!id.startsWith(`${DRAFTED_PREFIX}s-`) || !skills) {
        return false;
      }
      const linked = id.startsWith(`${DRAFTED_PREFIX}s--c`);
      const current = skills.find(
        (skill) =>
          isRecord(skill) &&
          typeof skill.name === "string" &&
          (linked ? id.startsWith(linkedPrefix(skill.name)) : draftId("s", skill.name) === id),
      );
      if (!isRecord(current)) {
        return status?.clawhubInventoryComplete === true;
      }
      const link = current.clawhub;
      if (!isRecord(link)) {
        return true;
      }
      if (link.valid !== true) {
        return false;
      }
      const readers = job.payload?.scribeReaders;
      const saved = isRecord(readers) && readers.clawhub;
      return isRecord(saved) && (link.slug !== saved.slug || link.registry !== saved.registry);
    },
  };
}

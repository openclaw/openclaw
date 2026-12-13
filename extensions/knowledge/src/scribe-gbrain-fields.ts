import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { t } from "./i18n/index.js";
import { choice, el } from "./page-dom.js";
import { defaultOptions, type GBrainSince, type ScribeMode } from "./scribes-catalog.js";

const BRAIN_TOOLS = ["list_pages", "get_page"];
const PENDING_NOTICES = new Set([
  "mcp-not-yet-connected",
  "mcp-not-yet-listed",
  "mcp-stale-catalog",
]);
const SINCE_CHOICES: readonly GBrainSince[] = ["30d", "all", "today"];

type EffectiveTools = {
  groups?: { tools?: { source?: string; mcpServer?: string; mcpToolName?: string }[] }[];
  notices?: { id: string; servers?: string[] }[];
};
type BrainSources = { confirmed: string[]; pending: string[] };

/** Inspect existing inventories without connecting MCP servers. The run checks its own tools. */
export async function findGBrainSources(
  host: Pick<ControlUiHost, "request">,
  agentId: string,
  scribeKey?: string,
): Promise<BrainSources> {
  const recent = await host
    .request<{ sessions: { key: string }[] }>("sessions.list", { agentId, limit: 3 })
    .catch(() => undefined);
  const keys = [
    ...new Set([
      scribeKey,
      `agent:${agentId}:main`,
      ...(recent?.sessions ?? []).map(({ key }) => key),
    ]),
  ]
    .filter((key): key is string => key !== undefined)
    .slice(0, 4);
  const inventories = await Promise.allSettled(
    keys.map((sessionKey) =>
      host.request<EffectiveTools>("tools.effective", { agentId, sessionKey }),
    ),
  );
  const confirmed = new Set<string>();
  const pending = new Set<string>();
  let inventoryRead = false;
  for (const result of inventories) {
    if (result.status !== "fulfilled") {
      continue;
    }
    inventoryRead = true;
    // Both tools must be available together in an inventory, not across different sessions.
    const byServer = new Map<string, Set<string>>();
    for (const { tools = [] } of result.value.groups ?? []) {
      for (const { source, mcpServer, mcpToolName } of tools) {
        if (source === "mcp" && mcpServer && mcpToolName) {
          const names = byServer.get(mcpServer) ?? new Set<string>();
          names.add(mcpToolName);
          byServer.set(mcpServer, names);
        }
      }
    }
    for (const [server, tools] of byServer) {
      if (BRAIN_TOOLS.every((name) => tools.has(name))) {
        confirmed.add(server);
      }
    }
    for (const notice of result.value.notices ?? []) {
      if (PENDING_NOTICES.has(notice.id)) {
        for (const name of notice.servers ?? []) {
          pending.add(name);
        }
      }
    }
  }
  if (!inventoryRead) {
    throw new Error("GBrain source inventory could not be read");
  }
  return {
    confirmed: [...confirmed].toSorted(),
    pending: [...pending].filter((name) => !confirmed.has(name)).toSorted(),
  };
}

export function gbrainFields(
  load: () => Promise<BrainSources>,
  changed: () => void,
  { canAdmin = true, initial = defaultOptions("gbrain"), basePath = "" } = {},
) {
  let mode: ScribeMode = canAdmin ? "ongoing" : "once";
  let since = initial.since;
  const selected = new Set(initial.brains);
  const often = el("fieldset", undefined, "knowledge-choices");
  often.append(el("legend", t("knowledge.scribeDialog.gbrain.howOften")));
  if (canAdmin) {
    often.append(
      choice(
        "radio",
        "scribe-gbrain-ongoing",
        t("knowledge.scribeDialog.gbrain.ongoing"),
        t("knowledge.scribeDialog.gbrain.ongoingHint"),
        false,
        () => {
          mode = "ongoing";
          changed();
        },
        true,
        "scribe-gbrain-often",
      ),
    );
  }
  often.append(
    choice(
      "radio",
      "scribe-gbrain-once",
      t("knowledge.scribeDialog.gbrain.once"),
      t("knowledge.scribeDialog.gbrain.onceHint"),
      false,
      () => {
        mode = "once";
        changed();
      },
      !canAdmin,
      "scribe-gbrain-often",
    ),
  );

  const which = el("div");
  const brains = el("fieldset", undefined, "knowledge-choices");
  const legend = el("legend", t("knowledge.scribeDialog.gbrain.which"));
  const hint = el("p", t("knowledge.scribeDialog.gbrain.loading"), "knowledge-muted");
  hint.setAttribute("role", "status");
  brains.append(legend, hint);
  const select = el("select", undefined, "scribe-select");
  for (const value of SINCE_CHOICES) {
    const option = el("option", t(`knowledge.scribeDialog.gbrain.since.${value}`));
    option.value = value;
    option.selected = value === since;
    select.append(option);
  }
  select.addEventListener("change", () => {
    since = SINCE_CHOICES.find((value) => value === select.value) ?? since;
    changed();
  });
  const from = el("label", undefined, "knowledge-field");
  from.append(el("span", t("knowledge.scribeDialog.gbrain.starting")), select);
  which.append(brains, from);

  function showSources(sources?: BrainSources) {
    const confirmed = new Set(sources?.confirmed);
    const pending = new Set(sources?.pending);
    const names = [...new Set([...confirmed, ...pending, ...selected])].toSorted();
    hint.textContent = t(
      !sources
        ? "knowledge.scribeDialog.gbrain.unavailable"
        : names.length
          ? "knowledge.scribeDialog.gbrain.readOnly"
          : "knowledge.scribeDialog.gbrain.empty",
    );
    if (!names.length) {
      const settings = el("a", t("knowledge.scribeDialog.gbrain.mcpSettings"));
      settings.href = `${basePath}/settings/mcp`;
      brains.append(settings);
    }
    for (const [index, name] of names.entries()) {
      const field = choice(
        "checkbox",
        `scribe-gbrain-source-${index}`,
        name,
        confirmed.has(name)
          ? ""
          : t(
              pending.has(name)
                ? "knowledge.scribeDialog.gbrain.pending"
                : "knowledge.scribeDialog.gbrain.savedUnavailable",
            ),
        false,
        (checked) => {
          if (checked) {
            selected.add(name);
          } else {
            selected.delete(name);
          }
          changed();
        },
        selected.has(name),
      );
      field.querySelector("input")!.value = name;
      brains.append(field);
    }
    changed();
  }
  void load().then(showSources, () => showSources());
  return {
    nodes: [often, which],
    which,
    mode: () => mode,
    valid: () => selected.size > 0,
    options: () => ({ brains: [...selected].toSorted(), since, schedule: initial.schedule }),
  };
}

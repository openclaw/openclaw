import { truncateCodePoints } from "@openclaw/normalization-core/code-points";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { getChannelPlugin } from "../channels/plugins/index.js";
import { isCommandFlagEnabled } from "../config/commands.flags.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { listPluginCommands } from "../plugins/commands.js";
import { groupPluginRecords as groupRecords } from "../plugins/record-groups.js";
import { dedupeByKey } from "../shared/dedupe-by-key.js";
import type { SkillCommandSpec } from "../skills/types.js";
import {
  listChatCommands,
  listChatCommandsForConfig,
  type ChatCommandDefinition,
} from "./commands-registry.js";

const COMMAND_CATEGORIES = [
  ["session", "Session"],
  ["options", "Options"],
  ["status", "Status"],
  ["management", "Management"],
  ["media", "Media"],
  ["tools", "Tools"],
] as const;

export function buildHelpMessage(cfg?: OpenClawConfig): string {
  const optionParts = [
    "/think <level|default>",
    "/model <id>",
    "/fast status|auto|on|off|ultrafast|default",
    "/verbose on|off|full",
    "/trace on|off|raw",
  ];
  for (const key of ["config", "debug"] as const) {
    if (isCommandFlagEnabled(cfg, key)) {
      optionParts.push(`/${key}`);
    }
  }
  return [
    "ℹ️ Help",
    "",
    "Session",
    "  /new  |  /reset  |  /compact [instructions]  |  /stop",
    "",
    "Options",
    `  ${optionParts.join("  |  ")}`,
    "",
    "Status",
    "  /status  |  /whoami  |  /context",
    "",
    "Skills",
    "  /skill <name> [input]",
    "",
    "More: /commands for full list, /tools for available capabilities",
  ].join("\n");
}

const COMMANDS_PER_PAGE = 8;
const SEARCH_RESULT_LIMIT = 20;
const SKILL_DESCRIPTION_LIMIT = 100;

export type CommandsMessageOptions = {
  page?: number;
  query?: string;
  surface?: string;
  forcePaginatedList?: boolean;
};

export type CommandsMessageResult = {
  text: string;
  totalPages: number;
  currentPage: number;
  hasNext: boolean;
  hasPrev: boolean;
};

type SkillsMessageResult = CommandsMessageResult & {
  skills: Array<{ name: string; label: string }>;
};

function normalizeSearchText(text: string): string {
  return text.toLowerCase().replace(/[-_]/gu, " ");
}

function selectListItems<T extends { text: string }>(
  items: T[],
  options: { page?: number; query?: string; paginate: boolean },
) {
  const words = normalizeSearchText(options.query ?? "")
    .split(/\s+/u)
    .filter(Boolean);
  if (words.length > 0) {
    const matches = items.filter((item) => {
      const text = normalizeSearchText(item.text);
      return words.every((word) => text.includes(word));
    });
    return {
      items: matches.slice(0, SEARCH_RESULT_LIMIT),
      matchCount: matches.length,
      totalPages: 1,
      currentPage: 1,
    };
  }
  const totalPages = options.paginate
    ? Math.max(1, Math.ceil(items.length / COMMANDS_PER_PAGE))
    : 1;
  const currentPage = Math.min(Math.max(1, options.page ?? 1), totalPages);
  const start = (currentPage - 1) * COMMANDS_PER_PAGE;
  return {
    items: options.paginate ? items.slice(start, start + COMMANDS_PER_PAGE) : items,
    matchCount: undefined,
    totalPages,
    currentPage,
  };
}

function formatSearchHeader(kind: string, query: string, matchCount: number): string {
  if (matchCount === 0) {
    return `🔎 No ${kind} match “${query}”.`;
  }
  const limit =
    matchCount > SEARCH_RESULT_LIMIT ? `, showing the first ${SEARCH_RESULT_LIMIT}` : "";
  return `🔎 ${kind[0]?.toUpperCase()}${kind.slice(1)} matching “${query}” (${matchCount}${limit})`;
}

export function buildSkillsMessagePaginated(
  skillCommands: SkillCommandSpec[],
  options?: Pick<CommandsMessageOptions, "page" | "query"> & { buttons?: boolean },
): SkillsMessageResult {
  const query = options?.query?.trim() ?? "";
  const buttons = options?.buttons !== false;
  const { items, matchCount, totalPages, currentPage } = selectListItems(
    skillCommands
      .map((command) => {
        const label = command.skillName || command.name;
        const typed = !buttons && /\s/u.test(label) ? `${command.name} (${label})` : label;
        return {
          name: command.name,
          label,
          description: command.description,
          text: `${typed} - ${command.description}`,
        };
      })
      .toSorted((left, right) => left.label.localeCompare(right.label, "en")),
    { page: options?.page, query, paginate: buttons },
  );
  const lines = [
    matchCount === undefined
      ? `🧩 Skills (${currentPage}/${totalPages})`
      : formatSearchHeader("skills", query, matchCount),
    "",
    ...items.map(({ name, label, description, text }) => {
      const display = buttons ? text : `${label} - ${description}`;
      const short = truncateCodePoints(display, SKILL_DESCRIPTION_LIMIT);
      const invocation = buttons ? "" : `\`/skill /${name}\` `;
      return `• ${invocation}${short === display ? display : `${short.trimEnd()}…`}`;
    }),
    "",
    items.length > 0
      ? buttons
        ? "Tap a skill to run it, or send /skill <name> <request>."
        : "Send a command above followed by your request."
      : "Send /skill to see them all.",
    ...(items.length > 0 ? ["Don't know the name? /skill <word> searches."] : []),
  ];
  return {
    text: lines.join("\n"),
    skills: items.map(({ name, label }) => ({ name, label })),
    totalPages,
    currentPage,
    hasNext: currentPage < totalPages,
    hasPrev: currentPage > 1,
  };
}

function formatCommandEntry(command: ChatCommandDefinition): string {
  const primary = command.nativeName
    ? `/${command.nativeName}`
    : normalizeOptionalString(command.textAliases[0]) || `/${command.key}`;
  const aliases = dedupeByKey(
    command.textAliases
      .map((alias) => alias.trim())
      .filter(Boolean)
      .filter(
        (alias) =>
          normalizeLowercaseStringOrEmpty(alias) !== normalizeLowercaseStringOrEmpty(primary),
      ),
    normalizeLowercaseStringOrEmpty,
  );
  const aliasLabel = aliases.length ? ` (${aliases.join(", ")})` : "";
  const scopeLabel = command.scope === "text" ? " [text]" : "";
  return `${primary}${aliasLabel}${scopeLabel} - ${command.description}`;
}

export function buildCommandsMessage(
  cfg?: OpenClawConfig,
  skillCommands?: SkillCommandSpec[],
  options?: CommandsMessageOptions,
): string {
  return buildCommandsMessagePaginated(cfg, skillCommands, options).text;
}

export function buildCommandsMessagePaginated(
  cfg?: OpenClawConfig,
  skillCommands?: SkillCommandSpec[],
  options?: CommandsMessageOptions,
): CommandsMessageResult {
  const query = options?.query?.trim() ?? "";
  const surface = normalizeOptionalLowercaseString(options?.surface);
  const prefersPaginatedList =
    options?.forcePaginatedList ??
    Boolean(surface && getChannelPlugin(surface)?.commands?.buildCommandsListChannelData);

  const commands = cfg
    ? listChatCommandsForConfig(cfg, { skillCommands })
    : listChatCommands({ skillCommands });
  const pluginCommands = listPluginCommands(surface);
  const grouped = groupRecords(commands, (command) =>
    command.category === "docks" ? "tools" : (command.category ?? "tools"),
  );
  const items: Array<{ label: string; text: string }> = [];

  for (const [category, label] of COMMAND_CATEGORIES) {
    for (const command of grouped.get(category) ?? []) {
      items.push({ label, text: formatCommandEntry(command) });
    }
  }

  for (const command of pluginCommands) {
    const pluginLabel = command.pluginId ? ` (${command.pluginId})` : "";
    const commandName = command.name.includes("-") ? `\`/${command.name}\`` : `/${command.name}`;
    items.push({
      label: "Plugins",
      text: `${commandName}${pluginLabel} - ${command.description}`,
    });
  }

  const {
    items: pageItems,
    matchCount,
    totalPages,
    currentPage,
  } = selectListItems(items, { page: options?.page, query, paginate: prefersPaginatedList });
  const itemLines: string[] = [];
  for (const [index, item] of pageItems.entries()) {
    if (item.label !== pageItems[index - 1]?.label) {
      if (itemLines.length > 0) {
        itemLines.push("");
      }
      itemLines.push(item.label);
    }
    itemLines.push(`  ${item.text}`);
  }
  const title = prefersPaginatedList
    ? `ℹ️ Commands (${currentPage}/${totalPages})`
    : "ℹ️ Slash commands";
  const lines = [
    matchCount === undefined ? title : formatSearchHeader("commands", query, matchCount),
    "",
    itemLines.join("\n"),
  ];
  if (matchCount === 0) {
    lines.push("Send /commands to see them all.");
  } else if (prefersPaginatedList) {
    lines.push("", "Search: /commands <word>");
  } else {
    lines.push("", "More: /tools for available capabilities");
  }

  return {
    text: lines.join("\n").trim(),
    totalPages,
    currentPage,
    hasNext: currentPage < totalPages,
    hasPrev: currentPage > 1,
  };
}

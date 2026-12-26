#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { collectExcludedPackagedExtensionDirs } from "./lib/packaged-extension-dirs.mts";
import { resolvePluginSurface } from "./lib/plugin-inventory-doc.mts";
import {
  collectPluginSourceEntries,
  exportPluginInventory,
  resolvePluginStatus,
  type PluginManifest,
  type PluginPackageJson,
  type PluginSourceEntry,
  type PluginStatus,
} from "./lib/plugin-inventory.mts";

const DOC_PATH = "docs/plugins/plugin-inventory.md";
const REFERENCE_INDEX_PATH = "docs/plugins/reference.md";
const REFERENCE_DIR = "docs/plugins/reference";
const DOCS_JSON_PATH = "docs/docs.json";
const ROOT = process.cwd();

const PROVIDER_DOC_ALIASES = new Map([
  ["amazon-bedrock", "/providers/bedrock"],
  ["amazon-bedrock-mantle", "/providers/bedrock-mantle"],
  ["kimi", "/providers/moonshot"],
  ["perplexity", "/providers/perplexity-provider"],
]);
const PLUGIN_DOC_ALIASES = new Map([
  ["acpx", "/tools/acp-agents-setup"],
  ["agent-guidance", "/plugins/agent-guidance"],
  ["brave", "/tools/brave-search"],
  ["browser", "/tools/browser"],
  ["codex", "/plugins/codex-harness"],
  ["deep-research", "/tools/deep-research"],
  ["document-extract", "/tools/pdf"],
  ["geolocation", "/plugins/geolocation"],
  ["duckduckgo", "/tools/duckduckgo-search"],
  ["exa", "/tools/exa-search"],
  ["firecrawl", "/tools/firecrawl"],
  ["imap", "/automation/imap"],
  ["parallel", "/tools/parallel-search"],
  ["perplexity", "/tools/perplexity-search"],
  ["policy", "/cli/policy"],
  ["tavily", "/tools/tavily"],
  ["tokenjuice", "/tools/tokenjuice"],
]);
const SKIPPED_REFERENCE_PAGE_IDS = new Set(["parallel"]);
const MANUAL_SECTION_START = "<!-- openclaw-plugin-reference:manual-start -->";
const MANUAL_SECTION_END = "<!-- openclaw-plugin-reference:manual-end -->";
const GENERATED_NOTICE = `<!-- Generated file. Do not edit by hand.
Run \`pnpm plugins:inventory:gen\` to rebuild it. -->`;
const GENERATED_REFERENCE_NOTICE = `<!-- Generated file. Do not edit by hand.
Run \`pnpm plugins:inventory:gen\` to rebuild it. Hand-written text survives only
between the openclaw-plugin-reference:manual-start and
openclaw-plugin-reference:manual-end comment markers. -->`;
const RELATED_DOC_PRODUCT_IDS = new Set([
  "chutes",
  "discord",
  "fireworks",
  "googlechat",
  "imessage",
  "line",
  "matrix",
  "meta",
  "msteams",
  "raft",
  "runway",
  "signal",
  "slack",
  "synthetic",
  "telegram",
  "tokenjuice",
  "whatsapp",
]);

type DocLink = { label: string; href: string };

function createPluginRecord(entry: PluginSourceEntry, status: PluginStatus) {
  const { id, manifest, packageJson } = entry;
  return {
    description: resolveDescription(entry),
    docs: resolveDocs(entry),
    id,
    manifest,
    installRoute: resolveInstallRoute(packageJson, status),
    name: humanizeId(id),
    packageName: packageJson.name ?? (status === "core" ? "openclaw" : "-"),
    status,
    surface: resolvePluginSurface(manifest),
  };
}

type PluginRecord = ReturnType<typeof createPluginRecord>;

function readJsonPath(filePath: string): unknown {
  return JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
}

function fileExists(relativePath: string) {
  return fs.existsSync(path.join(ROOT, relativePath));
}

function normalizeDocPath(value: unknown) {
  if (typeof value !== "string" || !value.startsWith("/")) {
    return null;
  }
  return value.replace(/\.mdx?$/u, "");
}

function docLink({ label, href }: DocLink) {
  return `[${label}](${href})`;
}

function relatedDocLabel(value: string) {
  return RELATED_DOC_PRODUCT_IDS.has(value) ? humanizeId(value) : value;
}

function pluginReferencePath(id: string) {
  return `/plugins/reference/${id}`;
}

function handWrittenPluginDoc(record: PluginRecord) {
  if (fileExists(`docs/plugins/${record.id}.md`)) {
    return `/plugins/${record.id}`;
  }
  if (!SKIPPED_REFERENCE_PAGE_IDS.has(record.id)) {
    return null;
  }
  const alias = PLUGIN_DOC_ALIASES.get(record.id);
  if (alias) {
    return alias;
  }
  throw new Error(`skipped plugin reference page ${record.id} needs a plugin doc alias`);
}

function hasGeneratedReferencePage(record: PluginRecord) {
  return handWrittenPluginDoc(record) === null;
}

function pluginInventoryHref(record: PluginRecord) {
  return handWrittenPluginDoc(record) ?? pluginReferencePath(record.id);
}

function pluginReferenceLabel(record: PluginRecord) {
  const label = escapeInventoryText(record.id);
  const href = pluginInventoryHref(record);
  return href ? docLink({ href, label }) : label;
}

function humanizeId(value: string) {
  if (value === "slack-huddles") {
    return "Slack huddles";
  }
  if (value === "teams-meetings") {
    return "Microsoft Teams meetings";
  }
  if (value === "zoom-meetings") {
    return "Zoom meetings";
  }
  const names = new Map([
    ["acpx", "ACPx"],
    ["ai", "AI"],
    ["api", "API"],
    ["aws", "AWS"],
    ["azure", "Azure"],
    ["byteplus", "BytePlus"],
    ["clawrouter", "ClawRouter"],
    ["codex", "Codex"],
    ["cli", "CLI"],
    ["comfy", "ComfyUI"],
    ["dashscope", "DashScope"],
    ["deepgram", "Deepgram"],
    ["deepinfra", "DeepInfra"],
    ["deepseek", "DeepSeek"],
    ["duckduckgo", "DuckDuckGo"],
    ["exa", "Exa"],
    ["fal", "fal"],
    ["feishu", "Feishu"],
    ["github", "GitHub"],
    ["googlechat", "Google Chat"],
    ["gpt", "GPT"],
    ["groq", "Groq"],
    ["huggingface", "Hugging Face"],
    ["imessage", "iMessage"],
    ["irc", "IRC"],
    ["kimi", "Kimi"],
    ["line", "LINE"],
    ["litellm", "LiteLLM"],
    ["llm", "LLM"],
    ["llmman", "llmman"],
    ["lmstudio", "LM Studio"],
    ["longcat", "LongCat"],
    ["mdns", "mDNS"],
    ["minimax", "MiniMax"],
    ["modelstudio", "Model Studio"],
    ["msteams", "Microsoft Teams"],
    ["nextcloud", "Nextcloud"],
    ["nvidia", "NVIDIA"],
    ["openai", "OpenAI"],
    ["opencode", "OpenCode"],
    ["openrouter", "OpenRouter"],
    ["otel", "OpenTelemetry"],
    ["pixverse", "PixVerse"],
    ["qa", "QA"],
    ["qqbot", "QQ Bot"],
    ["qwen", "Qwen"],
    ["qwencloud", "Qwen Cloud"],
    ["raft", "Raft"],
    ["searxng", "SearXNG"],
    ["sglang", "SGLang"],
    ["stepfun", "StepFun"],
    ["tokenhub", "TokenHub"],
    ["tts", "TTS"],
    ["twitch", "Twitch"],
    ["ui", "UI"],
    ["vllm", "vLLM"],
    ["whatsapp", "WhatsApp"],
    ["xai", "xAI"],
    ["zai", "Z.AI"],
    ["zalouser", "Zalo Personal"],
  ]);
  return value
    .split("-")
    .map((part) => names.get(part) ?? part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function displayList(values: unknown[]) {
  return values
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .map(humanizeId)
    .join(", ");
}

function normalizePackageDescription(value: unknown) {
  if (typeof value !== "string") {
    return null;
  }
  return value.trim().replace(/\s+/gu, " ").replace(/\.$/u, "");
}

function resolveDescription({ manifest, packageJson }: PluginSourceEntry) {
  const manifestDescription = normalizePackageDescription(manifest.description);
  if (manifestDescription) {
    return `${manifestDescription}.`;
  }

  const channels = Array.isArray(manifest.channels) ? manifest.channels : [];
  if (channels.length > 0) {
    const channelLabel = displayList(channels);
    const channelNoun = channelLabel.toLowerCase().includes("channel") ? "" : " channel";
    return `Adds the ${channelLabel}${channelNoun} surface for sending and receiving OpenClaw messages.`;
  }

  const providers = Array.isArray(manifest.providers) ? manifest.providers : [];
  if (providers.length > 0) {
    return `Adds ${displayList(providers)} model provider support to OpenClaw.`;
  }

  const contracts = Object.keys(manifest.contracts ?? {}).toSorted((left, right) =>
    left.localeCompare(right),
  );
  const contractDescriptions: Record<string, string> = {
    agentToolResultMiddleware: "Adds agent tool-result middleware.",
    documentExtractors: "Adds document extraction for local attachments.",
    imageGenerationProviders: "Adds image generation provider support.",
    mediaUnderstandingProviders: "Adds media understanding provider support.",
    embeddingProviders: "Adds embedding provider support, including memory search.",
    migrationProviders: "Adds migration import support.",
    musicGenerationProviders: "Adds music generation provider support.",
    realtimeTranscriptionProviders: "Adds realtime transcription provider support.",
    realtimeVoiceProviders: "Adds realtime voice provider support.",
    speechProviders: "Adds text-to-speech provider support.",
    storageProviders: "Adds storage location transport support.",
    tools: "Adds agent-callable tools.",
    videoGenerationProviders: "Adds video generation provider support.",
    webContentExtractors: "Adds readable web content extraction.",
    webFetchProviders: "Adds web fetch provider support.",
    webSearchProviders: "Adds web search provider support.",
    workerProviders: "Adds cloud worker provider support.",
  };
  const describedContracts = contracts
    .map((contract) => contractDescriptions[contract])
    .filter((value) => typeof value === "string");
  if (describedContracts.length > 0) {
    return describedContracts.join(" ");
  }

  const packageDescription = normalizePackageDescription(packageJson.description);
  return packageDescription ? `${packageDescription}.` : "Provides an OpenClaw plugin.";
}

function pushUniqueDocLink(values: DocLink[], value: DocLink | null) {
  if (
    value &&
    !values.some((existing) => existing.label === value.label && existing.href === value.href)
  ) {
    values.push(value);
  }
}

function resolveDocs({ dirName, manifest, packageJson }: PluginSourceEntry) {
  const links: DocLink[] = [];
  const manifestId = typeof manifest.id === "string" ? manifest.id : dirName;
  const pluginAlias = PLUGIN_DOC_ALIASES.get(manifestId) ?? PLUGIN_DOC_ALIASES.get(dirName);
  if (pluginAlias) {
    const pluginAliasLabel = relatedDocLabel(manifestId);
    pushUniqueDocLink(links, { href: pluginAlias, label: pluginAliasLabel });
  }

  const channelDoc = normalizeDocPath(packageJson.openclaw?.channel?.docsPath);
  if (channelDoc) {
    pushUniqueDocLink(links, {
      href: channelDoc,
      label: relatedDocLabel(channelDoc.replace(/^\/channels\//u, "")),
    });
  }

  for (const channel of manifest.channels ?? []) {
    if (typeof channel !== "string") {
      continue;
    }
    const relativePath = `docs/channels/${channel}.md`;
    if (fileExists(relativePath)) {
      pushUniqueDocLink(links, { href: `/channels/${channel}`, label: relatedDocLabel(channel) });
    }
  }

  for (const provider of manifest.providers ?? []) {
    if (typeof provider !== "string") {
      continue;
    }
    const alias = PROVIDER_DOC_ALIASES.get(provider);
    if (alias) {
      pushUniqueDocLink(links, { href: alias, label: relatedDocLabel(provider) });
      continue;
    }
    const relativePath = `docs/providers/${provider}.md`;
    if (fileExists(relativePath)) {
      pushUniqueDocLink(links, {
        href: `/providers/${provider}`,
        label: relatedDocLabel(provider),
      });
    }
  }

  for (const candidate of [manifest.id, dirName, ...(manifest.legacyPluginIds ?? [])]) {
    if (typeof candidate !== "string") {
      continue;
    }
    for (const section of ["channels", "providers", "plugins"]) {
      if (fileExists(`docs/${section}/${candidate}.md`)) {
        pushUniqueDocLink(links, {
          href: `/${section}/${candidate}`,
          label: relatedDocLabel(candidate),
        });
      }
    }
  }

  return links;
}

function resolveInstallRoute(packageJson: PluginPackageJson, status: PluginStatus): string {
  if (status === "source") {
    return "source checkout only";
  }
  if (status === "core") {
    if (packageJson.openclaw?.build?.bundledDist === true) {
      return "included in OpenClaw";
    }
    const release = packageJson.openclaw?.release;
    if (release?.publishToClawHub === true || release?.publishToNpm === true) {
      return `included in OpenClaw, and also from ${resolveInstallRoute(packageJson, "external")}`;
    }
    return "included in OpenClaw";
  }
  const install = packageJson.openclaw?.install;
  const release = packageJson.openclaw?.release;
  const clawhubSpec =
    typeof install?.clawhubSpec === "string"
      ? `: \`${install.clawhubSpec.replace(/^clawhub:/, "")}\``
      : "";
  const npmSpec =
    typeof install?.npmSpec === "string" && install.npmSpec !== packageJson.name
      ? `: \`npm:${install.npmSpec}\``
      : "";
  if (release?.publishToClawHub === true && release?.publishToNpm === true) {
    if (install?.defaultChoice === "clawhub") {
      return clawhubSpec ? `ClawHub${clawhubSpec} or npm${npmSpec}` : `ClawHub + npm${npmSpec}`;
    }
    return clawhubSpec ? `npm${npmSpec} or ClawHub${clawhubSpec}` : `npm${npmSpec} or ClawHub`;
  }
  if (release?.publishToClawHub === true) {
    return `ClawHub${clawhubSpec || npmSpec}`;
  }
  if (release?.publishToNpm === true || typeof install?.npmSpec === "string") {
    return `npm${npmSpec}`;
  }
  return "installable plugin";
}

function escapeInventoryText(value: unknown) {
  return String(value).replaceAll("\n", " ").trim();
}

function renderInventoryList(records: PluginRecord[]) {
  if (records.length === 0) {
    return "_None._";
  }

  return records
    .map(
      (record) =>
        `- **${pluginReferenceLabel(record)}** (\`${escapeInventoryText(record.packageName)}\`) - ${escapeInventoryText(record.installRoute)}. ${escapeInventoryText(record.description)}`,
    )
    .join("\n\n");
}

function renderRelatedDocs(record: PluginRecord) {
  if (record.docs.length === 0) {
    return "";
  }
  return `## Related docs

${record.docs.map((link) => `- ${docLink(link)}`).join("\n")}`;
}

function stripGeneratedNotice(value: string) {
  const noticeStart = value.indexOf(GENERATED_REFERENCE_NOTICE);
  return noticeStart === -1 ? value : value.slice(noticeStart + GENERATED_REFERENCE_NOTICE.length);
}

function extractManualReferenceSections(rawContent: string) {
  const content = stripGeneratedNotice(rawContent);
  const markerStart = content.indexOf(MANUAL_SECTION_START);
  if (markerStart !== -1) {
    const contentStart = markerStart + MANUAL_SECTION_START.length;
    const markerEnd = content.indexOf(MANUAL_SECTION_END, contentStart);
    if (markerEnd !== -1) {
      return content.slice(contentStart, markerEnd).trim();
    }
  }

  const surfaceMatch = /\n## Surface\n\n(?:[^\n]+\n)*/u.exec(content);
  if (!surfaceMatch?.index) {
    return "";
  }
  const manualStart = surfaceMatch.index + surfaceMatch[0].length;
  const relatedDocsStart = content.indexOf("\n## Related docs\n", manualStart);
  const manualEnd = relatedDocsStart === -1 ? content.length : relatedDocsStart;
  return content.slice(manualStart, manualEnd).trim();
}

function readManualReferenceSections(relativePath: string) {
  const fullPath = path.join(ROOT, relativePath);
  if (!fs.existsSync(fullPath)) {
    return "";
  }
  return extractManualReferenceSections(fs.readFileSync(fullPath, "utf8"));
}

function renderManualReferenceSections(manualSections: string) {
  if (!manualSections) {
    return "";
  }
  return `${MANUAL_SECTION_START}

${manualSections}

${MANUAL_SECTION_END}`;
}

function referencePageTitle(record: PluginRecord) {
  return `${record.name} plugin reference`;
}

function renderSurface(surface: string[]) {
  if (surface.length === 0) {
    return "This plugin declares no channels, providers, commands, or contracts.";
  }
  return surface.map((part) => `- ${part}`).join("\n");
}

function renderReferencePage(record: PluginRecord, manualSections = "") {
  const relatedDocs = renderRelatedDocs(record);
  const manualBlock = renderManualReferenceSections(manualSections);
  return `---
summary: "${record.description.replaceAll('"', '\\"')}"
read_when:
  - You are installing, configuring, or auditing the ${record.id} plugin
title: "${referencePageTitle(record)}"
---

${GENERATED_REFERENCE_NOTICE}

${record.description}

## Distribution

- Package: \`${record.packageName}\`
- Install route: ${record.installRoute}

## Surface

${renderSurface(record.surface)}${manualBlock ? `\n\n${manualBlock}` : ""}${relatedDocs ? `\n\n${relatedDocs}` : ""}
`;
}

function renderReferenceIndex(records: PluginRecord[]) {
  const referenceCount = records.filter(hasGeneratedReferencePage).length;
  return `---
summary: "Pointer to the generated OpenClaw plugin reference pages"
read_when:
  - You need a reference page for a specific OpenClaw plugin
  - You are auditing plugin docs coverage
title: "Plugin reference"
---

${GENERATED_NOTICE}

This section holds one reference page for each OpenClaw plugin. Each page states
the package, the install route, and the surface the plugin adds.

This page is a pointer, not the index. The browsable list of all
${referenceCount} generated plugin reference pages lives in
[Plugin inventory](/plugins/plugin-inventory), sorted by distribution, package,
and description.

## How this page is built

OpenClaw generates this page from the top-level
\`extensions/*/openclaw.plugin.json\` manifests. Package metadata enriches
entries when \`package.json\` is present. Regenerate the page with:

\`\`\`bash
pnpm plugins:inventory:gen
\`\`\`
`;
}

type ExternalPluginDocsInventorySeedEntry = {
  openclaw?: {
    channel?: NonNullable<PluginPackageJson["openclaw"]>["channel"];
    channelHostConfig?: {
      docsInventory?: {
        package?: PluginPackageJson;
        manifest?: PluginManifest;
      };
    };
  };
};

function collectExternalPluginDocsInventoryEntries(): PluginSourceEntry[] {
  const seed = readJsonPath(path.join(ROOT, "scripts/lib/official-external-channel-seed.json")) as {
    entries?: ExternalPluginDocsInventorySeedEntry[];
  };
  const entries: PluginSourceEntry[] = [];
  for (const entry of Array.isArray(seed.entries) ? seed.entries : []) {
    const inventory = entry?.openclaw?.channelHostConfig?.docsInventory;
    const packageMetadata = inventory?.package;
    const manifest = inventory?.manifest;
    if (!inventory) {
      continue;
    }
    if (
      typeof packageMetadata?.name !== "string" ||
      typeof manifest?.id !== "string" ||
      !entry?.openclaw?.channel
    ) {
      throw new Error("external plugin docs inventory metadata is incomplete");
    }
    entries.push({
      dirName: manifest.id,
      id: manifest.id,
      manifest,
      packageJson: {
        ...packageMetadata,
        openclaw: {
          ...packageMetadata.openclaw,
          channel: entry.openclaw.channel,
        },
      },
    });
  }
  return entries;
}

function collectPluginRecords() {
  const rootPackageJson = readJsonPath(path.join(ROOT, "package.json")) as { files?: unknown[] };
  const excludedDirs = collectExcludedPackagedExtensionDirs(rootPackageJson);
  const sourceEntries = collectPluginSourceEntries(ROOT);
  const records = sourceEntries.map((entry) =>
    createPluginRecord(entry, resolvePluginStatus(entry, excludedDirs)),
  );

  const sourceIds = new Set(sourceEntries.map((entry) => entry.id));
  for (const entry of collectExternalPluginDocsInventoryEntries()) {
    if (!sourceIds.has(entry.id)) {
      records.push(createPluginRecord(entry, "external"));
    }
  }
  return records.toSorted((left, right) => left.id.localeCompare(right.id));
}

function* referencePages(records: PluginRecord[]) {
  for (const record of records.filter(hasGeneratedReferencePage)) {
    const relativePath = path.join(REFERENCE_DIR, `${record.id}.md`);
    yield [
      relativePath,
      renderReferencePage(record, readManualReferenceSections(relativePath)),
    ] as const;
  }
}

function readDocsRedirects() {
  const docsJsonPath = path.join(ROOT, DOCS_JSON_PATH);
  if (!fs.existsSync(docsJsonPath)) {
    return new Map<string, string>();
  }
  const { redirects } = readJsonPath(docsJsonPath) as { redirects?: unknown };
  const entries = Array.isArray(redirects) ? (redirects as Record<string, unknown>[]) : [];
  return new Map(
    entries.flatMap(({ source, destination }) =>
      typeof source === "string" && typeof destination === "string"
        ? [[source, destination] as const]
        : [],
    ),
  );
}

function syncSkippedReferencePages(records: PluginRecord[], write: boolean) {
  const redirects = readDocsRedirects();
  for (const record of records) {
    const destination = handWrittenPluginDoc(record);
    if (!destination) {
      continue;
    }
    const relativePath = path.join(REFERENCE_DIR, `${record.id}.md`);
    const fullPath = path.join(ROOT, relativePath);
    if (fs.existsSync(fullPath)) {
      if (!write) {
        throw new Error(
          `${relativePath} duplicates ${destination}. Run \`pnpm plugins:inventory:gen\`.`,
        );
      }
      if (readManualReferenceSections(relativePath)) {
        throw new Error(
          `${relativePath} has hand-written sections. Move them to ${destination}, then rerun.`,
        );
      }
      fs.rmSync(fullPath);
    }
    const source = pluginReferencePath(record.id);
    if (redirects.get(source)?.split("#")[0] !== destination) {
      throw new Error(`${DOCS_JSON_PATH} needs a redirect from ${source} to ${destination}.`);
    }
  }
}

function renderDocument(records: PluginRecord[]) {
  const groups = {
    core: records.filter((record) => record.status === "core"),
    external: records.filter((record) => record.status === "external"),
    source: records.filter((record) => record.status === "source"),
  };

  return `---
summary: "Generated inventory of OpenClaw plugins shipped in core, published externally, or kept source-only"
read_when:
  - You are deciding whether a plugin ships in the core npm package or installs separately
  - You are updating bundled plugin package metadata or release automation
  - You need the current internal vs external plugin list
title: "Plugin inventory"
---

${GENERATED_NOTICE}

This page lists every OpenClaw plugin with its package, install route, and
description. Operators use it to find a plugin and to see whether that plugin
needs a separate install. Maintainers use it to check bundled plugin metadata
and release automation.

## Definitions

- **Core npm package:** built into the \`openclaw\` npm package and available without a separate plugin install.
- **Official external package:** OpenClaw-maintained plugin omitted from the core npm package, kept in this official inventory, and installed on demand through ClawHub and/or npm.
- **Source checkout only:** repo-local plugin omitted from published npm artifacts and not advertised as an installable package.

Source checkouts are different from npm installs: after \`pnpm install\`, bundled
plugins load from \`extensions/<id>\` so local edits and package-local workspace
dependencies are available.

## Install a plugin

Use the install route in each entry to decide whether install is needed. Plugins
that say \`included in OpenClaw\` are already present in the core package.
Official external packages need one install. Installation applies to the running
local Gateway without restarting it; start the Gateway if it was stopped.

For example, Discord is an official external package:

\`\`\`bash
openclaw plugins install @openclaw/discord
openclaw plugins inspect discord --runtime --json
\`\`\`

Package specs, including \`@openclaw/*\`, install from ClawHub by default. Only
bare plugin ids without a version or tag retain bundled and official catalog
shortcuts. Use \`clawhub:@openclaw/discord\`
or \`npm:@openclaw/discord\` when you need an explicit source. After install,
follow the plugin's setup doc, such as [Discord](/channels/discord), to add
credentials and channel config. See
[Manage plugins](/plugins/manage-plugins) for update, uninstall, and publishing
commands.

Each entry lists the package, distribution route, and description.

## Core npm package

${groups.core.length} plugins

${renderInventoryList(groups.core)}

## Official external packages

${groups.external.length} plugins

${renderInventoryList(groups.external)}

## Source checkout only

${groups.source.length} plugins

${renderInventoryList(groups.source)}

## How this page is built

OpenClaw generates this page from the top-level
\`extensions/*/openclaw.plugin.json\` manifests and the root npm package
\`files\` exclusions. Optional \`package.json\` metadata enriches package and
distribution details. Regenerate the page with:

\`\`\`bash
pnpm plugins:inventory:gen
\`\`\`
`;
}

type CapabilityTable = {
  contract: keyof NonNullable<PluginManifest["contracts"]>;
  label: string;
  command?: string;
  understanding?: "audio" | "image" | "video" | "unspecified";
};

const CAPABILITY_TABLES = {
  image: { contract: "imageGenerationProviders", label: "image generation", command: "image" },
  video: { contract: "videoGenerationProviders", label: "video generation", command: "video" },
  music: { contract: "musicGenerationProviders", label: "music generation", command: "music" },
  speech: { contract: "speechProviders", label: "text-to-speech", command: "tts" },
  audio: {
    contract: "mediaUnderstandingProviders",
    label: "audio transcription",
    command: "audio",
    understanding: "audio",
  },
  "image-understanding": {
    contract: "mediaUnderstandingProviders",
    label: "image understanding",
    understanding: "image",
  },
  "video-understanding": {
    contract: "mediaUnderstandingProviders",
    label: "video understanding",
    command: "video",
    understanding: "video",
  },
  "unspecified-understanding": {
    contract: "mediaUnderstandingProviders",
    label: "media understanding without manifest-declared media types",
    understanding: "unspecified",
  },
  "realtime-transcription": {
    contract: "realtimeTranscriptionProviders",
    label: "realtime transcription",
  },
  "realtime-voice": { contract: "realtimeVoiceProviders", label: "realtime voice" },
  embedding: { contract: "embeddingProviders", label: "memory embeddings", command: "embedding" },
  web: { contract: "webSearchProviders", label: "web search", command: "web" },
} satisfies Record<string, CapabilityTable>;

type CapabilityTableId = keyof typeof CAPABILITY_TABLES;

const CAPABILITY_DOC_BLOCKS: [string, CapabilityTableId[]][] = [
  ["docs/nodes/audio.md", ["audio"]],
  [
    "docs/nodes/media-understanding.md",
    ["audio", "image-understanding", "video-understanding", "unspecified-understanding"],
  ],
  ["docs/tools/image-generation.md", ["image"]],
  ["docs/tools/video-generation.md", ["video"]],
  ["docs/tools/music-generation.md", ["music"]],
  ["docs/tools/media-overview.md", ["realtime-transcription", "realtime-voice"]],
  ["docs/tools/tts/quickstart.md", ["speech"]],
  ["docs/concepts/memory-builtin.md", ["embedding"]],
  ["docs/tools/web.md", ["web"]],
];

function renderCapabilityTable(records: PluginRecord[], id: CapabilityTableId) {
  const spec: CapabilityTable = CAPABILITY_TABLES[id];
  const rows = records
    .filter((record) => record.status !== "source")
    .flatMap((record) =>
      (record.manifest.contracts?.[spec.contract] ?? []).flatMap((provider) => {
        const metadata = record.manifest.mediaUnderstandingProviderMetadata?.[provider];
        if (
          spec.understanding &&
          (spec.understanding === "unspecified"
            ? Boolean(metadata?.capabilities?.length)
            : !metadata?.capabilities?.includes(spec.understanding))
        ) {
          return [];
        }
        const model =
          spec.understanding && spec.understanding !== "unspecified"
            ? metadata?.defaultModels?.[spec.understanding]
            : undefined;
        return [{ record, provider, model }];
      }),
    )
    .toSorted(
      (left, right) =>
        left.provider.localeCompare(right.provider) ||
        left.record.id.localeCompare(right.record.id),
    );
  const hasModels = rows.some((row) => row.model);
  const headers = ["Provider id", "Plugin", "Availability"];
  if (hasModels) {
    headers.push("Manifest default model");
  }
  const cells = rows.map(({ record, provider, model }) => {
    const href = pluginInventoryHref(record);
    const installHref = href && hasGeneratedReferencePage(record) ? `${href}#distribution` : href;
    const availability =
      record.status === "core"
        ? "Included in OpenClaw"
        : installHref
          ? `[Install separately](${installHref})`
          : "Install separately";
    const cell = [`\`${provider}\``, pluginReferenceLabel(record), availability];
    if (hasModels) {
      cell.push(model ? `\`${model}\`` : "Not declared");
    }
    return cell;
  });
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...cells.map((row) => row[index]?.length ?? 0)),
  );
  const table = [headers, widths.map((width) => "-".repeat(width)), ...cells].map(
    (row) => `| ${row.map((cell, index) => cell.padEnd(widths[index] ?? 0)).join(" | ")} |`,
  );
  return [
    "<!-- Generated from plugin manifests. Run `pnpm plugins:inventory:gen` to rebuild. -->",
    "",
    `These repository plugins serve ${spec.label}, and availability on your host depends on installation, configuration, and credentials.`,
    ...(spec.command
      ? [`Run \`openclaw infer ${spec.command} providers\` to see providers on this host.`]
      : []),
    "",
    ...table,
  ].join("\n");
}

function* capabilityPages(records: PluginRecord[]) {
  for (const [relativePath, ids] of CAPABILITY_DOC_BLOCKS) {
    let content = fs.readFileSync(path.join(ROOT, relativePath), "utf8");
    for (const id of ids) {
      const start = `<!-- openclaw-plugin-inventory:${id}-start -->`;
      const end = `<!-- openclaw-plugin-inventory:${id}-end -->`;
      const startIndex = content.indexOf(start);
      const endIndex = content.indexOf(end, startIndex + start.length);
      if (
        startIndex === -1 ||
        endIndex === -1 ||
        content.includes(start, startIndex + start.length) ||
        content.includes(end, endIndex + end.length)
      ) {
        throw new Error(`${relativePath}: expected one ${id} generated region.`);
      }
      content =
        content.slice(0, startIndex + start.length) +
        `\n\n${renderCapabilityTable(records, id)}\n\n` +
        content.slice(endIndex);
    }
    yield [relativePath, content] as const;
  }
}

function main(argv = process.argv.slice(2)) {
  const [mode = "", ...args] = argv;
  if (
    !["--write", "--check", "--json"].includes(mode) ||
    (mode === "--json"
      ? args.length !== 0 && (args.length !== 2 || args[0] !== "--commit")
      : args.length !== 0)
  ) {
    console.error(
      "usage: node scripts/generate-plugin-inventory-doc.mts --write|--check|--json [--commit <SHA>]",
    );
    console.error("[plugin-inventory] FAILED (exit 2)");
    process.exitCode = 2;
    return;
  }
  if (mode === "--json") {
    console.log(JSON.stringify(exportPluginInventory(ROOT, args[1]), null, 2));
    return;
  }
  const write = mode === "--write";

  const records = collectPluginRecords();
  syncSkippedReferencePages(records, write);
  const next = renderDocument(records);
  const docPath = path.join(ROOT, DOC_PATH);
  if (write) {
    fs.writeFileSync(docPath, next, "utf8");
    fs.mkdirSync(path.join(ROOT, REFERENCE_DIR), { recursive: true });
    for (const [relativePath, content] of referencePages(records)) {
      fs.writeFileSync(path.join(ROOT, relativePath), content, "utf8");
    }
    fs.writeFileSync(path.join(ROOT, REFERENCE_INDEX_PATH), renderReferenceIndex(records), "utf8");
    for (const [relativePath, content] of capabilityPages(records)) {
      fs.writeFileSync(path.join(ROOT, relativePath), content, "utf8");
    }
    return;
  }

  const current = fs.existsSync(docPath) ? fs.readFileSync(docPath, "utf8") : "";
  if (current !== next) {
    throw new Error(`${DOC_PATH} is stale. Run \`pnpm plugins:inventory:gen\`.`);
  }
  for (const [relativePath, expected] of [
    [REFERENCE_INDEX_PATH, renderReferenceIndex(records)] as const,
    ...referencePages(records),
    ...capabilityPages(records),
  ]) {
    const fullPath = path.join(ROOT, relativePath);
    const actual = fs.existsSync(fullPath) ? fs.readFileSync(fullPath, "utf8") : "";
    if (actual !== expected) {
      throw new Error(`${relativePath} is stale. Run \`pnpm plugins:inventory:gen\`.`);
    }
  }
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  console.error("[plugin-inventory] FAILED (exit 1)");
  process.exitCode = 1;
}

#!/usr/bin/env node

import { spawn } from "node:child_process";
import { validateHeaderName } from "node:http";
import { basename, dirname, isAbsolute, join, posix, resolve, win32 } from "node:path";
import { buffer } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { root as fsSafeRoot } from "@openclaw/fs-safe/root";
import { stringify } from "yaml";
import { resolveDefaultCronStaggerMs } from "../../../scripts/lib/cron-stagger.mjs";
import {
  isExactSemVer,
  hasFiveCronFields,
  isTemplateMcpEndpoint,
  TEMPLATE_ID_PATTERN,
  isTemplatePackageManagerArtifactPinned,
} from "../../../scripts/lib/template-portability.mjs";

const CLI = fileURLToPath(new URL("./cli.mjs", import.meta.url));
// The person is waiting: a lookup that has not answered by now is reported as a warning instead.
function resolveTimeoutMs(key, fallbackMs) {
  try {
    const map = JSON.parse(process.env.OPENCLAW_TIMEOUTS ?? "{}");
    const value = map && Object.hasOwn(map, key) && map[key];
    if (Number.isSafeInteger(value) && value > 0 && value <= 2_147_000_000) {
      return value;
    }
  } catch {}
  return fallbackMs;
}
const DRAFT_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const AGENT_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const INLINE_AVATAR = /^data:image\/(png|jpeg|webp|gif|svg\+xml);base64,([A-Za-z0-9+/=]+)$/i;
const INLINE_AVATAR_EXTENSIONS = {
  png: "png",
  jpeg: "jpg",
  webp: "webp",
  gif: "gif",
  "svg+xml": "svg",
};
const AVATAR_MAX_BYTES = 2 * 1024 * 1024;
const PORTABLE_FILES = ["SOUL.md", "AGENTS.md", "IDENTITY.md", "TOOLS.md", "BOOTSTRAP.md"];

function usage(message) {
  process.stderr.write(
    `${message}\nUsage: node inventory.mjs <absolute-agent-workspace> --agent <agent-id> [--draft <draftId>] [--describe] --json\n`,
  );
  process.exit(2);
}

function parseArgs(argv) {
  const options = { workspace: undefined, agent: undefined, draft: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--describe") {
      options.describe = true;
      continue;
    }
    if (arg === "--json") {
      continue;
    }
    if (arg === "--agent" || arg === "--draft") {
      const value = argv[index + 1];
      if (!value) {
        usage(`${arg} needs a value.`);
      }
      options[arg.slice(2)] = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--") || options.workspace) {
      usage(`Unexpected argument ${JSON.stringify(arg)}.`);
    }
    options.workspace = arg;
  }
  if (!options.workspace || !isAbsolute(options.workspace)) {
    usage("Pass the agent workspace as an absolute path.");
  }
  if (!options.agent || !AGENT_ID.test(options.agent)) {
    usage("Pass this agent's id with --agent.");
  }
  if (options.draft && !DRAFT_ID.test(options.draft)) {
    usage("--draft must be the draft id attached to this request.");
  }
  return options;
}

/** Runs one bundled CLI command and parses its JSON, without failing the whole inventory. */
function cliJson(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    // Output from an unsuccessful lookup can contain local paths or configuration.
    // Return only availability; never put that output into the proposal context.
    const timer = setTimeout(
      () => child.kill("SIGKILL"),
      resolveTimeoutMs("skills.template-inventory", 15_000),
    );
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.resume();
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ ok: false });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      try {
        resolve(code === 0 ? { ok: true, value: JSON.parse(stdout) } : { ok: false });
      } catch {
        resolve({ ok: false });
      }
    });
  });
}

function oneLine(value, max) {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** The same CLI owner initializes ordinary chat drafts and returns their actual path. */
async function requestDraft(workspace, existingId) {
  if (existingId) {
    return {
      draftId: existingId,
      path: join(workspace, ".openclaw", "template-drafts", existingId + ".json"),
    };
  }
  const result = await cliJson(["templates", "draft", workspace, "--json"]);
  const draft = result.value;
  if (
    !result.ok ||
    !draft?.ok ||
    !DRAFT_ID.test(draft.draftId) ||
    draft.path !== join(workspace, ".openclaw", "template-drafts", draft.draftId + ".json")
  ) {
    throw new Error(
      "Draft initialization did not return a confirmed result. Inspect this request before starting another draft.",
    );
  }
  return draft;
}

async function stageAvatar(root, projectedUrl, draftId) {
  const inline = typeof projectedUrl === "string" && projectedUrl.match(INLINE_AVATAR);
  if (!inline) return undefined;
  const bytes = Buffer.from(inline[2], "base64");
  if (bytes.length === 0 || bytes.length > AVATAR_MAX_BYTES) {
    throw new Error("The agent portrait exceeds the supported image limits.");
  }
  const extension = INLINE_AVATAR_EXTENSIONS[inline[1].toLowerCase()];
  const relative = `.openclaw/template-drafts/${draftId}-avatar.${extension}`;
  await root.write(relative, bytes, { mode: 0o600, overwrite: true });
  return relative;
}

function exactRelease(version) {
  return typeof version === "string" && isExactSemVer(version);
}

function summarizeSkills(report, workspace) {
  const skills = { workspace: [], clawhub: [] };
  for (const skill of report?.skills ?? []) {
    if (
      !skill.eligible ||
      skill.blockedByAgentFilter ||
      skill.bundled ||
      skill.name === "create-template"
    ) {
      continue;
    }
    const release = skill.clawhub;
    if (release?.valid && release.slug && exactRelease(release.installedVersion)) {
      skills.clawhub.push({
        name: skill.name,
        ref:
          release.ownerHandle && !release.slug.startsWith("@")
            ? `@${release.ownerHandle}/${release.slug}`
            : release.slug,
        version: release.installedVersion,
      });
    } else if (
      !release &&
      skill.source === "openclaw-workspace" &&
      typeof skill.baseDir === "string" &&
      dirname(resolve(skill.baseDir)) === resolve(workspace, "skills")
    ) {
      skills.workspace.push({
        name: skill.name,
        path: `skills/${basename(skill.baseDir)}`,
        description: oneLine(skill.description, 110),
      });
    }
  }
  return skills;
}

function summarizePlugins(inspections) {
  const plugins = { clawhub: [], notPortable: 0 };
  for (const { plugin, install } of inspections ?? []) {
    if (!plugin?.id || !plugin.enabled || plugin.origin === "bundled") {
      continue;
    }
    const version = install?.version ?? install?.resolvedVersion;
    if (install?.source === "clawhub" && install.clawhubPackage && exactRelease(version)) {
      plugins.clawhub.push({
        id: plugin.id,
        ref: install.clawhubPackage,
        version,
        description: oneLine(plugin.description, 90),
      });
    } else {
      plugins.notPortable += 1;
    }
  }
  return plugins;
}

function summarizeAutomations(result, agentId, warnings) {
  const automations = [];
  for (const job of result?.jobs ?? []) {
    const message = job?.payload?.kind === "agentTurn" ? job.payload.message : undefined;
    // Heartbeats and plugin-managed jobs belong to the host, not to the role being shared.
    if (
      !message ||
      job.enabled === false ||
      (job.effectiveAgentId ?? job.agentId) !== agentId ||
      /^heartbeat-/.test(job.name ?? "") ||
      (/^[a-z0-9-]+:/.test(job.declarationKey ?? "") &&
        !job.declarationKey.startsWith(`template:${agentId}:`)) ||
      message.startsWith("__openclaw_")
    ) {
      continue;
    }
    const session =
      job.sessionTarget === `session:agent:${agentId}:main` ? "main" : job.sessionTarget;
    const { kind, expr, staggerMs, tz } = job.schedule ?? {};
    const schedule = kind === "cron" && typeof expr === "string" ? expr.trim() : "";
    const cron = hasFiveCronFields(schedule) ? schedule : schedule.replace(/^0\s+/, "");
    if (!hasFiveCronFields(cron)) {
      warnings.push(`Skipped “${job.name}” because templates don’t support its schedule.`);
      continue;
    }
    if (
      job.payload.skipIfScratchEmpty ||
      (job.payload.toolsAllow && !job.payload.toolsAllow.includes("*")) ||
      job.trigger ||
      job.pacing ||
      job.deleteAfterRun ||
      !["main", "isolated"].includes(session)
    ) {
      warnings.push(
        `Skipped “${job.name}” because a template can’t keep its run conditions, tool limits or chat.`,
      );
      continue;
    }
    if (
      job.activeHours ||
      job.idleOnly ||
      (staggerMs !== undefined && staggerMs !== (resolveDefaultCronStaggerMs(expr) ?? 0))
    ) {
      warnings.push(`Skipped “${job.name}” because a template can’t keep its timing restrictions.`);
      continue;
    }
    if (job.delivery && job.delivery.mode !== "none") {
      warnings.push(
        `Copied “${job.name}” without delivery. Choose where to send its results after adding the agent.`,
      );
    }
    automations.push({
      id: `routine-${automations.length + 1}`,
      name: job.name,
      enabled: true,
      schedule: { cron, timezone: tz?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone },
      session,
      message,
    });
  }
  return automations;
}

const draftByteLimit = 1_000_000;
const privateName =
  /^(?:\.|node_modules$|user\.md$|memory(?:\.md)?$|sessions?$|transcripts?$|credentials?$|auth-profiles\.json$|secrets?$)|\.jsonl$/i;

function localPath(value) {
  return (
    posix.isAbsolute(value) ||
    win32.isAbsolute(value) ||
    /^(?:~|\.{1,2})[/\\]/.test(value) ||
    /^file:/i.test(value)
  );
}

function pick(object, keys) {
  if (!object) {
    return undefined;
  }
  const entries = keys.filter((key) => object[key] !== undefined).map((key) => [key, object[key]]);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

function inputName(name) {
  return "${" + name.toUpperCase().replace(/[^A-Z0-9_]/g, "_") + "}";
}

async function copyTools(agentId, tools, warnings) {
  if (!tools) {
    return undefined;
  }
  const restrictions = {
    ...(tools.deny?.length ? { deny: tools.deny } : {}),
    ...(tools.fs?.workspaceOnly ? { fs: { workspaceOnly: true } } : {}),
  };
  const profile = tools.profile;
  const allow = tools.allow?.length ? tools.allow : undefined;
  const alsoAllow = profile && tools.alsoAllow?.length ? tools.alsoAllow : undefined;
  if (!profile && tools.alsoAllow?.length) {
    warnings.push("Skipped extra tools because this agent inherits its tool profile.");
  }
  const selected = allow ?? alsoAllow ?? [];
  const patterns = selected.filter((name) => name.includes("*"));
  if (!patterns.length && (!profile || allow || profile === "minimal")) {
    return { profile, allow, alsoAllow, ...restrictions };
  }
  const catalog = await cliJson([
    "gateway",
    "call",
    "tools.catalog",
    "--params",
    JSON.stringify({ agentId, includePlugins: false }),
    "--json",
  ]);
  if (!catalog.ok || catalog.value?.agentId !== agentId) {
    throw new Error("Couldn’t read the agent’s tool profile. Try creating the template again.");
  }
  const grants = new Set(selected.filter((name) => !name.includes("*")));
  for (const tool of catalog.value.groups.flatMap((group) => group.tools)) {
    const inProfile = !profile || profile === "full" || tool.defaultProfiles.includes(profile);
    const matched = patterns.some(
      (pattern) => /^[\w.*:-]+$/.test(pattern) && posix.matchesGlob(tool.id, pattern.toLowerCase()),
    );
    if (allow ? inProfile && matched : inProfile || matched) {
      grants.add(tool.id);
    }
  }
  if (!grants.size) {
    throw new Error("The tool profile has no portable tools. Check the agent’s tool settings.");
  }
  return { profile: allow ? profile : undefined, allow: [...grants], ...restrictions };
}

function copyConnection(name, server) {
  if (!TEMPLATE_ID_PATTERN.test(name)) {
    return `Skipped the ${name} connection because its name isn’t supported in templates.`;
  }
  const localWarning = `Skipped the ${name} connection because it needs settings from this computer.`;
  const toolFilter = {};
  for (const [field, names] of Object.entries(server.toolFilter ?? {})) {
    if (names.some((entry) => /[?[\]]/.test(entry))) {
      return `Skipped the ${name} connection because its tool filter isn’t supported in templates.`;
    }
    toolFilter[field] = [...new Set(names)];
  }
  const common = {
    toolFilter: server.toolFilter && toolFilter,
    timeout: server.requestTimeoutMs === undefined ? undefined : server.requestTimeoutMs / 1000,
    connectTimeout:
      server.connectionTimeoutMs === undefined ? undefined : server.connectionTimeoutMs / 1000,
  };
  if (server.command) {
    if (server.cwd || /[/\\]/.test(server.command) || localPath(server.command)) {
      return localWarning;
    }
    const interpreter = /^(?:node(?:js)?|bun|deno|ruby|perl|[bz]?sh)(?:\.exe)?$/i;
    const python = /^python(?:\d+(?:\.\d+)?)?(?:\.exe)?$/i;
    if (
      interpreter.test(server.command) ||
      (python.test(server.command) && server.args?.[0] !== "-m")
    ) {
      return localWarning;
    }
    const args = [];
    for (const [index, arg] of (server.args ?? []).entries()) {
      if (!arg || arg.trim() !== arg) {
        return `Skipped the ${name} connection because a command argument isn’t supported in templates.`;
      }
      const value =
        arg.startsWith("-") && arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : arg;
      const flag = value === arg ? server.args[index - 1] : arg.split("=")[0];
      if (
        localPath(value) ||
        (flag === "--config" && !URL.canParse(value) && /\.(?:json|ya?ml|toml)$/i.test(value))
      ) {
        return localWarning;
      }
      if (value === "__OPENCLAW_REDACTED__") {
        const field = /^--[a-z][\w-]*$/i.test(flag ?? "") ? flag.slice(2) : `ARG_${index + 1}`;
        args.push(arg.replace(value, inputName(name + "_" + field)));
      } else {
        args.push(arg);
      }
    }
    if (/^uvx?(?:\.exe)?$/i.test(server.command)) {
      return `Skipped the ${name} connection because its package version couldn’t be verified.`;
    }
    if (isTemplatePackageManagerArtifactPinned(server.command, args, "capture") === false) {
      return `Skipped the ${name} connection. Specify an exact package version to include it.`;
    }
    return {
      ...common,
      command: server.command,
      args,
      env: Object.fromEntries(Object.keys(server.env ?? {}).map((key) => [key, inputName(key)])),
    };
  }
  const url = URL.parse(server.url);
  if (
    !url ||
    url.search ||
    url.hash ||
    url.username ||
    url.password ||
    server.clientKey ||
    server.clientCert ||
    server.oauth?.identity === "per-requester"
  ) {
    return localWarning;
  }
  if (!isTemplateMcpEndpoint(url)) {
    return `Skipped the ${name} connection. Use HTTPS for connections to another computer.`;
  }
  const headerInputs = new Map();
  for (const header of Object.keys(server.headers ?? {})) {
    try {
      validateHeaderName(header);
    } catch {
      return `Skipped the ${name} connection. Fix the invalid HTTP header name to include it.`;
    }
    const key = header.toLowerCase();
    if (!headerInputs.has(key)) {
      headerInputs.set(key, header);
    }
  }
  return {
    ...common,
    url: url.href,
    transport: server.transport ?? "streamable-http",
    ...(headerInputs.size ? { headerInputs: [...headerInputs.values()] } : {}),
    ...(server.auth === "oauth" ? { auth: "oauth" } : {}),
  };
}

function decodeText(bytes, partial) {
  if (bytes.some((byte) => byte < 9 || (byte > 13 && byte < 32))) {
    return undefined;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes, {
      stream: partial,
    });
  } catch {
    return undefined;
  }
}

async function saveAgentDraft(
  workspace,
  draftId,
  { skills, plugins, automations, servers, settings, identity, warnings },
) {
  const root = await fsSafeRoot(workspace, { symlinks: "reject", hardlinks: "reject" });
  const files = [];
  const workspaceFiles = [];
  const bootstrapFiles = {};
  const bundled = [];
  let textBytes = 0;
  let skippedBinaryFiles = 0;

  async function copyText(path, kind) {
    await using file = await root.open(path).catch((error) => {
      if (kind === "bootstrap" && (error.code === "not-found" || error.code === "ENOENT")) {
        return null;
      }
      throw error;
    });
    if (!file) {
      return;
    }
    const bytes = await buffer(file.handle.createReadStream({ end: draftByteLimit }));
    const content = decodeText(bytes, bytes.length > draftByteLimit);
    if (content === undefined) {
      skippedBinaryFiles++;
      return;
    }
    textBytes += bytes.length;
    if (files.length >= 64 || content.length > 256_000 || textBytes > draftByteLimit) {
      throw new Error("The files exceed the size of a private template draft.");
    }
    const source = kind === "skill" || path === "BOOTSTRAP.md" ? path : "workspace/" + path;
    const executable = kind !== "bootstrap" && (file.stat.mode & 0o111) !== 0;
    files.push({ path: source, content, ...(executable ? { executable: true } : {}) });
    if (kind === "script") {
      workspaceFiles.push({ source, path });
    }
    if (kind === "bootstrap" && path !== "BOOTSTRAP.md") {
      bootstrapFiles[path] = { source };
    }
  }

  for (const file of PORTABLE_FILES) {
    await copyText(file, "bootstrap");
  }
  const folders = skills.workspace.map(({ path }) => path);
  if (await root.exists("scripts")) {
    folders.push("scripts");
  }
  for (const path of folders) {
    const isSkill = path !== "scripts";
    const start = files.length;
    for await (const entry of root.walk(path, {
      symlinkPolicy: "skip",
      maxDepth: 16,
      maxEntries: 4096,
      limitBehavior: "throw",
      entryFilter: ({ relativePath }) =>
        privateName.test(posix.basename(relativePath)) ? "skip-subtree" : "include",
    })) {
      if (entry.kind === "file") {
        await copyText(entry.relativePath, isSkill ? "skill" : "script");
      }
    }
    if (isSkill) {
      if (files.slice(start).some((file) => file.path === path + "/SKILL.md")) {
        bundled.push({ path });
      } else {
        for (const file of files.splice(start)) {
          textBytes -= Buffer.byteLength(file.content);
        }
        warnings.push(`Skipped ${path} because its instructions could not be copied.`);
      }
    }
  }
  const mcpServers = Object.create(null);
  for (const [name, server] of Object.entries(servers)) {
    if (
      server.enabled === false ||
      (server.codex?.agents && !server.codex.agents.includes(identity.id))
    ) {
      continue;
    }
    const connection = copyConnection(name, server);
    if (typeof connection === "string") {
      warnings.push(connection);
    } else {
      mcpServers[name] = connection;
    }
  }
  const ref = ({ ref, version }) => ({ ref, version });
  const slug = (/^[a-z]/.test(identity.id) ? identity.id : "agent-" + identity.id).slice(0, 64);
  const model = identity.model;
  const manifest = {
    schemaVersion: 1,
    agent: {
      id: slug,
      name: settings?.name ?? identity.identityName,
      ...pick(settings, ["description", "recommendedPrompts", "humanDelay"]),
      ...(typeof model === "string" &&
      /^[a-z0-9][a-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(model)
        ? { model }
        : {}),
      sandbox: pick(settings?.sandbox, ["mode", "scope", "workspaceAccess"]),
      groupChat: pick(settings?.groupChat, ["mentionPatterns"]),
      tools: await copyTools(identity.id, settings?.tools, warnings),
      ...(identity.identityEmoji ? { identity: { emoji: identity.identityEmoji } } : {}),
    },
    workspace: { bootstrapFiles, files: workspaceFiles },
    skills: [...bundled, ...skills.clawhub.map(ref)],
    plugins: plugins.clawhub.map(ref),
    mcpServers,
    automations,
  };
  const draft = {
    name: slug,
    version: "0.1.0",
    scope: null,
    avatar: await stageAvatar(root, identity.identityAvatarUrl, draftId),
    manifest: "---\n" + stringify(manifest).trimEnd() + "\n---\n",
    files,
    ...(skippedBinaryFiles ? { skippedBinaryFiles } : {}),
  };
  const content = JSON.stringify(draft) + "\n";
  if (Buffer.byteLength(content) > draftByteLimit) {
    throw new Error("The files exceed the size of a private template draft.");
  }
  await root.write(`.openclaw/template-drafts/${draftId}.json`, content, { mode: 0o600 });
  return { saved: true, files: files.length, skippedBinaryFiles };
}

const options = parseArgs(process.argv.slice(2));
const [draft, plugins, skillReport, source] = await Promise.all([
  requestDraft(options.workspace, options.draft),
  cliJson(["plugins", "inspect", "--all", "--json"]),
  cliJson([
    "gateway",
    "call",
    "skills.status",
    "--params",
    JSON.stringify({ agentId: options.agent }),
    "--json",
  ]),
  options.describe
    ? undefined
    : Promise.all([
        cliJson(["agents", "list", "--json"]),
        cliJson(["cron", "list", "--agent", options.agent, "--json"]),
        cliJson(["mcp", "list", "--json"]),
        cliJson(["config", "get", `agents.entries.${options.agent}`, "--json"]),
      ]),
]);
const warnings = [];
const report = skillReport.value;
const hasSkills =
  skillReport.ok &&
  Array.isArray(report?.skills) &&
  typeof report.workspaceDir === "string" &&
  resolve(report.workspaceDir) === resolve(options.workspace) &&
  (!report.agentId || report.agentId === options.agent);
if (!hasSkills) warnings.push("skills unavailable for this agent workspace");
if (!plugins.ok || !Array.isArray(plugins.value)) warnings.push("plugin inspection unavailable");
const dependencies = {
  skills: summarizeSkills(hasSkills ? report : undefined, options.workspace),
  plugins: summarizePlugins(plugins.ok && Array.isArray(plugins.value) ? plugins.value : []),
};
let result = { draftPath: draft.path, ...dependencies };
if (source) {
  const [roster, jobs, connections, settings] = source;
  const identity =
    roster.ok &&
    Array.isArray(roster.value) &&
    roster.value.find(
      (row) =>
        row?.id === options.agent &&
        typeof row.workspace === "string" &&
        resolve(row.workspace) === resolve(options.workspace),
    );
  if (!identity) throw new Error("Couldn't match this workspace to the selected agent.");
  if (dependencies.plugins.notPortable) {
    warnings.push("Skipped plugins without a confirmed ClawHub version.");
  }
  if (!jobs.ok) warnings.push("Automation settings could not be read.");
  if (!connections.ok) warnings.push("Connection settings could not be read.");
  if (!settings.ok) warnings.push("Agent-specific settings could not be read.");
  result = await saveAgentDraft(options.workspace, draft.draftId, {
    ...dependencies,
    identity,
    warnings,
    servers: connections.value ?? {},
    settings: settings.value,
    automations: summarizeAutomations(jobs.value, options.agent, warnings),
  });
}
process.stdout.write(
  `${JSON.stringify({ draftId: draft.draftId, ...result, ...(warnings.length ? { warnings } : {}) }, null, 1)}\n`,
);

import type { ConfigUiHint, ConfigUiHints } from "../shared/config-ui-hints-types.js";
import { isPluginOwnedChannelConfigPath } from "./channel-config-keys.js";
import { asSchemaObject, type ConfigJsonSchemaObject } from "./schema.shared.js";

const ROOT_TIER_PATHS = `
accessGroups acp agents approvals attachments auth bindings broadcast browser channels
cloudWorkers commands cron database desktop diagnostics discovery env gateway hooks logging mcp memory messages
meta models nodeHost plugins proxy repositoryBranchPrefix secrets security session skills storage surfaces talk telemetry timeouts tools transcripts
tts ui update wizard worktreeAcceleration worktreeMaxCount worktreeRoot
`
  .trim()
  .split(/\s+/);

const COMMON_TIER_PATHS = `
bindings commands messages session
acp.allowedAgents
agents.defaults.elevatedDefault agents.defaults.embeddedAgent.projectSettingsPolicy
agents.defaults.fastModeDefault
agents.defaults.imageModel.primary agents.defaults.model
agents.defaults.mediaModels agents.defaults.model.primary agents.defaults.modelPolicy.allow
agents.defaults.pdfModel.primary agents.defaults.sandbox.browser.enabled
agents.defaults.sandbox.docker.network agents.defaults.sandbox.mode
agents.defaults.sandbox.sessionToolsVisibility agents.defaults.sandbox.workspaceAccess
agents.defaults.skills agents.defaults.subagents.allowAgents agents.defaults.subagents.requireAgentId
agents.defaults.subagents.model agents.defaults.subagents.model.primary
agents.defaults.sandbox.ssh.workspaceRoot
agents.defaults.sandbox.workspaceRoot
agents.defaults.thinkingDefault agents.defaults.userTimezone agents.defaults.voiceModel.primary
agents.defaults.workspace agents.entries.*.groupChat.mentionPatterns
agents.entries.*.groupChat.unmentionedInbound agents.entries.*.identity
agents.entries.*.memory.search.enabled agents.entries.*.memory.search.provider
agents.entries.*.memory.search.rememberAcrossConversations agents.entries.*.memory.search.model
agents.entries.*.memory.search.remote.apiKey
agents.entries.*.model agents.entries.*.model.primary agents.entries.*.name
agents.entries.*.runtime.acp.agent agents.entries.*.runtime.type
agents.entries.*.sandbox.ssh.workspaceRoot agents.entries.*.sandbox.workspaceRoot
agents.entries.*.subagents.model agents.entries.*.subagents.model.primary agents.entries.*.workspace
agents.entries.*.tools.alsoAllow agents.entries.*.tools.deny
agents.entries.*.tools.github
agents.entries.*.tools.exec.applyPatch.workspaceOnly agents.entries.*.tools.exec.host
agents.entries.*.tools.exec.mode agents.entries.*.tools.exec.strictInlineEval
agents.entries.*.tools.exec.reviewer.model agents.entries.*.tools.exec.reviewer.model.primary
agents.entries.*.tools.fs.workspaceOnly agents.entries.*.tools.message
agents.entries.*.tools.profile agents.entries.*.tools.sandbox.tools.alsoAllow
agents.entries.*.tools.sandbox.tools.deny
agents.entries.*.tts.auto
agents.entries.*.tts.modelOverrides agents.entries.*.tts.persona
agents.entries.*.tts.personas.*.providers.*.apiKey agents.entries.*.tts.provider
agents.entries.*.tts.providers.*.apiKey
auth.profiles.*.mode auth.profiles.*.provider
browser.allowSystemProfileImport browser.defaultProfile browser.enabled browser.evaluateEnabled
browser.ssrfPolicy.allowedHostnames browser.ssrfPolicy.dangerouslyAllowPrivateNetwork
channels.*.allowFrom channels.*.contextVisibility channels.*.dmPolicy channels.*.enabled
channels.*.groupAllowFrom channels.*.groupPolicy channels.*.requireMention
channels.*.accessToken channels.*.apiKey channels.*.appPassword channels.*.appToken
channels.*.botToken channels.*.clientSecret channels.*.dmAllowlist channels.*.model
channels.*.password channels.*.port channels.*.refreshToken channels.*.secret
channels.*.token channels.*.webhookSecret channels.*.workspace
channels.*.accounts.*.allowFrom channels.*.accounts.*.dmPolicy channels.*.accounts.*.enabled
channels.*.accounts.*.groupAllowFrom channels.*.accounts.*.groupPolicy
channels.*.accounts.*.requireMention channels.*.accounts.*.accessToken
channels.*.accounts.*.apiKey channels.*.accounts.*.appPassword
channels.*.accounts.*.appToken channels.*.accounts.*.botToken
channels.*.accounts.*.clientSecret channels.*.accounts.*.dmAllowlist
channels.*.accounts.*.model channels.*.accounts.*.password channels.*.accounts.*.port
channels.*.accounts.*.refreshToken channels.*.accounts.*.secret channels.*.accounts.*.token
channels.*.accounts.*.webhookSecret channels.*.accounts.*.workspace
channels.defaults.contextVisibility
channels.clickclack.accounts.*.discussions.workspace channels.clickclack.discussions.workspace
channels.defaults.groupPolicy channels.discord.dm.enabled channels.discord.guilds.*.channels.*.enabled
channels.discord.guilds.*.channels.*.requireMention channels.discord.guilds.*.channels.*.roles
channels.discord.guilds.*.channels.*.users channels.discord.guilds.*.requireMention
channels.discord.guilds.*.roles channels.discord.guilds.*.users channels.discord.token
channels.discord.voice.allowedChannels channels.discord.voice.realtime.toolPolicy
channels.discord.activities.clientSecret channels.discord.pluralkit.token
channels.discord.voice.model channels.discord.voice.realtime.model
channels.discord.voice.tts.personas.*.providers.*.apiKey
channels.discord.voice.tts.providers.*.apiKey
channels.discord.accounts.*.activities.clientSecret channels.discord.accounts.*.pluralkit.token
channels.discord.accounts.*.voice.model channels.discord.accounts.*.voice.realtime.model
channels.discord.accounts.*.voice.tts.personas.*.providers.*.apiKey
channels.discord.accounts.*.voice.tts.providers.*.apiKey
channels.googlechat.audience channels.googlechat.audienceType channels.googlechat.dm.enabled
channels.googlechat.groups.*.enabled channels.googlechat.groups.*.users
channels.googlechat.requireMention channels.googlechat.serviceAccount
channels.googlechat.serviceAccountFile channels.googlechat.accounts.*.serviceAccount
channels.imessage.attachmentRoots channels.imessage.cliPath
channels.imessage.groups.*.requireMention channels.imessage.remoteAttachmentRoots
channels.imessage.service channels.irc.channels channels.irc.groups.*.allowFrom
channels.irc.groups.*.enabled channels.irc.groups.*.requireMention channels.irc.host
channels.irc.nick channels.irc.nickserv.password channels.irc.password channels.irc.port
channels.irc.tls channels.irc.accounts.*.nickserv.password channels.irc.accounts.*.port
channels.msteams.appId channels.msteams.appPassword channels.msteams.requireMention
channels.msteams.tenantId channels.msteams.legacyWebhook.port channels.qqbot.stt.apiKey
channels.qqbot.stt.model channels.signal.account channels.signal.cliPath
channels.signal.groups.*.requireMention channels.slack.appToken channels.slack.botToken
channels.slack.channels.*.enabled channels.slack.channels.*.requireMention
channels.slack.channels.*.users channels.slack.dm.enabled channels.slack.relay.authToken
channels.slack.requireMention channels.slack.signingSecret channels.slack.userTokenReadOnly
channels.slack.accounts.*.relay.authToken channels.slack.accounts.*.signingSecret
channels.sms.accounts.*.authToken channels.sms.authToken
channels.telegram.botToken channels.telegram.direct.*.allowFrom channels.telegram.direct.*.dmPolicy
channels.telegram.direct.*.enabled channels.telegram.groups.*.allowFrom
channels.telegram.groups.*.enabled channels.telegram.groups.*.groupPolicy
channels.telegram.groups.*.requireMention channels.telegram.groups.*.topics.*.allowFrom
channels.telegram.groups.*.topics.*.enabled channels.telegram.groups.*.topics.*.groupPolicy
channels.telegram.groups.*.topics.*.requireMention channels.telegram.webhookSecret
channels.telegram.accounts.*.direct.*.dmPolicy
channels.telegram.accounts.*.direct.*.topics.*.groupPolicy
channels.telegram.accounts.*.groups.*.groupPolicy
channels.telegram.accounts.*.groups.*.topics.*.groupPolicy
channels.telegram.direct.*.topics.*.groupPolicy
channels.whatsapp.groups.*.requireMention channels.whatsapp.selfChatMode
cron.enabled env.vars gateway.auth.mode gateway.auth.password gateway.auth.token
gateway.cliAgents.enabled gateway.uploads.enabled
gateway.auth.trustedProxy.allowUsers gateway.auth.trustedProxy.userHeader gateway.bind
gateway.controlUi.allowedOrigins gateway.http.endpoints.chatCompletions.images.urlAllowlist
gateway.http.endpoints.responses.files.urlAllowlist
gateway.http.endpoints.responses.images.urlAllowlist gateway.mode gateway.nodes.allowSkills
gateway.nodes.pairing.autoApproveCidrs gateway.nodes.pairing.autoApproveLocal gateway.nodes.pluginTools.enabled gateway.port
gateway.remote.password gateway.remote.sshTarget gateway.remote.tlsFingerprint
gateway.remote.token gateway.remote.transport gateway.remote.url gateway.tailscale.mode
gateway.trustedProxies hooks.allowedAgentIds hooks.enabled hooks.gmail.account hooks.gmail.label
hooks.gmail.pushToken hooks.gmail.subscription hooks.gmail.topic
hooks.gmail.model hooks.gmail.serve.port hooks.internal.entries.*.enabled
hooks.mappings.*.agentId hooks.mappings.*.model hooks.token
logging.audit.messages
mcp.apps.enabled mcp.servers.*.args mcp.servers.*.auth mcp.servers.*.command
mcp.servers.*.cwd mcp.servers.*.enabled mcp.servers.*.env mcp.servers.*.headers
mcp.servers.*.oauth.authProfileId mcp.servers.*.transport mcp.servers.*.url
memory.search.enabled memory.search.model memory.search.provider memory.search.rememberAcrossConversations
memory.search.remote.apiKey
memory.search.sources models.providers.*.api models.providers.*.apiKey
models.providers.*.auth models.providers.*.baseUrl models.providers.*.models.*.id
models.providers.*.request.auth.token
nodeHost.browserProxy.allowProfiles nodeHost.mcp.servers.*.args
nodeHost.mcp.servers.*.command nodeHost.mcp.servers.*.env
nodeHost.mcp.servers.*.headers nodeHost.mcp.servers.*.transport
nodeHost.mcp.servers.*.url plugins.allow plugins.entries.*.apiKey
plugins.entries.*.config plugins.entries.*.enabled plugins.entries.*.env
plugins.slots.contextEngine plugins.slots.memory secrets.providers.*.command
secrets.providers.*.path secrets.providers.*.source skills.allowBundled
skills.entries.*.apiKey skills.entries.*.config skills.entries.*.enabled
skills.entries.*.env skills.install.allowUploadedArchives skills.install.nodeManager
skills.load.allowSymlinkTargets skills.load.extraDirs
talk.provider talk.providers.*.apiKey
talk.realtime.brain talk.realtime.mode talk.realtime.provider
talk.realtime.model talk.realtime.providers.*.apiKey talk.realtime.speakerVoice talk.speechLocale
tools.alsoAllow tools.deny tools.exec
tools.github
tools.fs tools.media.audio tools.media.image tools.media.video tools.message
tools.exec.reviewer.model.primary tools.media.models.*.model
tools.media.models.*.request.auth.token tools.profile tools.sessions
tools.loopDetection.enabled tools.swarm tools.swarm.enabled
tools.swarm.maxConcurrent tools.swarm.maxChildrenPerGroup tools.swarm.maxTotalPerGroup
tools.swarm.waitTimeoutSecondsMax tools.swarm.defaultAgentId
tools.web transcripts.enabled
tts.auto tts.persona tts.personas.*.providers.*.apiKey tts.provider
tts.providers.* tts.providers.*.apiKey
ui.prefs.accent ui.prefs.chatFollowUpMode
ui.prefs.chatPersistCommentary ui.prefs.chatSendShortcut ui.prefs.chatShowThinking
ui.prefs.chatShowToolCalls ui.prefs.locale
ui.prefs.theme ui.prefs.themeMode update.auto.enabled update.channel
wizard.accessMode wizard.appRecommendations
`
  .trim()
  .split(/\s+/);

const ADVANCED_TUNING_PATHS = new Set([
  "agents.entries.*.tools.github.allowInSandbox",
  "agents.entries.*.tools.github.app",
  "session.maintenance.preserveRecent",
  "session.maintenance.trajectoryArchiveGuard",
  "session.transcriptStorage",
  "gateway.nodes.ssh",
  "tools.github.app",
  "tools.sessions.allowThreadTargets",
]);

function splitPath(path: string): string[] {
  if (!path.includes("[") && !path.startsWith(".") && !path.endsWith(".") && !path.includes("..")) {
    return path ? path.split(".") : [];
  }
  return path
    .replace(/\[(\*|\d*)\]/g, (_match, segment: string) => `.${segment || "*"}`)
    .replace(/^\.+|\.+$/g, "")
    .split(".")
    .filter(Boolean);
}

type HintRule = { parts: string[]; hint: ConfigUiHint; wildcardCount: number; order: number };
type TierRule = { parts: string[]; advanced: boolean; wildcardCount: number; order: number };

function resolveSchemaRootFilter(schema: Record<string, unknown>): ReadonlySet<string> | undefined {
  const root = asSchemaObject(schema);
  if (!root || !root.properties) {
    return undefined;
  }
  if (
    (root.additionalProperties && typeof root.additionalProperties === "object") ||
    root.items ||
    root.anyOf ||
    root.oneOf ||
    root.allOf
  ) {
    return undefined;
  }
  return new Set(Object.keys(root.properties));
}

function createTierAndHintMatcher(
  hints: ConfigUiHints,
  allowedRoots?: ReadonlySet<string>,
): {
  matchHint: (path: string) => ConfigUiHint | undefined;
  matchTier: (path: string) => boolean | undefined;
  addGeneratedTiers: (entries: ReadonlyArray<readonly [string, boolean]>) => void;
} {
  const exactHint = new Map<string, ConfigUiHint>();
  const hintWildcards = new Map<string, HintRule[]>();
  const exactTier = new Map<string, boolean>();
  const tierWildcards = new Map<string, TierRule[]>();
  const authoredKeyOrder = new Map<string, number>();
  let entryOrder = 0;

  for (const [hintPath, hint] of Object.entries(hints)) {
    const order = entryOrder++;
    authoredKeyOrder.set(hintPath, order);
    const parts = splitPath(hintPath);
    if (parts.length === 0) {
      continue;
    }
    const rootSegment = parts[0]!;
    if (allowedRoots && rootSegment !== "*" && !allowedRoots.has(rootSegment)) {
      continue;
    }
    const firstWildcard = parts.indexOf("*");
    const hasTier = typeof hint.advanced === "boolean";
    if (firstWildcard === -1) {
      const canonical = parts.join(".");
      exactHint.set(canonical, hint);
      if (hasTier) {
        exactTier.set(canonical, hint.advanced!);
      }
      continue;
    }
    let wildcardCount = 1;
    for (let i = firstWildcard + 1; i < parts.length; i += 1) {
      if (parts[i] === "*") {
        wildcardCount += 1;
      }
    }
    const prefix = parts.slice(0, firstWildcard).join(".");
    const key = `${parts.length}:${prefix}`;
    const hintBucket = hintWildcards.get(key);
    const hintRule: HintRule = { parts, hint, wildcardCount, order };
    if (hintBucket) {
      hintBucket.push(hintRule);
    } else {
      hintWildcards.set(key, [hintRule]);
    }
    if (hasTier) {
      const tierBucket = tierWildcards.get(key);
      const tierRule: TierRule = {
        parts,
        advanced: hint.advanced!,
        wildcardCount,
        order,
      };
      if (tierBucket) {
        tierBucket.push(tierRule);
      } else {
        tierWildcards.set(key, [tierRule]);
      }
    }
  }
  const sortRule = (
    left: { wildcardCount: number; order: number },
    right: { wildcardCount: number; order: number },
  ) => left.wildcardCount - right.wildcardCount || left.order - right.order;
  for (const bucket of hintWildcards.values()) {
    bucket.sort(sortRule);
  }
  for (const bucket of tierWildcards.values()) {
    bucket.sort(sortRule);
  }

  const lookupWildcard = <T extends { parts: string[]; wildcardCount: number; order: number }>(
    wildcards: Map<string, T[]>,
    parts: readonly string[],
  ): T | undefined => {
    if (wildcards.size === 0) {
      return undefined;
    }
    let best: T | undefined;
    let prefix = parts.slice(0, -1).join(".");
    for (;;) {
      const bucket = wildcards.get(`${parts.length}:${prefix}`);
      if (bucket) {
        for (const rule of bucket) {
          let matches = true;
          for (let i = 0; i < rule.parts.length; i += 1) {
            const segment = rule.parts[i];
            if (segment !== "*" && segment !== parts[i]) {
              matches = false;
              break;
            }
          }
          if (matches) {
            if (
              !best ||
              rule.wildcardCount < best.wildcardCount ||
              (rule.wildcardCount === best.wildcardCount && rule.order < best.order)
            ) {
              best = rule;
            }
            break;
          }
        }
      }
      if (!prefix) {
        break;
      }
      const lastDot = prefix.lastIndexOf(".");
      prefix = lastDot === -1 ? "" : prefix.slice(0, lastDot);
    }
    return best;
  };

  return {
    matchHint: (path) => {
      const canonical = exactHint.get(path);
      if (canonical !== undefined) {
        return canonical;
      }
      const parts = splitPath(path);
      const direct = exactHint.get(parts.join("."));
      if (direct !== undefined) {
        return direct;
      }
      return lookupWildcard(hintWildcards, parts)?.hint;
    },
    matchTier: (path) => {
      const canonical = exactTier.get(path);
      if (canonical !== undefined) {
        return canonical;
      }
      const parts = splitPath(path);
      const direct = exactTier.get(parts.join("."));
      if (direct !== undefined) {
        return direct;
      }
      return lookupWildcard(tierWildcards, parts)?.advanced;
    },
    addGeneratedTiers: (entries) => {
      if (entries.length === 0) {
        return;
      }
      const dirtyBuckets = new Set<TierRule[]>();
      for (const [path, advanced] of entries) {
        const parts = splitPath(path);
        if (parts.length === 0) {
          continue;
        }
        const rootSegment = parts[0]!;
        if (allowedRoots && rootSegment !== "*" && !allowedRoots.has(rootSegment)) {
          continue;
        }
        const firstWildcard = parts.indexOf("*");
        if (firstWildcard === -1) {
          exactTier.set(parts.join("."), advanced);
          continue;
        }
        let wildcardCount = 1;
        for (let i = firstWildcard + 1; i < parts.length; i += 1) {
          if (parts[i] === "*") {
            wildcardCount += 1;
          }
        }
        const prefix = parts.slice(0, firstWildcard).join(".");
        const key = `${parts.length}:${prefix}`;
        let bucket = tierWildcards.get(key);
        if (!bucket) {
          bucket = [];
          tierWildcards.set(key, bucket);
        }
        const order = authoredKeyOrder.get(path) ?? entryOrder++;
        authoredKeyOrder.set(path, order);
        bucket.push({ parts, advanced, wildcardCount, order });
        dirtyBuckets.add(bucket);
      }
      for (const bucket of dirtyBuckets) {
        bucket.sort(sortRule);
      }
    },
  };
}

function isNumericSchema(schema: ConfigJsonSchemaObject): boolean {
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  return types.includes("number") || types.includes("integer");
}

function mergeTierHint(
  hints: ConfigUiHints,
  path: string,
  advanced: boolean,
  inherited?: ConfigUiHint,
): void {
  const current = hints[path];
  if (current?.advanced !== advanced) {
    hints[path] = { ...(current ?? inherited), advanced };
  }
}

function visitSchemaNodes<T>(
  schema: unknown,
  initialState: T,
  visit: (node: ConfigJsonSchemaObject, path: string, state: T) => T,
): void {
  const visited = new WeakMap<object, string | Set<string>>();
  const walk = (value: unknown, path: string, state: T): void => {
    const node = asSchemaObject(value);
    if (!node) {
      return;
    }
    const previousPaths = visited.get(node);
    if (previousPaths !== undefined) {
      if (typeof previousPaths === "string") {
        if (previousPaths === path) {
          return;
        }
        visited.set(node, new Set([previousPaths, path]));
      } else {
        if (previousPaths.has(path)) {
          return;
        }
        previousPaths.add(path);
      }
    } else {
      visited.set(node, path);
    }
    const nextState = visit(node, path, state);
    if (node.properties) {
      for (const [key, child] of Object.entries(node.properties)) {
        walk(child, path ? `${path}.${key}` : key, nextState);
      }
    }
    if (node.additionalProperties && typeof node.additionalProperties === "object") {
      walk(node.additionalProperties, path ? `${path}.*` : "*", nextState);
    }
    if (node.items) {
      const itemPath = path ? `${path}.*` : "*";
      if (Array.isArray(node.items)) {
        for (const item of node.items) {
          walk(item, itemPath, nextState);
        }
      } else {
        walk(node.items, itemPath, nextState);
      }
    }
    if (node.anyOf) {
      for (const branch of node.anyOf) {
        walk(branch, path, nextState);
      }
    }
    if (node.oneOf) {
      for (const branch of node.oneOf) {
        walk(branch, path, nextState);
      }
    }
    if (node.allOf) {
      for (const branch of node.allOf) {
        walk(branch, path, nextState);
      }
    }
  };
  walk(schema, "", initialState);
}

export function applyConfigTierHints(
  hints: ConfigUiHints,
  options?: { includePluginOwnedChannels?: boolean },
): ConfigUiHints {
  const next = { ...hints };
  for (const path of ROOT_TIER_PATHS) {
    mergeTierHint(next, path, true);
  }
  for (const path of COMMON_TIER_PATHS) {
    if (!options?.includePluginOwnedChannels && isPluginOwnedChannelConfigPath(path)) {
      continue;
    }
    mergeTierHint(next, path, false);
  }
  for (const path of ADVANCED_TUNING_PATHS) {
    mergeTierHint(next, path, true);
  }
  return next;
}

export function applyResolvedConfigTierHints(
  schema: Record<string, unknown>,
  hints: ConfigUiHints,
): ConfigUiHints {
  const next = { ...hints };
  const matcher = createTierAndHintMatcher(hints, resolveSchemaRootFilter(schema));
  const generatedTiers: Array<readonly [string, boolean]> = [];
  visitSchemaNodes(schema, undefined, (node, path) => {
    if (path && isNumericSchema(node)) {
      const lastDot = path.lastIndexOf(".");
      const leaf = lastDot === -1 ? path : path.slice(lastDot + 1);
      if (leaf !== "port" && matcher.matchTier(path) === undefined) {
        mergeTierHint(next, path, true, matcher.matchHint(path));
        generatedTiers.push([path, true]);
      }
    }
    return undefined;
  });
  matcher.addGeneratedTiers(generatedTiers);

  visitSchemaNodes(schema, true, (_node, path, inheritedTier) => {
    const advanced = path ? (matcher.matchTier(path) ?? inheritedTier) : inheritedTier;
    if (path) {
      mergeTierHint(next, path, advanced, matcher.matchHint(path));
    }
    return advanced;
  });
  return next;
}

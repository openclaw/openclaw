import { REDACTED_SENTINEL } from "../config/redact-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { AgentToolsConfig, ToolsConfig } from "../config/types.tools.js";
import { isTemplatesEnabled } from "../templates/availability.js";

function publicUrlOrigin(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  try {
    const { origin } = new URL(value);
    return origin === "null" ? REDACTED_SENTINEL : origin;
  } catch {
    return REDACTED_SENTINEL;
  }
}

function publicToolPolicy(tools: AgentToolsConfig | ToolsConfig | undefined) {
  return tools
    ? {
        profile: tools.profile,
        allow: tools.allow,
        alsoAllow: tools.alsoAllow,
        deny: tools.deny,
        swarm: tools.swarm,
        exec: tools.exec
          ? {
              host: tools.exec.host,
              mode: tools.exec.mode,
              security: tools.exec.security,
              ask: tools.exec.ask,
              node: tools.exec.node,
            }
          : undefined,
      }
    : undefined;
}

export function projectPublicConfig(config: OpenClawConfig): Record<string, unknown> {
  const defaults = config.agents?.defaults;
  const azureWebIQEnabled = config.tools?.web?.search?.azureWebIQ?.enabled;
  return {
    ui: { seamColor: config.ui?.seamColor, prefs: config.ui?.prefs },
    session: { mainKey: config.session?.mainKey, scope: config.session?.scope },
    gateway: {
      publicOrigin: publicUrlOrigin(config.gateway?.publicOrigin),
      controlUi: {
        basePath: config.gateway?.controlUi?.basePath,
        automaticallyFetchFavicons: config.gateway?.controlUi?.automaticallyFetchFavicons,
        experimental: {
          templates: isTemplatesEnabled(config),
          chatBubbles: config.gateway?.controlUi?.experimental?.chatBubbles,
          audioRecordings: config.gateway?.controlUi?.experimental?.audioRecordings,
          composerPredictions: {
            enabled: config.gateway?.controlUi?.experimental?.composerPredictions?.enabled,
          },
        },
      },
      openclawId: { enabled: config.gateway?.openclawId?.enabled },
      roles: {
        definitions: Object.fromEntries(
          Object.entries(config.gateway?.roles?.definitions ?? {}).map(([name, role]) => [
            name,
            { scopes: role.scopes, agents: role.agents },
          ]),
        ),
      },
    },
    messages: { queue: config.messages?.queue },
    desktop: { host: { enabled: config.desktop?.host?.enabled } },
    cloudWorkers: { desktop: config.cloudWorkers?.desktop },
    tts: config.tts ? { maxTextLength: config.tts.maxTextLength } : null,
    tools: {
      ...publicToolPolicy(config.tools),
      web: {
        search: {
          enabled: config.tools?.web?.search?.enabled,
          provider: config.tools?.web?.search?.provider,
          ...(typeof azureWebIQEnabled === "boolean"
            ? { azureWebIQ: { enabled: azureWebIQEnabled } }
            : {}),
        },
      },
    },
    agents: {
      ownership: config.agents?.ownership,
      defaults: defaults
        ? {
            workspace: defaults.workspace,
            model: defaults.model,
            utilityModel: defaults.utilityModel,
            skills: defaults.skills,
            thinkingDefault: defaults.thinkingDefault,
            fastModeDefault: defaults.fastModeDefault,
            verboseDefault: defaults.verboseDefault,
            experimental: {
              decisionAssistance: defaults.experimental?.decisionAssistance,
              usageRankedToolIndex: defaults.experimental?.usageRankedToolIndex,
            },
            subagents: { model: defaults.subagents?.model },
            systemAgent: { agentId: defaults.systemAgent?.agentId },
            models: Object.fromEntries(
              Object.entries(defaults.models ?? {}).map(([ref, entry]) => [
                ref,
                { alias: entry?.alias },
              ]),
            ),
          }
        : undefined,
      entries: Object.fromEntries(
        Object.entries(config.agents?.entries ?? {}).map(([id, agent]) => [
          id,
          {
            name: agent.name,
            workspace: agent.workspace,
            model: agent.model,
            utilityModel: agent.utilityModel,
            skills: agent.skills,
            thinkingDefault: agent.thinkingDefault,
            fastModeDefault: agent.fastModeDefault,
            subagents: { model: agent.subagents?.model },
            tools: publicToolPolicy(agent.tools),
          },
        ]),
      ),
    },
    models: {
      providers: Object.fromEntries(
        Object.entries(config.models?.providers ?? {}).map(([id, provider]) => [
          id,
          {
            auth: provider.auth,
            apiKey: provider.apiKey == null ? undefined : REDACTED_SENTINEL,
          },
        ]),
      ),
    },
    mcp: {
      servers: Object.fromEntries(
        Object.entries(config.mcp?.servers ?? {}).map(([name, server]) => [
          name,
          {
            enabled: server.enabled,
            command: server.command,
            url: publicUrlOrigin(server.url),
            transport: server.transport,
            auth: server.auth,
            oauth: server.oauth
              ? { authProfileId: server.oauth.authProfileId, identity: server.oauth.identity }
              : undefined,
            toolFilter: Boolean(server.toolFilter),
            supportsParallelToolCalls: server.supportsParallelToolCalls,
            sslVerify: server.sslVerify,
            clientCert: Boolean(server.clientCert),
            clientKey: Boolean(server.clientKey),
          },
        ]),
      ),
    },
    plugins: {
      enabled: config.plugins?.enabled,
      allow: config.plugins?.allow,
      deny: config.plugins?.deny,
      slots: config.plugins?.slots,
      entries: Object.fromEntries(
        Object.entries(config.plugins?.entries ?? {}).map(([id, entry]) => [
          id,
          { enabled: entry?.enabled },
        ]),
      ),
    },
  };
}

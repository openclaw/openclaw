import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
import { formatNodeSecurityWarning } from "../../node-version.mjs";
import { resolveChannelAccount, resolvePluginDmPolicy } from "../channels/account-resolution.js";
import { resolveChannelDefaultAccountId } from "../channels/plugins/helpers.js";
import type { ChannelSecurityDmPolicy } from "../channels/plugins/types.core.js";
import type { AnyChannelPlugin } from "../channels/plugins/types.plugin.js";
import type { AgentElevatedAllowFromConfig, OpenClawConfig } from "../config/config.js";
import { parseExplicitElevatedAllowEntry } from "../config/elevated-allow-from.js";
import type { SecurityAuditFinding } from "./audit.types.js";

export function collectNodeRuntimeSecurityFindings(): SecurityAuditFinding[] {
  const nodeSecurityWarning = process.versions.bun
    ? null
    : formatNodeSecurityWarning(process.versions.node);
  if (nodeSecurityWarning) {
    return [
      {
        checkId: "runtime.node_security_patch",
        severity: "warn",
        title: "Audit process Node.js is below the recommended security patch level",
        detail: `Audit process runtime: ${nodeSecurityWarning}`,
        remediation:
          "Upgrade the Node.js runtime used to run this audit to the recommended security patch level or a newer supported release. The Gateway may use a different runtime; upgrade that runtime separately and restart the Gateway if needed.",
      },
    ];
  }
  return [];
}

export async function collectElevatedFindings({
  cfg,
  plugins,
  setupEnv,
}: {
  cfg: OpenClawConfig;
  plugins: AnyChannelPlugin[];
  setupEnv?: NodeJS.ProcessEnv;
}): Promise<SecurityAuditFinding[]> {
  const findings: SecurityAuditFinding[] = [];
  if (cfg.tools?.elevated?.enabled === false) {
    return findings;
  }

  type Classifier = NonNullable<ChannelSecurityDmPolicy["classifyEntryAuthentication"]>;
  const classifiersByProvider = new Map<string, Classifier[]>();
  async function getClassifiers(provider: string): Promise<Classifier[]> {
    const cached = classifiersByProvider.get(provider);
    if (cached) {
      return cached;
    }
    const classifiers: Classifier[] = [];
    classifiersByProvider.set(provider, classifiers);
    const plugin =
      plugins.find((candidate) => candidate.id === provider) ??
      (setupEnv &&
        (await import("../channels/plugins/bundled.js")).getBundledChannelSetupPlugin(
          provider,
          setupEnv,
        ));
    if (!plugin?.security?.resolveDmPolicy && !plugin?.security?.resolveDmPolicyAsync) {
      return classifiers;
    }
    const accountIds = plugin.config.listAccountIds(cfg);
    const defaultAccountId = resolveChannelDefaultAccountId({ plugin, cfg, accountIds });
    for (const accountId of new Set([defaultAccountId, ...accountIds])) {
      try {
        const account = await resolveChannelAccount({ plugin, cfg, accountId });
        const dmPolicy = await resolvePluginDmPolicy({ plugin, cfg, accountId, account });
        if (dmPolicy?.classifyEntryAuthentication) {
          classifiers.push(dmPolicy.classifyEntryAuthentication);
        }
      } catch {
        continue;
      }
    }
    return classifiers;
  }

  async function scan(allowFrom: AgentElevatedAllowFromConfig | undefined, agentId?: string) {
    for (const [provider, list] of Object.entries(allowFrom ?? {})) {
      const globalPath = `tools.elevated.allowFrom.${provider}`;
      const path = agentId === undefined ? globalPath : `agents.entries.${agentId}.${globalPath}`;
      const normalized = normalizeStringEntries(Array.isArray(list) ? list : []);
      if (agentId === undefined && normalized.includes("*")) {
        findings.push({
          checkId: `${path}.wildcard`,
          severity: "critical",
          title: "Elevated exec allowlist contains wildcard",
          detail: `${path} includes "*" which effectively approves everyone on that channel for elevated mode.`,
        });
      } else if (agentId === undefined && normalized.length > 25) {
        findings.push({
          checkId: `${path}.large`,
          severity: "warn",
          title: "Elevated exec allowlist is large",
          detail: `${path} has ${normalized.length} entries; consider tightening elevated access.`,
        });
      }
      const mutableEntries: string[] = [];
      let classifiers: Classifier[] | undefined;
      for (const entry of normalized) {
        if (entry === "*") {
          continue;
        }
        const parsed = parseExplicitElevatedAllowEntry(entry);
        if (parsed?.mutable) {
          mutableEntries.push(entry);
        } else if (parsed?.field !== "e164") {
          classifiers ??= await getClassifiers(provider);
          if (classifiers.some((classify) => classify(parsed?.value ?? entry) === "mutable")) {
            mutableEntries.push(entry);
          }
        }
      }
      if (mutableEntries.length > 0) {
        findings.push({
          checkId: `${path}.mutable_entries`,
          severity: "warn",
          title: "Elevated exec allowlist uses mutable sender identities",
          detail:
            `${path} matches sender-controlled identities: ${mutableEntries.map((entry) => JSON.stringify(entry)).join(", ")}.` +
            (agentId === undefined
              ? ""
              : " This per-agent list only narrows access: senders must also pass the global elevated allowlist gate."),
          remediation: `Replace these entries in ${path} with stable sender IDs.`,
        });
      }
    }
  }

  await scan(cfg.tools?.elevated?.allowFrom);
  for (const [agentId, agent] of Object.entries(cfg.agents?.entries ?? {})) {
    await scan(agent.tools?.elevated?.allowFrom, agentId);
  }
  return findings;
}

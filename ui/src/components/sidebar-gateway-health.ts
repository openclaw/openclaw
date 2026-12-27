import type { SystemInfoResult } from "@openclaw/gateway-protocol";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  formatNodeSecurityWarning,
  parseNodeReleaseVersion,
  readNodeSecurityWarning,
} from "../../../node-version.mjs";
import type { ApplicationGatewaySnapshot } from "../app/gateway.ts";
import { hasOperatorAdminAccess } from "../app/operator-access.ts";
import type { SidebarAttentionStoreSources } from "../app/sidebar-attention-store.ts";
import { t } from "../i18n/index.ts";
import { channelHealthAccounts, channelHealthIssue } from "../lib/channel-health.ts";
import { formatResourceBytes } from "../lib/format.ts";
import { isGatewayAvailable } from "../lib/gateway-availability.ts";
import { canCallGatewayMethod } from "../lib/gateway-methods.ts";
import { readSessionMethodAccess } from "../lib/session-method-access.ts";
import { readSystemInfo, SYSTEM_INFO_POLL_INTERVAL_MS } from "../lib/system-info.ts";
import { resolveUiRequestTimeoutMs } from "../lib/ui-timeouts.ts";
import type { SidebarAttentionItem } from "./sidebar-attention-entries.ts";

const MINUTE = 60_000;
const GIB = 1024 ** 3;

export function canOpenGatewayHealthChat(snapshot: ApplicationGatewaySnapshot): boolean {
  const auth = snapshot.hello?.auth;
  if (!auth?.scopes) {
    return false;
  }
  return (
    hasOperatorAdminAccess(auth) &&
    isGatewayAvailable(snapshot) &&
    readSessionMethodAccess(snapshot, { method: "sessions.create", sessionScope: true }).allowed &&
    canCallGatewayMethod(snapshot, "chat.send", "operator.sessions.write")
  );
}

type ChannelIssue = NonNullable<ReturnType<typeof channelHealthIssue>>;
type HealthBinding = {
  hello: ApplicationGatewaySnapshot["hello"];
  controller: AbortController;
  nextSystemRead: number;
  nextHealthRead: number;
  latestHealth: number;
};

type ChannelIssues = Map<string, { channel: string; kind: ChannelIssue }>;
function channelIssues(channels: Record<string, unknown>, previous: ChannelIssues) {
  const issues = new Map<string, { channel: string; kind: ChannelIssue }>();
  for (const [id, channel] of Object.entries(channels)) {
    if (!/^[a-z][a-z0-9_-]{0,39}$/iu.test(id)) {
      continue;
    }
    const accounts = isRecord(channel) ? channelHealthAccounts(channel) : [];
    if (!accounts.length || accounts.some((a) => isRecord(a.probe) && a.probe.timedOut === true)) {
      for (const [key, issue] of previous) {
        if (key.endsWith(":" + id)) {
          issues.set(key, issue);
        }
      }
    }
    for (const account of accounts) {
      const kind = channelHealthIssue(account);
      if (kind) {
        issues.set(kind + ":" + id, { channel: id.charAt(0).toUpperCase() + id.slice(1), kind });
      }
    }
  }
  return issues;
}

export class SidebarGatewayHealth {
  #binding?: HealthBinding;
  #node?: { version: string; warning: string; recommended?: string | null };
  #diskFree?: number;
  #pluginProblem = false;
  #overloaded = false;
  #watcherFailed = false;
  #channels: ChannelIssues = new Map();

  constructor(
    private readonly sources: SidebarAttentionStoreSources,
    private readonly onChange: () => void,
  ) {}

  retireRead(): void {
    const binding = this.#binding;
    if (binding) {
      this.sources.connectionBootstrap?.cancelQueued(binding);
      binding.controller.abort();
      this.#binding = undefined;
    }
  }

  refresh(): void {
    const { gateway, connectionBootstrap } = this.sources;
    const { hello, client } = gateway.snapshot;
    if (!client || !hello || !isGatewayAvailable(gateway.snapshot)) {
      return;
    }
    if (this.#binding?.hello !== hello) {
      this.retireRead();
      this.#binding = {
        hello,
        controller: new AbortController(),
        nextSystemRead: 0,
        nextHealthRead: 0,
        latestHealth: 0,
      };
    }
    if (document.visibilityState === "hidden") {
      return;
    }
    const binding = this.#binding;
    const now = Date.now();
    const system =
      binding.nextSystemRead <= now &&
      canCallGatewayMethod(gateway.snapshot, "system.info", "operator.admin");
    const health =
      binding.nextHealthRead <= now &&
      canCallGatewayMethod(gateway.snapshot, "health", "operator.admin");
    if (!system && !health) {
      return;
    }
    const current = () =>
      this.#binding === binding &&
      gateway.snapshot.hello === hello &&
      gateway.snapshot.client === client &&
      isGatewayAvailable(gateway.snapshot);
    const run = async () => {
      if (!current() || document.visibilityState === "hidden") {
        return;
      }
      const signal = binding.controller.signal;
      const readHealth = async () => {
        if (!health || binding.latestHealth) {
          return;
        }
        binding.nextHealthRead = Infinity;
        const payload = await client
          .request(
            "health",
            { probe: false },
            {
              signal,
              ...resolveUiRequestTimeoutMs(
                "ui.sidebar.gateway-health",
                SYSTEM_INFO_POLL_INTERVAL_MS,
              ),
            },
          )
          .catch(() => null);
        if (binding.latestHealth) {
          return;
        }
        binding.nextHealthRead = Date.now() + MINUTE;
        if (!current()) {
          return;
        }
        this.receive(payload);
      };
      const readSystem = async () => {
        if (!system) {
          return;
        }
        binding.nextSystemRead = Infinity;
        const sample = await readSystemInfo(gateway, signal).catch(() => null);
        if (!current()) {
          binding.nextSystemRead = 0;
          return;
        }
        const info = sample?.value;
        if (info) {
          this.#applySystemInfo(info);
        }
        binding.nextSystemRead =
          Date.now() + (!info || this.#diskFree !== undefined ? MINUTE : 5 * MINUTE);
      };
      await Promise.all([readHealth(), readSystem()]);
    };
    void (connectionBootstrap?.run(binding, run, { background: true }) ?? run());
  }

  #applySystemInfo(info: SystemInfoResult) {
    const { runtime, nodeVersion: version, diskTotalBytes: total, diskAvailableBytes: free } = info;
    const previous = this.#node;
    const previousFree = this.#diskFree;
    if (runtime === "bun") {
      this.#node = undefined;
    } else if (runtime === "node" && parseNodeReleaseVersion(version)) {
      const warning = formatNodeSecurityWarning(version);
      this.#node = warning
        ? {
            version,
            warning,
            recommended: readNodeSecurityWarning(warning, "preflight")?.recommended,
          }
        : undefined;
    }
    if (
      typeof total === "number" &&
      Number.isSafeInteger(total) &&
      total > 0 &&
      typeof free === "number" &&
      Number.isSafeInteger(free) &&
      free >= 0 &&
      free <= total
    ) {
      const threshold = Math.min(GIB, total * 0.05);
      this.#diskFree = free < threshold * (previousFree === undefined ? 1 : 1.5) ? free : undefined;
    }
    if (previous?.warning !== this.#node?.warning || previousFree !== this.#diskFree) {
      this.onChange();
    }
  }

  receive(payload: unknown): void {
    const binding = this.#binding;
    if (!binding || !isRecord(payload) || payload.ok === false || payload.ts === 0) {
      return;
    }
    const { ts, durationMs, channels, plugins, configReload, eventLoop } = payload;
    if (typeof ts === "number" && ts < binding.latestHealth) {
      return;
    }
    const complete =
      payload.ok === true &&
      typeof ts === "number" &&
      Number.isSafeInteger(ts) &&
      ts > 0 &&
      typeof durationMs === "number" &&
      Number.isFinite(durationMs) &&
      durationMs >= 0 &&
      isRecord(channels);
    const previous = this.#signature();
    if (complete) {
      binding.latestHealth = ts;
      binding.nextHealthRead = Infinity;
      this.#channels = channelIssues(channels, this.#channels);
      if (plugins === undefined) {
        this.#pluginProblem = false;
      }
    }
    if (
      isRecord(plugins) &&
      Array.isArray(plugins.errors) &&
      (plugins.unavailable === undefined || Array.isArray(plugins.unavailable))
    ) {
      this.#pluginProblem =
        plugins.errors.length > 0 ||
        (Array.isArray(plugins.unavailable) && plugins.unavailable.length > 0);
    }
    if (isRecord(configReload)) {
      if (configReload.hotReloadStatus === "disabled") {
        this.#watcherFailed = true;
      }
      if (configReload.hotReloadStatus === "active") {
        this.#watcherFailed = false;
      }
    }
    if (isRecord(eventLoop)) {
      if (eventLoop.degraded === false) {
        this.#overloaded = false;
      }
      if (
        eventLoop.degraded === true &&
        typeof eventLoop.degradedSinceMs === "number" &&
        Number.isFinite(eventLoop.degradedSinceMs) &&
        eventLoop.degradedSinceMs >= MINUTE
      ) {
        this.#overloaded = true;
      }
    }
    if (this.#signature() !== previous) {
      this.onChange();
    }
  }

  #signature() {
    return JSON.stringify([
      this.#pluginProblem,
      this.#watcherFailed,
      this.#overloaded,
      ...this.#channels.keys(),
    ]);
  }

  items(): SidebarAttentionItem[] {
    const entries: SidebarAttentionItem[] = [];
    const canOpenChat = canOpenGatewayHealthChat(this.sources.gateway.snapshot);
    const add = (
      kind: SidebarAttentionItem["kind"],
      icon: SidebarAttentionItem["icon"],
      label: string,
      detail: string,
      fact: string,
      signature: string = kind,
    ) => {
      entries.push({
        type: "attention",
        category: "system",
        kind,
        icon,
        label,
        detail,
        signature,
        dismissal: null,
        requiresAction: true,
        severity: kind === "nodeSecurity" ? "warning" : "error",
        action: { kind: "gatewayHealth", facts: [fact], canOpenChat },
      });
    };
    if (this.#diskFree !== undefined) {
      add(
        "stateDisk",
        "server",
        t("attention.gatewayHealth.stateDiskTitle"),
        t("attention.gatewayHealth.stateDiskDetail", { free: formatResourceBytes(this.#diskFree) }),
        t("attention.gatewayHealth.stateDiskFact"),
      );
    }
    if (this.#node) {
      const { version, warning, recommended } = this.#node;
      add(
        "nodeSecurity",
        "shieldAlert",
        t("attention.gatewayHealth.nodeTitle"),
        recommended
          ? t("attention.gatewayHealth.nodeRecommendation", { version, recommended })
          : t("attention.gatewayHealth.nodeDetail", { version }),
        warning,
        version,
      );
    }
    for (const [signature, { kind, channel }] of this.#channels) {
      add(
        kind,
        "plug",
        t(`attention.gatewayHealth.${kind}`, { channel }),
        t(`attention.gatewayHealth.${kind}Detail`),
        t(`attention.gatewayHealth.${kind}Fact`, { channel }),
        signature,
      );
    }
    if (this.#watcherFailed) {
      add(
        "configWatcher",
        "settings",
        t("attention.gatewayHealth.watcherTitle"),
        t("attention.gatewayHealth.watcherDetail"),
        t("attention.gatewayHealth.watcherFact"),
      );
    }
    if (this.#overloaded) {
      add(
        "gatewayOverload",
        "activity",
        t("attention.gatewayHealth.overloadTitle"),
        t("attention.gatewayHealth.overloadDetail"),
        t("attention.gatewayHealth.overloadFact"),
      );
    }
    if (this.#pluginProblem) {
      add(
        "pluginHealth",
        "plug",
        t("attention.gatewayHealth.pluginsTitle"),
        t("attention.gatewayHealth.pluginsDetail"),
        t("attention.gatewayHealth.pluginsFact"),
      );
    }
    return entries;
  }
}

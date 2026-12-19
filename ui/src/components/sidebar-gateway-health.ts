import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  formatNodeSecurityWarning,
  parseNodeReleaseVersion,
  readNodeSecurityWarning,
} from "../../../node-version.mjs";
import type { ApplicationGatewaySnapshot } from "../app/gateway.ts";
import type { SidebarAttentionStoreSources } from "../app/sidebar-attention-store.ts";
import { t } from "../i18n/index.ts";
import { isGatewayAvailable } from "../lib/gateway-availability.ts";
import { canCallGatewayMethod } from "../lib/gateway-methods.ts";
import { readSystemInfo, SYSTEM_INFO_POLL_INTERVAL_MS } from "../lib/system-info.ts";
import type { SidebarAttentionItem } from "./sidebar-attention-entries.ts";

export class SidebarGatewayHealth {
  #read?: AbortController;
  #hello?: ApplicationGatewaySnapshot["hello"];
  #retryAt?: number;
  #node?: { version: string; warning: string; recommended?: string | null };
  #pluginProblem = false;

  constructor(
    private readonly sources: SidebarAttentionStoreSources,
    private readonly onChange: () => void,
  ) {}

  retireRead(): void {
    if (this.#read) {
      this.sources.connectionBootstrap?.cancelQueued(this.#read);
      this.#read.abort();
    }
    this.#read = undefined;
    this.#hello = undefined;
    this.#retryAt = undefined;
  }

  refresh(): void {
    const { gateway, connectionBootstrap } = this.sources;
    const { hello } = gateway.snapshot;
    if (
      (this.#hello === hello && (!this.#retryAt || this.#retryAt > Date.now())) ||
      !isGatewayAvailable(gateway.snapshot) ||
      document.visibilityState === "hidden" ||
      !canCallGatewayMethod(gateway.snapshot, "system.info", "operator.admin")
    ) {
      return;
    }
    this.retireRead();
    this.#hello = hello;
    const request = new AbortController();
    this.#read = request;
    const run = async () => {
      if (request.signal.aborted) {
        return;
      }
      const sample = await readSystemInfo(gateway, request.signal).catch(() => null);
      if (request.signal.aborted || gateway.snapshot.hello !== hello) {
        return;
      }
      this.#read = undefined;
      const version = sample?.value?.nodeVersion;
      if (!version || !parseNodeReleaseVersion(version)) {
        this.#retryAt = Date.now() + SYSTEM_INFO_POLL_INTERVAL_MS;
        return;
      }
      const warning = formatNodeSecurityWarning(version);
      if (warning !== (this.#node?.warning ?? null)) {
        this.#node = warning
          ? {
              version,
              warning,
              recommended: readNodeSecurityWarning(warning, "preflight")?.recommended,
            }
          : undefined;
        this.onChange();
      }
    };
    void (connectionBootstrap?.run(request, run, { background: true }) ?? run());
  }

  receive(payload: unknown): void {
    this.refresh();
    const plugins = isRecord(payload) && payload.plugins;
    if (!isRecord(plugins) || !Array.isArray(plugins.errors)) {
      return;
    }
    const problem =
      plugins.errors.length > 0 ||
      (Array.isArray(plugins.unavailable) && plugins.unavailable.length > 0);
    if (problem !== this.#pluginProblem) {
      this.#pluginProblem = problem;
      this.onChange();
    }
  }

  items(): SidebarAttentionItem[] {
    const entries: SidebarAttentionItem[] = [];
    const canAsk = canCallGatewayMethod(
      this.sources.gateway.snapshot,
      "openclaw.chat",
      "operator.admin",
    );
    if (this.#node) {
      entries.push({
        type: "attention",
        category: "system",
        kind: "nodeSecurity",
        dismissal: null,
        requiresAction: true,
        severity: "warning",
        icon: "shieldAlert",
        signature: this.#node.version,
        label: t("attention.gatewayHealth.nodeTitle"),
        detail: this.#node.recommended
          ? t("attention.gatewayHealth.nodeRecommendation", {
              version: this.#node.version,
              recommended: this.#node.recommended,
            })
          : t("attention.gatewayHealth.nodeDetail", { version: this.#node.version }),
        action: { kind: "gatewayHealth", facts: [this.#node.warning], canAsk },
      });
    }
    if (this.#pluginProblem) {
      entries.push({
        type: "attention",
        category: "system",
        kind: "pluginHealth",
        dismissal: null,
        requiresAction: true,
        severity: "error",
        icon: "plug",
        signature: "pluginHealth",
        label: t("attention.gatewayHealth.pluginsTitle"),
        detail: t("attention.gatewayHealth.pluginsDetail"),
        action: {
          kind: "gatewayHealth",
          facts: [t("attention.gatewayHealth.pluginsFact")],
          canAsk,
        },
      });
    }
    return entries;
  }
}

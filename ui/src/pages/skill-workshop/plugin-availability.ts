import {
  DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS,
  ErrorCodes,
  isGatewayProtocolResponseError,
} from "@openclaw/gateway-client/browser";
import type { PluginsListResult } from "@openclaw/gateway-protocol";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { showToast } from "../../lib/toast.ts";
import { resolveUiRequestTimeoutMs, resolveUiTimeoutMs } from "../../lib/ui-timeouts.ts";

const SKILL_WORKSHOP_PLUGIN_ID = "skill-workshop";

export type WorkshopPluginAvailability =
  | { status: "checking"; afterEnable: boolean }
  | { status: "off"; enabling: boolean }
  | { status: "missing" }
  | { status: "failed" }
  | { status: "reload" }
  | { status: "error"; afterEnable: boolean };

const WORKSHOP_PUBLISH_TIMEOUT_MS = 15_000;

export class WorkshopPluginAvailabilityOwner {
  state: WorkshopPluginAvailability | null = null;
  private client: GatewayBrowserClient | null = null;
  private enableController?: AbortController;
  private publishTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly changed: () => void) {}

  sync(client: GatewayBrowserClient | null): void {
    if (client === this.client) {
      return;
    }
    clearTimeout(this.publishTimer);
    this.enableController?.abort();
    this.client = client;
    this.state = client ? { status: "checking", afterEnable: false } : null;
    if (client) {
      void this.check(client);
    }
  }

  readonly retry = () => {
    if (this.client && this.state?.status === "error") {
      const { afterEnable } = this.state;
      this.state = { status: "checking", afterEnable };
      this.changed();
      void this.check(this.client, afterEnable);
    }
  };

  readonly enable = async () => {
    const client = this.client;
    if (!client || this.state?.status !== "off" || this.state.enabling) {
      return;
    }
    this.state = { status: "off", enabling: true };
    const controller = new AbortController();
    this.enableController = controller;
    this.changed();
    try {
      const { waitForPluginMutationAdmission } =
        await import("../../../../src/shared/plugin-lifecycle-admission.js");
      const budget = resolveUiRequestTimeoutMs("ui.skill-workshop.plugin-admission", 60_000);
      await waitForPluginMutationAdmission(
        budget.timeoutMs,
        (timeoutMs) =>
          client.request(
            "plugins.setEnabled",
            { pluginId: SKILL_WORKSHOP_PLUGIN_ID, enabled: true },
            { ...budget, timeoutMs },
          ),
        controller.signal,
      );
    } catch (error) {
      if (controller.signal.aborted) {
        return;
      }
      const message = t("skillWorkshop.plugin.enableFailed");
      if (isGatewayProtocolResponseError(error)) {
        const details = asOptionalRecord(error.details);
        if (
          details?.runtime === undefined &&
          details?.persistence === undefined &&
          (details?.mutationAccepted === false ||
            error.gatewayCode === ErrorCodes.INVALID_REQUEST ||
            error.gatewayCode === ErrorCodes.FORBIDDEN)
        ) {
          this.state = { status: "off", enabling: false };
          this.changed();
          showToast({ severity: "error", message: formatUiError(error, message) });
          return;
        }
      }
      this.state = { status: "checking", afterEnable: true };
      this.changed();
      if ((await this.check(client, true))?.status === "off" && !controller.signal.aborted) {
        showToast({ severity: "error", message });
      }
      return;
    }
    if (!controller.signal.aborted) {
      this.publishTimer = setTimeout(
        () => void this.check(client, true),
        resolveUiTimeoutMs("ui.skill-workshop.publication", WORKSHOP_PUBLISH_TIMEOUT_MS),
      );
    }
  };

  dispose(): void {
    this.sync(null);
  }

  private async check(client: GatewayBrowserClient, afterEnable = false) {
    const previous = this.state;
    let next: WorkshopPluginAvailability;
    try {
      const { plugins } = await client.request<PluginsListResult>(
        "plugins.list",
        {},
        resolveUiRequestTimeoutMs("ui.gateway.request", DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS),
      );
      const entry = plugins.find((plugin) => plugin.id === SKILL_WORKSHOP_PLUGIN_ID);
      next = !entry
        ? { status: "missing" }
        : entry.enabled
          ? { status: afterEnable ? "reload" : "failed" }
          : { status: "off", enabling: false };
    } catch {
      next = { status: "error", afterEnable };
    }
    if (this.client === client && this.state === previous) {
      this.state = next;
      this.changed();
      return next;
    }
    return undefined;
  }
}

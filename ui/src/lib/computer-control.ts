import type {
  DesktopAction as Action,
  GatewayDesktopStatus as Desktop,
} from "../../../packages/gateway-protocol/src/schema/computer.js";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import type { WizardNextResult, WizardStep } from "../api/types.ts";
import type { ApplicationContext, ApplicationGatewaySnapshot } from "../app/context.ts";
import { nativeSetupCapability } from "../app/native-setup.ts";
import { isSetupAdmissionBusyError, isWizardNotFoundError } from "./gateway-errors.ts";
import { isLoopbackHostname } from "./gateway-locality.ts";
import { canCallGatewayMethod, isGatewayCapabilityAdvertised } from "./gateway-methods.ts";

type Outcome = NonNullable<WizardNextResult["desktopOutcome"]>;

export function supportsComputerControl(snapshot: ApplicationGatewaySnapshot, setupOnly = false) {
  return (
    (isGatewayCapabilityAdvertised(snapshot, "computer-desktop-setup-v1") === true ||
      (!setupOnly &&
        isGatewayCapabilityAdvertised(snapshot, "computer-desktop-revoke-v1") === true)) &&
    canCallGatewayMethod(snapshot, "computer.status", "operator.read", {
      requireAdvertisement: false,
    })
  );
}

export function offerComputerControl(context: ApplicationContext) {
  const snapshot = context.gateway.snapshot;
  if (
    !supportsComputerControl(snapshot, true) ||
    !canCallGatewayMethod(snapshot, "wizard.start", "operator.admin", {
      requireAdvertisement: false,
    })
  ) {
    return false;
  }
  const native = nativeSetupCapability(context)?.currentGateway;
  return native
    ? native.kind === "local"
    : isLoopbackHostname(URL.parse(context.gateway.connection.gatewayUrl)?.hostname ?? "");
}

export class ComputerControlSession {
  desktop?: Desktop;
  step?: WizardStep;
  saved = false;
  hostName?: string;
  busy = false;
  reading = false;
  message?: Outcome | "busy" | "expired" | "failed" | "offFailed" | "cleanupFailed" | "cancelled";
  private action?: Action;
  private sessionId?: string;
  private generation = 0;
  private waiter?: AbortController;
  private retired = false;
  private cancelling = false;
  constructor(
    private readonly client: Pick<GatewayBrowserClient, "request">,
    private readonly changed: () => void,
    readonly sessionKey?: string,
  ) {}

  async refresh(source: "refresh" | "receipt" = "refresh") {
    if (this.retired || this.reading || this.busy || this.step) {
      return;
    }
    const generation = this.generation;
    this.reading = true;
    this.changed();
    try {
      const result = await this.client.request<{ desktop?: Desktop }>("computer.status", {
        probe: false,
        includeDesktop: true,
      });
      if (this.generation !== generation) {
        return;
      }
      this.desktop = result.desktop;
      if (this.saved && this.desktop?.selection === "off") {
        this.saved = false;
        this.message = "off";
      }
      if (
        source === "refresh" &&
        this.desktop &&
        (this.message === "cleared" ||
          this.message === "offFailed" ||
          this.message === "cleanupFailed")
      ) {
        this.message = undefined;
      }
      if (this.message === "off" || (source === "refresh" && this.message === "unknown")) {
        const refreshedOn =
          source === "refresh" &&
          this.desktop?.selection === "on" &&
          (this.message === "off" || this.desktop.approval === "valid");
        if (this.offState === "off" || refreshedOn) {
          this.message = undefined;
        }
      }
    } catch {
      if (this.generation === generation) {
        this.desktop = undefined;
      }
    } finally {
      if (this.generation === generation) {
        this.reading = false;
        this.changed();
      }
    }
  }

  dismissReceipt() {
    this.message = undefined;
    this.changed();
  }

  get status() {
    if (
      (this.saved && this.desktop?.selection !== "on") ||
      (this.message === "off" && this.desktop?.selection !== "off")
    ) {
      return undefined;
    }
    return this.desktop;
  }
  get offState() {
    const status = this.status;
    if (status?.selection !== "off") {
      return this.message === "off" ? "unconfirmed" : undefined;
    }
    if (status.approval !== "missing") {
      return "cleanupUnknown";
    }
    if (status.actions.includes("off")) {
      return "incomplete";
    }
    if (status.target === "managed") {
      return "managedOff";
    }
    if (status.target !== "none") {
      return "restart";
    }
    return status.availability === "unavailable" ? "off" : "unconfirmed";
  }
  get offAction() {
    const status = this.status;
    if (this.offState === "incomplete") {
      return "finish";
    }
    if (status?.target === "manual" && !status.actions.includes("setup")) {
      return "localOff";
    }
    if (this.saved) {
      return "revoke";
    }
    return status?.selection === "unset" && status.target !== "manual" ? "finish" : "off";
  }
  get actions(): readonly Action[] {
    if (this.message === "off" && !this.status) {
      return this.desktop?.actions.includes("off") ? ["off"] : [];
    }
    if (this.saved && (this.message || !this.status?.actions.includes("off"))) {
      return ["off"];
    }
    return this.desktop?.actions ?? [];
  }
  get running() {
    return this.busy || Boolean(this.step);
  }
  get canCancel() {
    return this.running && !this.cancelling;
  }
  canStart(action: Action) {
    return !(
      this.retired ||
      this.running ||
      (this.reading && !this.saved) ||
      !this.actions.includes(action)
    );
  }
  async start(action: Action) {
    if (!this.canStart(action)) {
      return;
    }
    this.reading = false;
    this.action = action;
    this.hostName = this.desktop?.hostName ?? this.hostName;
    await this.advance(action);
  }
  async answer(step: WizardStep, value: unknown) {
    if (this.retired || this.busy || step !== this.step || !this.sessionId) {
      return;
    }
    await this.advance(undefined, { stepId: step.id, value });
  }
  private async advance(action?: Action, answer?: { stepId: string; value: unknown }) {
    const generation = ++this.generation;
    this.message = undefined;
    this.busy = true;
    this.changed();
    try {
      let result: WizardNextResult;
      if (action) {
        const start = await this.client.request<WizardNextResult & { sessionId: string }>(
          "wizard.start",
          {
            flow: "desktop",
            desktopAction: action,
          },
        );
        if (generation !== this.generation) {
          if (!start.done) {
            await this.stop(start.sessionId);
          }
          return;
        }
        this.sessionId = start.sessionId;
        if (this.cancelling && !start.done) {
          this.sessionId = undefined;
          const outcome = await this.stop(start.sessionId);
          if (generation === this.generation) {
            this.message = outcome ?? "unknown";
            await this.settle();
          }
          return;
        }
        result = start;
      } else {
        this.waiter = new AbortController();
        result = await this.client.request<WizardNextResult>(
          "wizard.next",
          { sessionId: this.sessionId, answer },
          { signal: this.waiter.signal, timeoutMs: null },
        );
      }
      while (generation === this.generation && !result.done) {
        const step = result.step;
        if (!step) {
          throw new Error();
        }
        this.step = step;
        if (step.type !== "progress" && step.executor !== "gateway") {
          this.busy = false;
          this.changed();
          return;
        }
        this.changed();
        this.waiter = new AbortController();
        result = await this.client.request<WizardNextResult>(
          "wizard.next",
          { sessionId: this.sessionId },
          { signal: this.waiter.signal, timeoutMs: null },
        );
      }
      if (generation !== this.generation) {
        return;
      }
      this.message = result.desktopOutcome;
      if (!this.message || this.message === "unchanged") {
        if (result.status === "error") {
          this.message = this.failureMessage();
        } else if (result.status === "cancelled") {
          this.message = "cancelled";
        }
      }
    } catch (error) {
      if (generation !== this.generation) {
        return;
      }
      const id = this.sessionId;
      this.sessionId = undefined;
      const outcome = id && !isWizardNotFoundError(error) ? await this.stop(id) : undefined;
      if (generation !== this.generation) {
        return;
      }
      this.message = outcome;
      if (!outcome || outcome === "unchanged") {
        this.message = isSetupAdmissionBusyError(error)
          ? "busy"
          : isWizardNotFoundError(error)
            ? "expired"
            : outcome === "unchanged"
              ? this.failureMessage()
              : "unknown";
      }
    }
    if (generation === this.generation) {
      await this.settle();
    }
  }
  private failureMessage() {
    if (this.action !== "off") {
      return "failed";
    }
    return this.offAction === "finish" || this.offAction === "localOff"
      ? "cleanupFailed"
      : "offFailed";
  }
  private async stop(sessionId: string) {
    try {
      return (
        await this.client.request<{ desktopOutcome?: Outcome }>("wizard.cancel", { sessionId })
      ).desktopOutcome;
    } catch {
      return "unknown";
    }
  }
  async cancel() {
    if (!this.canCancel || this.retired) {
      return;
    }
    this.cancelling = true;
    this.busy = true;
    this.waiter?.abort();
    const id = this.sessionId;
    this.sessionId = undefined;
    this.changed();
    if (!id) {
      return;
    }
    const generation = ++this.generation;
    const outcome = await this.stop(id);
    if (generation !== this.generation) {
      return;
    }
    this.message = outcome ?? "unknown";
    await this.settle();
  }
  private settle() {
    this.action = undefined;
    if (this.message === "saved" || this.message === "off" || this.message === "cleared") {
      this.saved = this.message === "saved";
      this.desktop = undefined;
    }
    this.sessionId = undefined;
    this.waiter = undefined;
    this.step = undefined;
    this.busy = false;
    this.cancelling = false;
    return this.refresh("receipt");
  }
  dispose() {
    this.retired = true;
    this.generation++;
    this.waiter?.abort();
    if (this.sessionId) {
      void this.stop(this.sessionId);
    }
    this.sessionId = undefined;
  }
}

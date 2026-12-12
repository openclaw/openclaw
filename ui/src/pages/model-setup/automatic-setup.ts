import type {
  SystemAgentSetupAutoCandidate as SetupAutoCandidate,
  SystemAgentSetupAutoResult as SetupAutoResult,
} from "../../../../packages/gateway-protocol/src/schema/setup-inference.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { SystemAgentSetupActivateResult } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { t } from "../../i18n/index.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { isGatewayMethodAdvertised } from "../../lib/gateway-methods.ts";
import { initialWizardValue } from "../model-setup/state.ts";
import {
  ModelSetupWizardRunner,
  type ModelSetupWizardCompletion,
} from "../model-setup/wizard-runner.ts";

export type { SetupAutoCandidate, SetupAutoResult };

export class AutomaticModelSetup {
  result: SetupAutoResult | null = null;
  pending = false;
  cancelling = false;
  error: string | null = null;
  dismissed = false;
  supported = false;
  wizardValue: unknown;
  wizardSecretVisible = false;
  private context: ApplicationContext | null = null;
  private client: GatewayBrowserClient | null = null;
  private epoch = 0;
  private wizardStepId: string | null = null;

  readonly wizard = new ModelSetupWizardRunner({
    getClient: () => this.client,
    getAgentId: () => null,
    onChange: (state) => {
      if (state.phase === "step" && state.step.id !== this.wizardStepId) {
        this.wizardStepId = state.step.id;
        this.wizardValue = initialWizardValue(state.step);
      }
      this.changed();
    },
    onBackgroundCompletion: (completion) => this.finishSignIn(completion),
    requestFailedMessage: () => t("custodian.autoSetup.failed"),
    cancelledMessage: () => t("modelSetup.wizard.cancelled"),
    sessionExpiredMessage: () => t("modelSetup.wizard.sessionExpired"),
    gatewayNotRespondingMessage: () => t("modelSetup.wizard.gatewayNotResponding"),
  });

  constructor(private readonly changed: () => void) {}

  get ready(): boolean {
    return this.result?.status === "configured" || this.result?.status === "activated";
  }

  start(context: ApplicationContext): void {
    const snapshot = context.gateway.snapshot;
    if (
      snapshot.phase !== "connected" ||
      !isGatewayMethodAdvertised(snapshot, "openclaw.setup.auto")
    ) {
      return;
    }
    this.context = context;
    this.client = snapshot.client;
    this.supported = true;
    void this.retry();
  }

  private async run(
    task: (client: GatewayBrowserClient) => Promise<SetupAutoResult>,
  ): Promise<void> {
    const client = this.client;
    if (!client || this.pending) {
      return;
    }
    const epoch = ++this.epoch;
    this.pending = true;
    this.error = null;
    this.changed();
    try {
      const result = await task(client);
      if (epoch !== this.epoch || client !== this.client) {
        return;
      }
      this.result = result;
      if (this.ready) {
        void this.context?.agents.refreshList();
      }
    } catch (error) {
      if (epoch === this.epoch && client === this.client) {
        this.error = formatUiError(error, t("custodian.autoSetup.failed"));
      }
    } finally {
      if (epoch === this.epoch && client === this.client) {
        this.pending = false;
        this.changed();
      }
    }
  }

  retry(): Promise<void> {
    // Verification and plugin preparation can exceed a minute. The Gateway owns the lifetime.
    return this.run((client) =>
      client.request<SetupAutoResult>("openclaw.setup.auto", {}, { timeoutMs: null }),
    );
  }

  async activate(candidate: SetupAutoCandidate): Promise<void> {
    const previous = this.result;
    if (!previous) {
      return;
    }
    await this.run(async (client) => {
      const result = await client.request<SystemAgentSetupActivateResult>(
        "openclaw.setup.activate",
        { kind: candidate.kind, modelRef: candidate.modelRef },
        { timeoutMs: null },
      );
      if (!result.ok) {
        throw new Error(result.error || t("custodian.autoSetup.failed"));
      }
      return {
        ...previous,
        status: "activated",
        selected: { ...candidate, modelRef: result.modelRef ?? candidate.modelRef },
        alternatives: [
          ...(previous.selected ? [previous.selected] : []),
          ...previous.alternatives.filter((entry) => entry !== candidate),
        ],
      };
    });
  }

  async signIn(): Promise<void> {
    const signIn = this.result?.selected?.shared ? this.result.separateSignIn : this.result?.signIn;
    if (!this.client || !signIn || this.pending) {
      return;
    }
    this.wizard.close();
    this.wizardStepId = null;
    this.wizard.prepareSignIn("oauth", signIn.label);
    const epoch = this.epoch;
    const completion = await this.wizard.start(
      signIn.authOptionId,
      "openclaw.setup.auth.start",
      {},
    );
    if (epoch === this.epoch && completion) {
      await this.finishSignIn(completion);
    }
  }

  private async finishSignIn(completion: ModelSetupWizardCompletion): Promise<void> {
    if (completion.isCurrent?.() === false || !this.client) {
      return;
    }
    this.wizard.close();
    await this.retry();
  }

  async answerWizard(value: unknown): Promise<void> {
    const epoch = this.epoch;
    const completion = await this.wizard.answer(value, value !== undefined);
    if (epoch === this.epoch && completion) {
      await this.finishSignIn(completion);
    }
  }

  async cancelWizard(): Promise<void> {
    if (this.cancelling) {
      return;
    }
    this.cancelling = true;
    this.changed();
    const epoch = this.epoch;
    try {
      await this.wizard.requestCancellation();
    } catch (error) {
      if (epoch === this.epoch) {
        this.reportError(error);
      }
    } finally {
      this.cancelling = false;
      this.changed();
    }
  }

  dispose(): void {
    this.epoch += 1;
    this.client = null;
    this.context = null;
    this.wizard.close({ retireOwner: true });
  }

  reportError(error: unknown): void {
    this.error = formatUiError(error, t("custodian.autoSetup.failed"));
    this.changed();
  }

  setWizardValue(value: unknown): void {
    this.wizardValue = value;
    this.changed();
  }

  toggleWizardSecretVisibility(): void {
    this.wizardSecretVisible = !this.wizardSecretVisible;
    this.changed();
  }

  dismiss(): void {
    this.dismissed = true;
    this.changed();
  }
}

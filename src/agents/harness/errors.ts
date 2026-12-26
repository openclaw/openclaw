import { HARNESS_UPDATE_REQUIRED_CODE } from "../../shared/run-failure-notice.js";
import { recordModelFallbackStop } from "../model-fallback-stop.js";

export const MODEL_REQUEST_POLICY_DENIED_TEXT =
  "The deployment rejected this model request. Ask the administrator to check the model access policy and request settings.";

export class AgentHarnessModelRequestPolicyError extends Error {
  readonly code = "model_request_policy_denied";
  readonly status = 403;

  constructor(options?: ErrorOptions) {
    super(MODEL_REQUEST_POLICY_DENIED_TEXT, options);
    this.name = "AgentHarnessModelRequestPolicyError";
    recordModelFallbackStop(this);
  }
}

export class AgentHarnessRuntimeUpdateRequiredError extends Error {
  readonly code = HARNESS_UPDATE_REQUIRED_CODE;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "AgentHarnessRuntimeUpdateRequiredError";
  }
}

export class MissingAgentHarnessError extends Error {
  constructor(harnessId: string) {
    super(`Requested agent harness "${harnessId}" is not registered.`);
    this.name = "MissingAgentHarnessError";
  }
}

export function isMissingAgentHarnessError(err: unknown): err is MissingAgentHarnessError {
  return err instanceof MissingAgentHarnessError;
}

export class AgentHarnessSessionSupersededError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "AgentHarnessSessionSupersededError";
  }
}

export class AgentHarnessSessionCleanupError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "AgentHarnessSessionCleanupError";
  }
}

export class AgentHarnessPreflightError extends Error {
  readonly code?: string;
  readonly scope?: "harness";
  readonly userMessage?: string;
  readonly desktopMessage?: string;
  readonly summaryAsTitle?: true;

  constructor(
    message: string,
    options?: ErrorOptions & {
      scope?: "harness";
      userMessage?: string;
      desktopMessage?: string;
      summaryAsTitle?: true;
    },
  ) {
    super(message, options);
    this.name = "AgentHarnessPreflightError";
    this.scope = options?.scope;
    this.userMessage = options?.userMessage;
    this.desktopMessage = options?.desktopMessage;
    this.summaryAsTitle = options?.summaryAsTitle;
  }
}

export class AgentHarnessToolPolicyError extends AgentHarnessPreflightError {
  readonly runtimeLabel?: string;

  constructor(message: string, runtimeLabel?: string, userMessage?: string) {
    super(message, {
      userMessage:
        userMessage ??
        (runtimeLabel
          ? `${runtimeLabel} cannot run with this chat's tool restrictions. Choose a different model provider or update the tool settings.`
          : undefined),
    });
    this.runtimeLabel = runtimeLabel;
  }
}

export class SessionControllerAdmissionRequiredError extends AgentHarnessPreflightError {
  override readonly code = "SESSION_CONTROLLER_ADMISSION_REQUIRED";

  constructor() {
    const message =
      "Session-keyed native runs require a host-admitted harness turn. Register this run from the host-provided runAttempt callback; use detached execution only for sessionless work.";
    super(message, { userMessage: message });
    this.name = "SessionControllerAdmissionRequiredError";
  }
}

const AGENT_HARNESS_THREAD_BUSY_CODE = "NATIVE_THREAD_BUSY";
const AGENT_HARNESS_THREAD_HELD_CODE = "NATIVE_THREAD_HELD";

export function isAgentHarnessThreadBusyRefusal(err: unknown): err is AgentHarnessPreflightError {
  return isAgentHarnessPreflightError(err) && err.code === AGENT_HARNESS_THREAD_BUSY_CODE;
}

/** A retained background command holds the native thread, and no native turn was sent. */
export function isAgentHarnessThreadHeldRefusal(err: unknown): err is AgentHarnessPreflightError {
  return isAgentHarnessPreflightError(err) && err.code === AGENT_HARNESS_THREAD_HELD_CODE;
}

const agentHarnessPreflightOwners = new WeakMap<AgentHarnessPreflightError, string>();

export function recordAgentHarnessPreflightOwner(error: unknown, harnessId: string): void {
  if (isAgentHarnessPreflightError(error) && error.scope === "harness") {
    agentHarnessPreflightOwners.set(error, harnessId);
  }
}

export function resolveAgentHarnessPreflightOwner(error: unknown): string | undefined {
  return isAgentHarnessPreflightError(error) ? agentHarnessPreflightOwners.get(error) : undefined;
}

export function isAgentHarnessPreflightError(err: unknown): err is AgentHarnessPreflightError {
  return err instanceof AgentHarnessPreflightError;
}

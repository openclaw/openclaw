import { imageMimeFromFormat } from "@openclaw/media-core/mime";
import { formatErrorMessage } from "@openclaw/normalization-core/error-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type {
  ComputerActParams,
  ComputerActResult,
  ComputerUseCapabilityDescriptor,
  ComputerUseV2ActionName,
  ScreenSnapshotParams,
} from "../../plugins/computer-use-contract.js";
import {
  COMPUTER_ACT_V1_ACTION_NAMES,
  COMPUTER_CONTRACT_MISMATCH,
  COMPUTER_STALE_OBSERVATION,
  parseComputerActResult,
  parseScreenSnapshotResult,
} from "../../plugins/computer-use-contract.js";
import { runWithSessionControllerCleanup } from "../../sessions/session-controller.cleanup-context.js";
import { runOutsideAsyncWorkScope } from "../../shared/async-work-scope.js";
import { settlesWithin } from "../../shared/settle-within.js";
import {
  NOT_COMPUTER_CAPABLE_HINT,
  resolveComputerBinding,
  type ComputerBinding,
} from "./computer-tool-bindings.js";
import type { GatewayComputerStatus } from "./computer-tool-gateway.js";
import { computerActionNeedsFrame, validateCapabilityBoundInput } from "./computer-tool-request.js";
import { availableComputerActions, COMPUTER_TOOL_ACTIONS } from "./computer-tool-schema.js";
import type {
  ComputerContextEpoch,
  ComputerFrame,
  ComputerObservationState,
  ComputerTarget,
  ComputerToolAction,
  ComputerToolTransport,
  ResolvedComputerTarget,
  ScreenshotCapture,
} from "./computer-tool-shared.js";
import {
  COMPUTER_ACT_COMMAND,
  computerHostKey,
  isComputerObservationAction,
  SCREENSHOT_QUALITY,
  SCREEN_SNAPSHOT_COMMAND,
} from "./computer-tool-shared.js";
import type { GatewayCallOptions } from "./gateway.js";
import { nodeToolIdempotencyKey } from "./nodes-utils.js";

type ComputerState =
  | { kind: "unbound" }
  | { kind: "target"; target: ComputerTarget }
  | ({ kind: "frame" } & ComputerFrame);

const DANGEROUS_DENY_HINT = "blocked by gateway.nodes.commands.deny";
const PLATFORM_ALLOWLIST_HINT = "is not in the allowlist for platform";
const BUTTON_NOT_HELD_HINT = "left button is not held by computer control";
const COMPUTER_CLOSE_WAIT_MS = 5_000;
const GATEWAY_PRE_EFFECT_STALE_ERRORS = new Set([
  `${COMPUTER_STALE_OBSERVATION}: refresh the Gateway computer before acting`,
  `${COMPUTER_STALE_OBSERVATION}: Gateway computer is unavailable`,
  `${COMPUTER_STALE_OBSERVATION}: Gateway computer generation changed`,
]);
const cleanupLog = createSubsystemLogger("agents/computer/cleanup");
const DEFINITIVE_NODE_COMMAND_REASONS = new Set([
  "command required",
  "command not allowlisted",
  "command not declared by node",
  "node did not declare commands",
]);

function parseComputerActPayload(value: unknown): ComputerActResult {
  if (typeof value !== "string") {
    return parseComputerActResult(value);
  }
  try {
    return parseComputerActResult(JSON.parse(value));
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(COMPUTER_CONTRACT_MISMATCH)) {
      throw error;
    }
    throw new Error(`${COMPUTER_CONTRACT_MISMATCH}: computer.act returned invalid JSON`, {
      cause: error,
    });
  }
}

function gatewayRequestDetails(err: unknown): Record<string, unknown> | undefined {
  if (!(err instanceof Error) || err.name !== "GatewayClientRequestError") {
    return undefined;
  }
  const details = (err as Error & { details?: unknown }).details;
  return isRecord(details) ? details : undefined;
}

function withComputerEnablementHint(err: unknown): Error {
  const message = formatErrorMessage(err);
  const reason = gatewayRequestDetails(err)?.reason;
  if (message.includes(DANGEROUS_DENY_HINT)) {
    return new Error(
      `${message} — remove ${COMPUTER_ACT_COMMAND} from gateway.nodes.commands.deny, then retry.`,
      { cause: err },
    );
  }
  if (
    reason === "command not allowlisted" ||
    reason === "command not declared by node" ||
    reason === "node did not declare commands" ||
    message.includes(PLATFORM_ALLOWLIST_HINT)
  ) {
    return new Error(`${message} — ${NOT_COMPUTER_CAPABLE_HINT}, then retry.`, { cause: err });
  }
  return err instanceof Error ? err : new Error(message);
}

function isDefinitiveComputerActRejection(err: unknown): boolean {
  const details = gatewayRequestDetails(err);
  return (
    details?.nodeCommandDispatched === false ||
    (typeof details?.reason === "string" && DEFINITIVE_NODE_COMMAND_REASONS.has(details.reason))
  );
}

function isButtonAlreadyReleasedError(err: unknown): boolean {
  return (
    err instanceof Error &&
    err.name === "GatewayClientRequestError" &&
    err.message.includes(BUTTON_NOT_HELD_HINT)
  );
}

export class ComputerToolSession {
  private selectedBinding: ComputerBinding | undefined;
  private observationState: ComputerObservationState | undefined;
  private computerState: ComputerState = { kind: "unbound" };
  private heldButtonTarget: ComputerTarget | undefined;
  private readonly executionTargets = new Map<string, ComputerBinding>();
  private readonly cleanupBindings = new Set<ComputerBinding>();
  private disposePromise: Promise<void> | undefined;

  constructor(
    private readonly options: {
      executionId: string;
      idempotencyScope?: string;
      contextEpoch?: ComputerContextEpoch;
      transport?: ComputerToolTransport;
      gatewayStatus?: GatewayComputerStatus;
      onCapabilitiesChanged: (capabilities?: ComputerUseCapabilityDescriptor) => void;
      registerRunCleanup?: (cleanup: (reason: string) => Promise<void>) => void;
      boundComputerClose?: true;
      getOperationQueue: () => Promise<unknown>;
    },
  ) {
    options.registerRunCleanup?.((reason) => this.dispose(reason));
  }

  private assertOpen(): void {
    if (this.disposePromise) {
      throw new Error("computer: execution is closed");
    }
  }

  private bindCapabilities(binding: ComputerBinding, refresh = false): void {
    const previous = this.selectedBinding;
    const changed =
      !previous ||
      computerHostKey(previous.host) !== computerHostKey(binding.host) ||
      previous.capabilities?.provider.generation !== binding.capabilities?.provider.generation;
    this.selectedBinding = binding;
    if (changed || refresh) {
      this.options.onCapabilitiesChanged(binding.capabilities);
    }
    if (changed) {
      this.observationState = undefined;
    }
  }

  setTarget(target: ComputerTarget): void {
    this.computerState = { kind: "target", target };
    if (this.options.contextEpoch) {
      delete this.options.contextEpoch.frameToolCallId;
      delete this.options.contextEpoch.frameImageIdentity;
    }
  }

  retainFrame(target: ComputerTarget): void {
    const state = this.computerState;
    if (
      state.kind !== "frame" ||
      computerHostKey(state.target) !== computerHostKey(target) ||
      state.target.screenIndex !== target.screenIndex
    ) {
      this.setTarget(target);
    }
  }

  private visibleFrameForTarget(target: ComputerTarget): ComputerFrame | undefined {
    const frame = this.computerState;
    const contextEpoch = this.options.contextEpoch;
    if (
      contextEpoch?.frameImageIdentity &&
      frame.kind === "frame" &&
      computerHostKey(frame.target) === computerHostKey(target) &&
      frame.target.screenIndex === target.screenIndex &&
      frame.contextEpoch === contextEpoch.value
    ) {
      return frame;
    }
    return undefined;
  }

  private prepareScreenshotTarget(target: ComputerTarget): void {
    if (!this.visibleFrameForTarget(target)) {
      this.setTarget(target);
    }
  }

  refreshUnchangedFrame(params: {
    target: ComputerTarget;
    capture: ScreenshotCapture;
    imageIdentity?: string;
  }): ComputerFrame | undefined {
    const frame = this.visibleFrameForTarget(params.target);
    if (!frame || this.options.contextEpoch?.frameImageIdentity !== params.imageIdentity) {
      return undefined;
    }
    frame.displayFrameId = params.capture.displayFrameId;
    return frame;
  }

  bindDeliveredFrame(params: {
    resolved: ResolvedComputerTarget;
    capture: ScreenshotCapture;
    frameId: string;
    toolCallId: string;
    imageIdentity?: string;
  }): void {
    if (!params.imageIdentity) {
      this.setTarget(params.resolved.target);
      return;
    }
    this.computerState = {
      kind: "frame",
      target: params.resolved.target,
      id: params.frameId,
      displayFrameId: params.capture.displayFrameId,
      contextEpoch: this.options.contextEpoch?.value ?? 0,
    };
    if (this.options.contextEpoch) {
      this.options.contextEpoch.frameToolCallId = params.toolCallId;
      this.options.contextEpoch.frameImageIdentity = params.imageIdentity;
    }
  }

  recordObservation(
    resolved: ResolvedComputerTarget,
    result: ComputerActResult,
    imageCoordinates?: ComputerObservationState["imageCoordinates"],
  ): void {
    const observationId = result.observation?.observationId;
    const targetKey = computerHostKey(resolved.target);
    const capabilities = this.executionTargets.get(targetKey)?.capabilities;
    if (observationId && capabilities) {
      this.observationState = {
        targetKey,
        providerGeneration: capabilities.provider.generation,
        observationId,
        imageCoordinates,
      };
    }
  }

  async resolveTarget(params: {
    action: ComputerToolAction;
    input: Record<string, unknown>;
    gatewayOpts: GatewayCallOptions;
    signal?: AbortSignal;
  }): Promise<
    | ResolvedComputerTarget
    | {
        unavailableAction: ComputerToolAction;
        availableActions: readonly ComputerUseV2ActionName[];
      }
  > {
    this.assertOpen();
    const explicitHost = params.input.target;
    if (explicitHost !== undefined && explicitHost !== "gateway" && explicitHost !== "node") {
      throw new Error("computer target must be gateway or node");
    }
    const explicitNode = typeof params.input.node === "string" ? params.input.node : undefined;
    const environmentId =
      typeof params.input.environmentId === "string"
        ? params.input.environmentId.trim()
        : undefined;
    if (
      environmentId !== undefined &&
      (!environmentId ||
        explicitHost !== undefined ||
        explicitNode !== undefined ||
        this.options.transport)
    ) {
      throw new Error(
        "Computer environmentId must select an attached environment without another target",
      );
    }
    if (explicitHost === "gateway" && explicitNode !== undefined) {
      throw new Error("computer target=gateway does not accept a node selector");
    }
    if (this.options.transport && explicitHost !== undefined) {
      throw new Error("Computer control is bound to this session's desktop");
    }
    const explicitScreenIndex = params.input.screenIndex;
    if (
      explicitScreenIndex !== undefined &&
      (typeof explicitScreenIndex !== "number" ||
        !Number.isInteger(explicitScreenIndex) ||
        explicitScreenIndex < 0)
    ) {
      throw new Error("screenIndex must be a non-negative integer");
    }
    const needsFrame = computerActionNeedsFrame(params.action, params.input);
    const priorTarget =
      this.computerState.kind === "unbound" ? undefined : this.computerState.target;
    const implicitTarget = this.heldButtonTarget ?? priorTarget;
    const reuseTarget =
      explicitNode === undefined &&
      implicitTarget &&
      (environmentId === undefined ||
        (implicitTarget.host === "node" && implicitTarget.environmentId === environmentId)) &&
      (explicitHost === undefined || explicitHost === implicitTarget.host);
    const priorBinding = priorTarget
      ? this.executionTargets.get(computerHostKey(priorTarget))
      : undefined;
    const selectionGatewayOpts =
      explicitNode !== undefined && priorBinding?.host.host === "node"
        ? { timeoutMs: params.gatewayOpts.timeoutMs ?? priorBinding.gatewayOpts.timeoutMs }
        : params.gatewayOpts;
    const resolvedBinding = reuseTarget
      ? this.executionTargets.get(computerHostKey(implicitTarget))!
      : await resolveComputerBinding({
          executionId: this.options.executionId,
          sessionTransport: this.options.transport,
          gatewayStatus: this.options.gatewayStatus,
          target: explicitHost,
          node: explicitNode,
          environmentId,
          gatewayOpts: selectionGatewayOpts,
          signal: params.signal,
        });
    if (resolvedBinding.host.host === "node" && resolvedBinding.host.environmentId !== undefined) {
      this.cleanupBindings.add(resolvedBinding);
    }
    const targetKey = computerHostKey(resolvedBinding.host);
    const existingBinding = this.executionTargets.get(targetKey);
    const refreshNode =
      explicitNode !== undefined && !this.options.transport && resolvedBinding.host.host === "node";
    const binding = refreshNode ? resolvedBinding : (existingBinding ?? resolvedBinding);
    this.executionTargets.set(targetKey, binding);
    this.assertOpen();
    const capabilities = binding.capabilities;
    this.bindCapabilities(binding, refreshNode);
    const advertisedActions = availableComputerActions(
      capabilities?.actions ?? COMPUTER_TOOL_ACTIONS,
      this.options.registerRunCleanup !== undefined,
    );
    const providerAction = params.action === "take_control" ? "screenshot" : params.action;
    if (!advertisedActions.includes(providerAction)) {
      return { unavailableAction: params.action, availableActions: advertisedActions };
    }
    validateCapabilityBoundInput({
      action: providerAction,
      input: params.input,
      targetKey,
      capabilities,
      observationState: this.observationState,
    });
    if (this.heldButtonTarget && targetKey !== computerHostKey(this.heldButtonTarget)) {
      const heldHost =
        this.heldButtonTarget.host === "gateway"
          ? "Gateway"
          : `node ${this.heldButtonTarget.nodeId}`;
      throw new Error(
        `computer: left button may still be held on ${heldHost}; ` +
          "release it before targeting another computer",
      );
    }
    if (
      this.heldButtonTarget &&
      explicitScreenIndex !== undefined &&
      explicitScreenIndex !== this.heldButtonTarget.screenIndex
    ) {
      throw new Error(
        `computer: left button may still be held on screen ${this.heldButtonTarget.screenIndex}; ` +
          "release it before targeting another screen",
      );
    }
    const targetForHost =
      priorTarget && computerHostKey(priorTarget) === targetKey ? priorTarget : undefined;
    const frame =
      this.computerState.kind === "frame" &&
      computerHostKey(this.computerState.target) === targetKey &&
      this.computerState.contextEpoch === (this.options.contextEpoch?.value ?? 0)
        ? this.computerState
        : undefined;
    if (needsFrame && !frame) {
      throw new Error(
        "computer: no screenshot of this computer has been taken yet, so there is no display frame to " +
          "target. Take a `screenshot` first (of this computer) before issuing coordinate actions.",
      );
    }
    if (
      needsFrame &&
      explicitScreenIndex !== undefined &&
      explicitScreenIndex !== frame?.target.screenIndex
    ) {
      throw new Error("computer: screenIndex does not match the most recent screenshot frame");
    }
    if (needsFrame && params.input.frameId !== frame?.id) {
      throw new Error(
        "computer: frameId does not match the most recent screenshot result; take a new screenshot",
      );
    }
    const screenIndex =
      explicitScreenIndex ??
      frame?.target.screenIndex ??
      this.heldButtonTarget?.screenIndex ??
      targetForHost?.screenIndex ??
      0;
    // Only native screen coordinates are bound to the validated desktop frame.
    return {
      target: { ...binding.host, screenIndex },
      frame: needsFrame ? frame : undefined,
      capabilities,
    };
  }

  async takeControl(
    resolved: ResolvedComputerTarget,
    toolCallId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    this.assertOpen();
    signal?.throwIfAborted();
    this.setTarget(resolved.target);
    this.observationState = undefined;
    await this.invokeReopeningGateway(resolved.target, {
      command: COMPUTER_ACT_COMMAND,
      commandParams: { action: "__take_control", executionId: this.options.executionId },
      idempotencyKey: nodeToolIdempotencyKey({
        command: COMPUTER_ACT_COMMAND,
        scope: this.options.idempotencyScope,
        toolCallId,
      }),
      signal,
    });
    signal?.throwIfAborted();
  }

  private async invokeReopeningGateway(
    target: ComputerTarget,
    request: Parameters<ComputerBinding["invoke"]>[0],
  ): Promise<unknown> {
    const binding = this.executionTargets.get(computerHostKey(target))!;
    try {
      return await binding.invoke(request);
    } catch (error) {
      if (
        binding.host.host !== "gateway" ||
        !(error instanceof Error) ||
        !GATEWAY_PRE_EFFECT_STALE_ERRORS.has(error.message.replace(/^Error: /u, ""))
      ) {
        throw error;
      }
      const refreshed = await this.refreshGatewayBinding(binding, target, request.signal);
      return await refreshed.invoke(request);
    }
  }

  /**
   * Plain unbound input binds to no frame or observation, so before its single
   * dispatch make sure the retained Gateway binding is still current: a driver
   * retirement retires the retained binding with it, and the input must land
   * on the fresh generation exactly once instead of being retried after a
   * stale refusal. Non-Gateway targets have nothing to re-resolve.
   */
  private async ensureGatewayBindingCurrent(
    binding: ComputerBinding,
    target: ComputerTarget,
    signal?: AbortSignal,
  ): Promise<void> {
    if (binding.host.host !== "gateway") {
      return;
    }
    let refreshed: ComputerBinding;
    try {
      refreshed = await resolveComputerBinding({
        executionId: this.options.executionId,
        target: "gateway",
        gatewayOpts: binding.gatewayOpts,
        signal,
      });
    } catch {
      // Keep the retained binding; its dispatch surfaces real failures.
      return;
    }
    const unchanged =
      computerHostKey(refreshed.host) === computerHostKey(binding.host) &&
      refreshed.capabilities?.provider.generation === binding.capabilities?.provider.generation;
    if (unchanged) {
      return;
    }
    this.setTarget(target);
    this.observationState = undefined;
    this.assertOpen();
    signal?.throwIfAborted();
    this.cleanupBindings.add(binding);
    this.executionTargets.set(computerHostKey(target), refreshed);
    this.bindCapabilities(refreshed);
    if (binding.capabilities?.provider.generation !== refreshed.capabilities?.provider.generation) {
      this.heldButtonTarget = undefined;
    }
  }

  private async refreshGatewayBinding(
    binding: ComputerBinding,
    target: ComputerTarget,
    signal?: AbortSignal,
  ): Promise<ComputerBinding> {
    this.setTarget(target);
    this.observationState = undefined;
    this.assertOpen();
    signal?.throwIfAborted();
    const refreshed = await resolveComputerBinding({
      executionId: this.options.executionId,
      target: "gateway",
      gatewayOpts: binding.gatewayOpts,
      signal,
    });
    this.cleanupBindings.add(binding);
    this.executionTargets.set(computerHostKey(target), refreshed);
    this.assertOpen();
    signal?.throwIfAborted();
    this.bindCapabilities(refreshed);
    if (binding.capabilities?.provider.generation !== refreshed.capabilities?.provider.generation) {
      this.heldButtonTarget = undefined;
    }
    return refreshed;
  }

  async captureScreenshot(
    resolved: ResolvedComputerTarget,
    refWidth: number,
    signal?: AbortSignal,
  ): Promise<ScreenshotCapture> {
    this.assertOpen();
    this.prepareScreenshotTarget(resolved.target);
    const commandParams: ScreenSnapshotParams = {
      executionId: this.options.executionId,
      screenIndex: resolved.target.screenIndex,
      maxWidth: refWidth,
      quality: SCREENSHOT_QUALITY,
      format: "jpeg",
    };
    try {
      const capture = (binding: ComputerBinding) =>
        binding.invoke({
          command: SCREEN_SNAPSHOT_COMMAND,
          commandParams,
          signal,
        });
      const targetKey = computerHostKey(resolved.target);
      const binding = this.executionTargets.get(targetKey)!;
      let payload: unknown;
      try {
        payload = await capture(binding);
      } catch (error) {
        if (
          binding.host.host !== "gateway" ||
          !(error instanceof Error) ||
          !/^(?:Error: )?COMPUTER_STALE_OBSERVATION:/.test(error.message)
        ) {
          throw error;
        }
        const refreshed = await this.refreshGatewayBinding(binding, resolved.target, signal);
        payload = await capture(refreshed);
      }
      const parsed = parseScreenSnapshotResult(payload);
      if (!parsed.displayFrameId) {
        throw new Error(
          "screen.snapshot response missing displayFrameId; update the computer provider before computer use",
        );
      }
      return {
        base64: parsed.base64,
        displayFrameId: parsed.displayFrameId,
        mimeType: imageMimeFromFormat(parsed.format) ?? "image/jpeg",
      };
    } catch (error) {
      this.setTarget(resolved.target);
      throw error;
    }
  }

  async invokeComputerAct(params: {
    resolved: ResolvedComputerTarget;
    wireParams: ComputerActParams;
    toolCallId: string;
    purpose?: "follow-up-observation";
    signal?: AbortSignal;
  }): Promise<ComputerActResult> {
    this.assertOpen();
    const durationMs =
      "durationMs" in params.wireParams && typeof params.wireParams.durationMs === "number"
        ? params.wireParams.durationMs
        : undefined;
    const invokeTimeoutMs = durationMs ? durationMs + 10_000 : undefined;
    params.signal?.throwIfAborted();
    const commandParams: Record<string, unknown> = { ...params.wireParams };
    if (COMPUTER_ACT_V1_ACTION_NAMES.includes(params.wireParams.action)) {
      commandParams.screenIndex = params.resolved.target.screenIndex;
      if (params.resolved.frame?.displayFrameId) {
        commandParams.displayFrameId = params.resolved.frame.displayFrameId;
      }
    }
    const imageCoordinates =
      commandParams.windowRef &&
      commandParams.observationId === this.observationState?.observationId
        ? this.observationState?.imageCoordinates
        : undefined;
    if (imageCoordinates) {
      for (const [x, y] of [
        ["x", "y"],
        ["fromX", "fromY"],
        ["x1", "y1"],
        ["x2", "y2"],
      ] as const) {
        if (typeof commandParams[x] === "number" && typeof commandParams[y] === "number") {
          if (imageCoordinates.kind === "unavailable") {
            throw new Error(
              `${COMPUTER_STALE_OBSERVATION}: take a fresh image observation and retry`,
            );
          }
          commandParams[x] *= imageCoordinates.scaleX;
          commandParams[y] *= imageCoordinates.scaleY;
        }
      }
    }
    const dialogAction =
      "dialogAction" in params.wireParams ? params.wireParams.dialogAction : undefined;
    const isObservation = isComputerObservationAction(params.wireParams.action, dialogAction);
    if (isObservation) {
      this.retainFrame(params.resolved.target);
    } else {
      this.prepareScreenshotTarget(params.resolved.target);
    }
    if (params.purpose === "follow-up-observation") {
      this.observationState = undefined;
    }
    if (params.wireParams.action === "left_mouse_down") {
      this.heldButtonTarget = params.resolved.target;
    }
    const request: Parameters<ComputerBinding["invoke"]>[0] = {
      command: COMPUTER_ACT_COMMAND,
      commandParams,
      timeoutMs: invokeTimeoutMs,
      idempotencyKey: nodeToolIdempotencyKey({
        command: COMPUTER_ACT_COMMAND,
        scope: this.options.idempotencyScope,
        toolCallId: params.toolCallId,
        purpose: params.purpose,
      }),
      signal: params.signal,
    };
    // Plain input binds to no frame or observation, so a pre-effect stale
    // refusal means the Gateway driver retired between calls and the retained
    // binding is retired with it. Reopen the same configured desktop before
    // dispatching once, like a fresh tool would. Frame- or observation-bound
    // input keeps its stale refusal so the caller takes a fresh observation.
    const plainUnboundInput =
      params.resolved.frame === undefined &&
      commandParams.observationId === undefined &&
      commandParams.windowRef === undefined;
    if (plainUnboundInput) {
      // Refresh before the single dispatch so retired-binding input is never
      // replayed after a stale refusal.
      await this.ensureGatewayBindingCurrent(
        this.executionTargets.get(computerHostKey(params.resolved.target))!,
        params.resolved.target,
        request.signal,
      );
    }
    let actResult: ComputerActResult;
    try {
      actResult = parseComputerActPayload(
        isObservation || plainUnboundInput
          ? await this.invokeReopeningGateway(params.resolved.target, request)
          : await this.executionTargets
              .get(computerHostKey(params.resolved.target))!
              .invoke(request),
      );
    } catch (err) {
      if (params.wireParams.action === "left_mouse_down" && isDefinitiveComputerActRejection(err)) {
        this.heldButtonTarget = undefined;
      }
      if (params.wireParams.action === "left_mouse_up" && isButtonAlreadyReleasedError(err)) {
        this.heldButtonTarget = undefined;
        actResult = { ok: true };
      } else {
        this.setTarget(params.resolved.target);
        throw withComputerEnablementHint(err);
      }
    }
    if (params.wireParams.action === "left_mouse_up") {
      this.heldButtonTarget = undefined;
    }
    return actResult;
  }

  async dispose(reason: string): Promise<void> {
    if (this.disposePromise) {
      return await this.disposePromise;
    }
    const executionId = this.options.executionId;
    const context = `runId=${this.options.idempotencyScope ?? "unknown"} executionId=${executionId}`;
    cleanupLog.debug(`Computer disposer started: ${context}`);
    this.disposePromise = this.options
      .getOperationQueue()
      .catch(() => {})
      .then(async () => {
        const targets = [...new Set([...this.executionTargets.values(), ...this.cleanupBindings])];
        this.executionTargets.clear();
        this.cleanupBindings.clear();
        const results = await Promise.allSettled(
          targets.map(async (binding, index) => {
            const leaf = `${context} target=${binding.host.host} binding=${index + 1}`;
            const close = async () => {
              cleanupLog.debug(`Computer close started: ${leaf}`);
              try {
                await binding.invoke({
                  command: COMPUTER_ACT_COMMAND,
                  commandParams: { action: "__close_execution", executionId, reason },
                  idempotencyKey: `computer.close:${executionId}:${computerHostKey(binding.host)}`,
                });
                cleanupLog.debug(`Computer close finished: ${leaf}`);
              } catch (error) {
                cleanupLog.warn(`Computer close failed: ${leaf}`);
                throw error;
              }
            };
            if (!this.options.boundComputerClose) {
              await close();
            } else if (
              !(await settlesWithin(
                runWithSessionControllerCleanup(() => runOutsideAsyncWorkScope(close)),
                COMPUTER_CLOSE_WAIT_MS,
              ))
            ) {
              cleanupLog.warn(
                `Computer close still pending after ${COMPUTER_CLOSE_WAIT_MS}ms: ${leaf}`,
              );
            }
          }),
        );
        const ownsCleanup = (binding: ComputerBinding | undefined) =>
          this.options.transport ||
          binding?.host.host === "gateway" ||
          (binding?.host.host === "node" && binding.host.environmentId !== undefined);
        const failures = results.flatMap((result, index) =>
          result.status === "rejected" && ownsCleanup(targets[index]) ? [result.reason] : [],
        );
        if (failures.length > 0) {
          throw new AggregateError(failures, "computer: session desktop cleanup failed");
        }
      })
      .finally(() => cleanupLog.debug(`Computer disposer finished waiting: ${context}`));
    return await this.disposePromise;
  }
}

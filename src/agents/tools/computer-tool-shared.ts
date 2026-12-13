import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import type {
  ComputerUseCapabilityDescriptor,
  ComputerUseV2ActionName,
} from "../../plugins/computer-use-contract.js";
import type { AgentMessage, AgentToolResult } from "../runtime/index.js";

export const COMPUTER_ACT_COMMAND = "computer.act";
export const SCREEN_SNAPSHOT_COMMAND = "screen.snapshot";

export const COMPUTER_REF_WIDTH = 1280;
export const SCREENSHOT_QUALITY = 0.85;
export const AFTER_ACTION_SCREENSHOT_DELAY_MS = 500;
export const MAX_WAIT_SECONDS = 100;
export const MAX_HOLD_SECONDS = 10;
export const MODEL_OBSERVATION_MAX_ELEMENTS = 200;

export type ComputerToolAction = ComputerUseV2ActionName | "take_control";

const COMPUTER_OBSERVATION_ACTIONS = new Set<string>([
  "screenshot",
  "wait",
  "list_apps",
  "list_windows",
  "get_accessibility_tree",
  "get_cursor_position",
  "get_window_state",
  "zoom",
  "get_browser_state",
  "get_recording_state",
] satisfies ComputerToolAction[]);

// Observations may refresh frame/ref caches, but do not perform setup or input.
// Keep result handling and replay classification on the same action contract.
export function isComputerObservationAction(
  action: string | undefined,
  dialogAction?: unknown,
): boolean {
  return (
    action !== undefined &&
    (COMPUTER_OBSERVATION_ACTIONS.has(action) ||
      (action === "browser_dialog" && dialogAction === "inspect"))
  );
}

/** The owner binds the execution target and revalidates its authority before every dispatch. */
export type ComputerToolTransport = {
  readonly computerUse?: ComputerUseCapabilityDescriptor;
  resolveNode: (
    query?: string,
    signal?: AbortSignal,
  ) => Promise<{ nodeId: string; computerUse?: ComputerUseCapabilityDescriptor }>;
  invoke: (params: {
    nodeId: string;
    command: typeof COMPUTER_ACT_COMMAND | typeof SCREEN_SNAPSHOT_COMMAND;
    commandParams: Record<string, unknown>;
    timeoutMs?: number;
    idempotencyKey?: string;
    signal?: AbortSignal;
  }) => Promise<unknown>;
};

export type ComputerHost =
  | { host: "gateway" }
  | { host: "node"; nodeId: string; environmentId?: string };

export type ComputerTarget = ComputerHost & { screenIndex: number };

export function computerHostKey(target: ComputerHost): string {
  return target.host === "gateway" ? "gateway" : `node:${target.nodeId}`;
}

export function computerTargetDetails(target: ComputerHost) {
  return target.host === "gateway"
    ? { target: "gateway" as const }
    : {
        node: target.nodeId,
        ...(target.environmentId ? { environmentId: target.environmentId } : {}),
      };
}

export type ComputerFrame = {
  target: ComputerTarget;
  id: string;
  displayFrameId: string;
  contextEpoch: number;
};

export type ScreenshotCapture = {
  base64: string;
  displayFrameId: string;
  mimeType: string;
};

export type ComputerObservationState = {
  targetKey: string;
  providerGeneration: string;
  observationId: string;
  imageCoordinates?:
    | { kind: "unavailable" }
    | { kind: "available"; scaleX: number; scaleY: number };
};

export type ComputerContextEpoch = {
  value: number;
  /** Tool result whose screenshot currently authorizes coordinates. */
  frameToolCallId?: string;
  /** Digest of the exact sanitized image the model received for that result. */
  frameImageIdentity?: string;
};

export type ComputerFrameDelivery = (
  toolCallId: string,
  content: AgentToolResult<unknown>["content"],
) => void;

const computerFrameDeliveries = new WeakMap<AgentToolResult<unknown>, ComputerFrameDelivery>();

/** Keep delivery bookkeeping out of tool results and persisted transcript rows. */
export function trackComputerFrameDelivery(
  result: AgentToolResult<unknown>,
  contextEpoch: ComputerContextEpoch,
): void {
  const identity = contextEpoch.frameImageIdentity;
  computerFrameDeliveries.set(result, (toolCallId, content) => {
    if (
      identity !== undefined &&
      contextEpoch.frameImageIdentity === identity &&
      containsComputerFrameImage(content, identity)
    ) {
      contextEpoch.frameToolCallId = toolCallId;
    }
  });
}

export function readComputerFrameDelivery(
  result: AgentToolResult<unknown>,
): ComputerFrameDelivery | undefined {
  return computerFrameDeliveries.get(result);
}

function containsComputerFrameImage(
  content: AgentToolResult<unknown>["content"],
  identity: string | undefined,
): boolean {
  return (
    identity !== undefined &&
    content.some(
      (block) =>
        block.type === "image" &&
        sha256Hex(JSON.stringify([block.mimeType, block.data])) === identity,
    )
  );
}

export function computerFrameImageIdentity(
  content: AgentToolResult<unknown>["content"],
): string | undefined {
  const [image, duplicate] = content.filter((block) => block.type === "image");
  if (!image || duplicate) {
    return undefined;
  }
  return sha256Hex(JSON.stringify([image.mimeType, image.data]));
}

function invalidateComputerFrame(contextEpoch: ComputerContextEpoch): boolean {
  if (contextEpoch.frameToolCallId === undefined && contextEpoch.frameImageIdentity === undefined) {
    return false;
  }
  contextEpoch.value += 1;
  delete contextEpoch.frameToolCallId;
  delete contextEpoch.frameImageIdentity;
  return true;
}

/**
 * Invalidate screenshot coordinates when the final model context no longer
 * contains the image produced by the tracked computer tool result.
 */
export function invalidateComputerFrameIfMissing(params: {
  contextEpoch: ComputerContextEpoch;
  messages: AgentMessage[];
  imagesBlocked?: boolean;
}): boolean {
  const frameToolCallId = params.contextEpoch.frameToolCallId;
  if (frameToolCallId === undefined || params.imagesBlocked) {
    return invalidateComputerFrame(params.contextEpoch);
  }
  const frameMessage = params.messages.findLast(
    (message): message is Extract<AgentMessage, { role: "toolResult" }> =>
      message?.role === "toolResult" && message.toolCallId === frameToolCallId,
  );
  if (
    frameMessage &&
    containsComputerFrameImage(frameMessage.content, params.contextEpoch.frameImageIdentity)
  ) {
    return false;
  }
  return invalidateComputerFrame(params.contextEpoch);
}

export type ResolvedComputerTarget = {
  target: ComputerTarget;
  frame?: ComputerFrame;
  capabilities?: ComputerUseCapabilityDescriptor;
};

import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import type {
  ComputerActParams,
  ComputerUseCapabilityDescriptor,
  ComputerUseV2ActionName,
} from "../../plugins/computer-use-contract.js";
import {
  COMPUTER_ACT_V1_ACTION_NAMES,
  COMPUTER_CONTRACT_MISMATCH,
  COMPUTER_ESCALATION_REASONS,
  COMPUTER_SCROLL_DIRECTIONS,
  COMPUTER_STALE_OBSERVATION,
  COMPUTER_USE_V2_ACTION_NAMES,
} from "../../plugins/computer-use-contract.js";
import { ComputerActParamsSchema } from "../../plugins/computer-use-schemas.js";
import { validateComputerActParams } from "../../plugins/computer-use-validators.generated.js";
import { isStringOption } from "../../utils/string-readers.js";
import { readFiniteNumberParam, readPositiveIntegerParam, readToolStringParam } from "./common.js";
import type { ComputerObservationState, ComputerToolAction } from "./computer-tool-shared.js";
import { MAX_HOLD_SECONDS } from "./computer-tool-shared.js";

const LOCAL_ACTIONS = new Set<ComputerUseV2ActionName>(["screenshot", "wait"]);
const INPUT_ACTIONS = new Set<ComputerUseV2ActionName>(
  COMPUTER_USE_V2_ACTION_NAMES.filter((action) => !LOCAL_ACTIONS.has(action)),
);

const ELEMENT_TARGETABLE_CLICK_ACTIONS = new Set<ComputerToolAction>([
  "left_click",
  "right_click",
  "middle_click",
  "double_click",
  "triple_click",
]);

const COORDINATE_REQUIRED_ACTIONS = new Set<ComputerToolAction>([
  ...ELEMENT_TARGETABLE_CLICK_ACTIONS,
  "mouse_move",
  "left_click_drag",
]);

const COORDINATE_OPTIONAL_ACTIONS = new Set<ComputerToolAction>([
  "scroll",
  "left_mouse_down",
  "left_mouse_up",
]);

const MODIFIER_TEXT_ACTIONS = new Set<ComputerToolAction>([
  ...ELEMENT_TARGETABLE_CLICK_ACTIONS,
  "left_mouse_down",
  "left_mouse_up",
  "scroll",
]);

const POINTER_OR_KEYBOARD_ACTIONS = new Set<ComputerToolAction>(COMPUTER_ACT_V1_ACTION_NAMES);

export function isComputerActAction(action: ComputerToolAction): boolean {
  return action !== "take_control" && INPUT_ACTIONS.has(action);
}

export function computerActionNeedsFrame(
  action: ComputerToolAction,
  input: Record<string, unknown>,
): boolean {
  return (
    !readToolStringParam(input, "windowRef") &&
    !readToolStringParam(input, "elementRef") &&
    (COORDINATE_REQUIRED_ACTIONS.has(action) ||
      (COORDINATE_OPTIONAL_ACTIONS.has(action) && Array.isArray(input.coordinate)))
  );
}

export function canStartComputerExecution(action: ComputerUseV2ActionName): boolean {
  return (
    LOCAL_ACTIONS.has(action) ||
    (!computerActionNeedsFrame(action, {}) &&
      ComputerActParamsSchema.anyOf.some(
        (variant) =>
          variant.properties.action.enum.some((name) => name === action) &&
          !variant.required?.some((key) => key === "observationId"),
      ))
  );
}

function readCoordinate(
  params: Record<string, unknown>,
  key: "coordinate" | "startCoordinate",
): [number, number] | undefined {
  const raw = params[key];
  if (raw === undefined) {
    return undefined;
  }
  if (
    !Array.isArray(raw) ||
    raw.length !== 2 ||
    raw.some((entry) => typeof entry !== "number" || !Number.isInteger(entry) || entry < 0)
  ) {
    throw new Error(`${key} must be a pair of non-negative integers`);
  }
  return [raw[0] as number, raw[1] as number];
}

function copyOptionalStringParams(
  target: Record<string, unknown>,
  input: Record<string, unknown>,
  ...keys: string[]
): void {
  for (const key of keys) {
    const value = readToolStringParam(input, key);
    if (value !== undefined) {
      target[key] = value;
    }
  }
}

function copyOptionalIntegerParam(
  target: Record<string, unknown>,
  input: Record<string, unknown>,
  key: string,
  bounds: { min: number; max: number },
): void {
  const value = readFiniteNumberParam(input, key, bounds);
  if (value === undefined) {
    return;
  }
  if (!Number.isInteger(value)) {
    throw new Error(`${key} must be an integer`);
  }
  target[key] = value;
}

function copyDeliveryMode(target: Record<string, unknown>, input: Record<string, unknown>): void {
  const deliveryMode = normalizeOptionalLowercaseString(input.deliveryMode);
  if (deliveryMode === undefined) {
    return;
  }
  if (deliveryMode !== "background" && deliveryMode !== "foreground") {
    throw new Error("deliveryMode must be background or foreground");
  }
  target.deliveryMode = deliveryMode;
}

function copyOptionalBooleanParam(
  target: Record<string, unknown>,
  input: Record<string, unknown>,
  key: string,
): void {
  const value = input[key];
  if (value === undefined) {
    return;
  }
  if (typeof value !== "boolean") {
    throw new Error(`${key} must be a boolean`);
  }
  target[key] = value;
}

const BROWSER_REFS = ["browserRef", "pageRef"] as const;
const BROWSER_ELEMENT_REFS = [...BROWSER_REFS, "observationId", "elementRef"] as const;
const REQUIRED_STRING_PARAMS: Partial<Record<ComputerToolAction, readonly string[]>> = {
  launch_app: ["app"],
  kill_app: ["app"],
  bring_to_front: ["windowRef"],
  set_value: ["windowRef", "elementRef", "observationId"],
  invoke_menu: ["windowRef"],
  zoom: ["windowRef", "observationId"],
  browser_prepare: ["windowRef"],
  browser_navigate: [...BROWSER_REFS, "url"],
  browser_click: [...BROWSER_REFS, "observationId"],
  browser_type: BROWSER_ELEMENT_REFS,
  browser_dialog: [...BROWSER_REFS, "dialogAction"],
  browser_set_input_files: BROWSER_ELEMENT_REFS,
  browser_download: BROWSER_ELEMENT_REFS,
  browser_pointer: [...BROWSER_REFS, "observationId", "pointerAction"],
};

export function buildComputerActParams(params: {
  action: ComputerToolAction;
  input: Record<string, unknown>;
  executionId: string;
  refWidth: number;
}): ComputerActParams {
  const { action, input } = params;
  const wire: Record<string, unknown> = { action, executionId: params.executionId };
  if (POINTER_OR_KEYBOARD_ACTIONS.has(action)) {
    wire.refWidth = params.refWidth;
  }
  const elementRef = readToolStringParam(input, "elementRef");
  const coordinateRequired =
    COORDINATE_REQUIRED_ACTIONS.has(action) &&
    !(elementRef && ELEMENT_TARGETABLE_CLICK_ACTIONS.has(action));
  if (coordinateRequired || COORDINATE_OPTIONAL_ACTIONS.has(action)) {
    const coordinate = readCoordinate(input, "coordinate");
    if (!coordinate && coordinateRequired) {
      throw new Error(`coordinate [x, y] required for ${action}`);
    }
    if (coordinate) {
      wire.x = coordinate[0];
      wire.y = coordinate[1];
    }
  }
  const modifiers =
    MODIFIER_TEXT_ACTIONS.has(action) && typeof input.text === "string" ? input.text.trim() : "";
  if (modifiers) {
    wire.modifiers = modifiers;
  }
  for (const key of REQUIRED_STRING_PARAMS[action] ?? []) {
    wire[key] = readToolStringParam(input, key, { required: true });
  }
  switch (action) {
    case "left_click_drag": {
      const start = readCoordinate(input, "startCoordinate");
      if (!start) {
        throw new Error("startCoordinate [x, y] required for left_click_drag");
      }
      wire.fromX = start[0];
      wire.fromY = start[1];
      break;
    }
    case "scroll": {
      const direction = normalizeOptionalLowercaseString(input.scrollDirection);
      if (!isStringOption(direction, COMPUTER_SCROLL_DIRECTIONS)) {
        throw new Error("scrollDirection up|down|left|right required for scroll");
      }
      wire.scrollDirection = direction;
      const amount = readPositiveIntegerParam(input, "scrollAmount") ?? 3;
      wire.scrollAmount = Math.min(100, amount);
      break;
    }
    case "type": {
      const text = typeof input.text === "string" ? input.text : "";
      if (!text) {
        throw new Error("text required for type");
      }
      wire.text = text;
      break;
    }
    case "key":
    case "hold_key": {
      wire.keys = readToolStringParam(input, "text", { required: true });
      if (action === "hold_key") {
        const seconds =
          readFiniteNumberParam(input, "duration", {
            min: 0,
            minExclusive: true,
            max: MAX_HOLD_SECONDS,
            message: `duration must be >0 and <=${MAX_HOLD_SECONDS} seconds for hold_key`,
          }) ?? 1;
        wire.durationMs = Math.round(seconds * 1000);
      }
      break;
    }
    case "get_accessibility_tree":
    case "get_window_state": {
      const windowRef = readToolStringParam(input, "windowRef", {
        required: action === "get_window_state",
      });
      if (windowRef !== undefined) {
        wire.windowRef = windowRef;
      }
      if (action === "get_window_state") {
        copyOptionalBooleanParam(wire, input, "includeScreenshot");
        if (wire.includeScreenshot === true) {
          delete wire.includeScreenshot;
        }
      }
      copyOptionalStringParams(wire, input, "query");
      copyOptionalIntegerParam(wire, input, "depth", { min: 0, max: 64 });
      copyOptionalIntegerParam(wire, input, "maxElements", { min: 1, max: 2_000 });
      break;
    }
    case "run_steps": {
      const batch = {
        ...wire,
        windowRef: input.windowRef,
        observationId: input.observationId,
        steps: input.steps,
      };
      if (
        !validateComputerActParams(batch) ||
        input.deliveryMode !== undefined ||
        input.elementRef !== undefined
      ) {
        throw new Error(
          "run_steps needs windowRef, observationId and 1–64 text or click steps. Place element references inside each step. Omit deliveryMode.",
        );
      }
      return batch;
    }
    case "set_value": {
      wire.value = readToolStringParam(input, "value", {
        required: true,
        allowEmpty: true,
        trim: false,
      });
      copyDeliveryMode(wire, input);
      break;
    }
    case "invoke_menu": {
      const path = input.path;
      if (
        !Array.isArray(path) ||
        path.length < 1 ||
        path.length > 16 ||
        path.some((segment) => typeof segment !== "string" || !segment.trim())
      ) {
        throw new Error("path must contain 1-16 non-empty menu labels");
      }
      wire.path = path;
      copyDeliveryMode(wire, input);
      break;
    }
    case "zoom": {
      for (const key of ["x1", "y1", "x2", "y2"] as const) {
        const value = readFiniteNumberParam(input, key, { min: 0 });
        if (value === undefined) {
          throw new Error(`${key} required for zoom`);
        }
        wire[key] = value;
      }
      break;
    }
    case "get_browser_state": {
      const windowRef = readToolStringParam(input, "windowRef");
      if (windowRef) {
        wire.windowRef = windowRef;
        break;
      }
      for (const key of BROWSER_REFS) {
        wire[key] = readToolStringParam(input, key, { required: true });
      }
      copyOptionalStringParams(
        wire,
        input,
        "snapshotFormat",
        "elementRef",
        "observationId",
        "query",
        "continuation",
      );
      copyOptionalBooleanParam(wire, input, "includeScreenshot");
      break;
    }
    case "browser_prepare": {
      copyOptionalStringParams(wire, input, "profile", "profileName");
      break;
    }
    case "browser_click": {
      copyOptionalStringParams(wire, input, "elementRef", "inputRoute");
      const coordinate = readCoordinate(input, "coordinate");
      if (coordinate) {
        wire.x = coordinate[0];
        wire.y = coordinate[1];
      }
      break;
    }
    case "browser_type": {
      wire.text = readToolStringParam(input, "text", {
        required: true,
        allowEmpty: true,
        trim: false,
      });
      copyOptionalStringParams(wire, input, "mode");
      copyOptionalBooleanParam(wire, input, "replace");
      break;
    }
    case "browser_dialog": {
      copyOptionalStringParams(wire, input, "dialogRef", "promptText");
      copyDeliveryMode(wire, input);
      break;
    }
    case "browser_set_input_files": {
      const resourceHandles = input.resourceHandles;
      if (
        !Array.isArray(resourceHandles) ||
        resourceHandles.length < 1 ||
        resourceHandles.length > 32 ||
        resourceHandles.some((handle) => typeof handle !== "string" || !handle)
      ) {
        throw new Error("resourceHandles must contain 1-32 opaque resource handles");
      }
      wire.resourceHandles = resourceHandles;
      break;
    }
    case "browser_pointer": {
      copyOptionalStringParams(wire, input, "inputRoute", "elementRef", "destinationElementRef");
      const coordinate = readCoordinate(input, "coordinate");
      if (coordinate) {
        wire.x = coordinate[0];
        wire.y = coordinate[1];
      }
      const destination = input.destinationCoordinate;
      if (destination !== undefined) {
        if (
          !Array.isArray(destination) ||
          destination.length !== 2 ||
          destination.some((value) => typeof value !== "number" || !Number.isFinite(value))
        ) {
          throw new Error("destinationCoordinate must be a pair of finite numbers");
        }
        wire.toX = destination[0];
        wire.toY = destination[1];
      }
      for (const key of ["deltaX", "deltaY"] as const) {
        const value = readFiniteNumberParam(input, key);
        if (value !== undefined) {
          wire[key] = value;
        }
      }
      break;
    }
    case "escalate_scope": {
      const reason = readToolStringParam(input, "reason", { required: true });
      if (!isStringOption(reason, COMPUTER_ESCALATION_REASONS)) {
        throw new Error("reason must be a supported escalation reason");
      }
      wire.reason = reason;
      break;
    }
    case "start_recording": {
      copyOptionalBooleanParam(wire, input, "recordVideo");
      break;
    }
    case "replay_trajectory": {
      wire.resourceHandle = readToolStringParam(input, "resourceHandle", { required: true });
      copyOptionalIntegerParam(wire, input, "delayMs", { min: 0, max: 10_000 });
      copyOptionalBooleanParam(wire, input, "stopOnError");
      break;
    }
    default:
      break;
  }
  if (POINTER_OR_KEYBOARD_ACTIONS.has(action)) {
    copyOptionalStringParams(wire, input, "windowRef", "elementRef", "observationId");
    copyDeliveryMode(wire, input);
  }
  return wire as ComputerActParams;
}

export function validateCapabilityBoundInput(params: {
  action: ComputerUseV2ActionName;
  input: Record<string, unknown>;
  targetKey: string;
  capabilities?: ComputerUseCapabilityDescriptor;
  observationState?: ComputerObservationState;
}): void {
  const { capabilities, input } = params;
  const windowRef = readToolStringParam(input, "windowRef");
  const browserRef = readToolStringParam(input, "browserRef");
  const pageRef = readToolStringParam(input, "pageRef");
  const elementRef = readToolStringParam(input, "elementRef");
  const observationId = readToolStringParam(input, "observationId");
  const deliveryMode = normalizeOptionalLowercaseString(input.deliveryMode);
  if (
    LOCAL_ACTIONS.has(params.action) &&
    (windowRef || browserRef || pageRef || elementRef || observationId)
  ) {
    const observations = ["get_window_state", "get_browser_state"].filter((action) =>
      capabilities?.actions.some((available) => available === action),
    );
    throw new Error(
      `COMPUTER_INVALID_REQUEST: ${params.action} captures a desktop screen; remove target and observation references.` +
        (observations.length
          ? ` Use ${observations.join(" or ")} for a targeted observation.`
          : ""),
    );
  }
  for (const [target, reference] of [
    ["window", windowRef],
    ["element", elementRef],
    ["browser", browserRef || pageRef],
  ] as const) {
    if (reference && !capabilities?.targets.includes(target)) {
      throw new Error(
        `${COMPUTER_CONTRACT_MISMATCH}: selected computer has no ${target} target support`,
      );
    }
  }
  if (deliveryMode && !capabilities?.deliveryModes.some((mode) => mode === deliveryMode)) {
    throw new Error(
      `${COMPUTER_CONTRACT_MISMATCH}: selected computer does not advertise ${deliveryMode} delivery`,
    );
  }
  if (elementRef && !observationId) {
    throw new Error(`${COMPUTER_STALE_OBSERVATION}: elementRef requires observationId`);
  }
  if (!observationId) {
    return;
  }
  if (
    !params.observationState ||
    params.observationState.targetKey !== params.targetKey ||
    params.observationState.providerGeneration !== capabilities?.provider.generation ||
    params.observationState.observationId !== observationId
  ) {
    throw new Error(`${COMPUTER_STALE_OBSERVATION}: take a fresh observation and retry`);
  }
}

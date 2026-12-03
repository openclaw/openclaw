import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  parseComputerActParamsJSON,
  parseScreenSnapshotParamsJSON,
  type ComputerActParams,
  type ComputerUseProvider,
} from "openclaw/plugin-sdk/computer-use";
import { KeyedAsyncQueue } from "openclaw/plugin-sdk/keyed-async-queue";
import { canonicalizeBase64 } from "openclaw/plugin-sdk/media-runtime";
import { resolvePreferredOpenClawTmpDir } from "openclaw/plugin-sdk/temp-path";
import { createRastermill } from "rastermill";
import { z } from "zod";
import type { CuaComputerActParams } from "./action-targets.js";
import { CLICK_ACTIONS, normalizeModifiers, parseKeyChord, scalePoint } from "./actions.js";
import {
  ClickButton,
  ScrollDirection,
  createCuaDriver,
  type CuaDriverSession,
  type CuaToolResult,
} from "./driver-client.js";
import {
  actionEnvelope,
  CUA_WIRE_ACTION_NAMES,
  platformActions,
  projectedToolDetails,
} from "./driver-result.js";
import { createLazyCuaExecutionResources } from "./execution-resources.js";
import type { CuaExecutionState } from "./execution-state.js";
import {
  adoptGeneration,
  issueFrame,
  invalidateDesktopFrames,
  verifyFrame,
  type CuaDesktopGeometry,
  type CuaFrameState,
  type CuaLastFrame,
  type CuaScreenSize,
} from "./frame.js";
import { createCuaMcpDriver } from "./mcp-driver-client.js";
import { closeRecordingExecution } from "./recording-actions.js";
import { handleWindowAct } from "./window-actions.js";

const AVAILABILITY_POLL_MS = 5_000;
// Rastermill enforces inputPixels before resizing, so this must clear the native
// capture, not the delivered frame. 8K (7680x4320 = ~33.2M) is a valid primary
// display; budget above it so full-resolution snapshots reach the downscaler.
const MAX_IMAGE_PIXELS = 40_000_000;
const CUA_DRIVER_ENDPOINT_ENV = "OPENCLAW_CUA_DRIVER_ENDPOINT";

const CuaDriverEndpointSchema = z.strictObject({
  v: z.literal(1),
  socketPath: z.string(),
  binaryPath: z.string(),
});

const DesktopStateSchema = z.object({
  platform: z.string().min(1),
  display: z.string().min(1),
  screenshot_width: z.number().int().positive(),
  screenshot_height: z.number().int().positive(),
  screen_width: z.number().int().positive(),
  screen_height: z.number().int().positive(),
  scale_factor: z.number().positive(),
});

const ScreenSizeSchema = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  scale_factor: z.number().positive(),
});

function resolveMacOsMcpEndpoint(
  env: NodeJS.ProcessEnv,
): { socketPath: string; binaryPath: string } | undefined {
  const rawEndpoint = env[CUA_DRIVER_ENDPOINT_ENV];
  if (!rawEndpoint || Buffer.byteLength(rawEndpoint, "utf8") > 4 * 1024) {
    return undefined;
  }
  try {
    const rawValue: unknown = JSON.parse(rawEndpoint);
    const parsed = CuaDriverEndpointSchema.safeParse(rawValue);
    if (!parsed.success) {
      return undefined;
    }
    const { socketPath, binaryPath } = parsed.data;
    if (
      socketPath.includes("\0") ||
      binaryPath.includes("\0") ||
      !path.isAbsolute(socketPath) ||
      !path.isAbsolute(binaryPath)
    ) {
      return undefined;
    }
    fs.accessSync(binaryPath, fs.constants.X_OK);
    return { socketPath, binaryPath };
  } catch {
    return undefined;
  }
}

function assertPrimaryDisplay(screenIndex: number | undefined): void {
  if (screenIndex !== undefined && screenIndex !== 0) {
    throw new Error(
      "COMPUTER_UNSUPPORTED_DISPLAY: cua-driver controls only the primary display (screenIndex 0)",
    );
  }
}

function assertToolSuccess(result: CuaToolResult, tool: string): CuaToolResult {
  if (result.isError) {
    const code = result.errorCode
      ? `COMPUTER_REFUSED_${result.errorCode}`
      : "COMPUTER_DRIVER_ERROR";
    throw new Error(`${code}: ${result.text || `${tool} failed`}`);
  }
  return result;
}

function structuredContent(result: CuaToolResult, tool: string): Record<string, unknown> {
  return projectedToolDetails(assertToolSuccess(result, tool), tool);
}

function desktopGeometry(result: CuaToolResult): CuaDesktopGeometry {
  const parsed = DesktopStateSchema.safeParse(structuredContent(result, "get_desktop_state"));
  if (!parsed.success) {
    throw new Error("COMPUTER_DRIVER_ERROR: invalid get_desktop_state geometry");
  }
  return {
    platform: parsed.data.platform,
    display: parsed.data.display,
    screenWidth: parsed.data.screen_width,
    screenHeight: parsed.data.screen_height,
    scaleFactor: parsed.data.scale_factor,
    screenshotWidth: parsed.data.screenshot_width,
    screenshotHeight: parsed.data.screenshot_height,
  };
}

function desktopPng(result: CuaToolResult): Buffer {
  const image = result.images.find((entry) => entry.mimeType === "image/png");
  if (!image) {
    throw new Error("COMPUTER_DRIVER_ERROR: get_desktop_state returned no PNG image");
  }
  const canonicalPng = canonicalizeBase64(image.dataBase64);
  if (!canonicalPng) {
    throw new Error("COMPUTER_DRIVER_ERROR: get_desktop_state returned malformed PNG base64");
  }
  return Buffer.from(canonicalPng, "base64");
}

function screenSize(result: CuaToolResult): CuaScreenSize {
  const parsed = ScreenSizeSchema.safeParse(structuredContent(result, "get_screen_size"));
  if (!parsed.success) {
    throw new Error("COMPUTER_DRIVER_ERROR: invalid get_screen_size geometry");
  }
  return {
    width: parsed.data.width,
    height: parsed.data.height,
    scaleFactor: parsed.data.scale_factor,
  };
}

function resolveImageCommand(command: string, env: NodeJS.ProcessEnv): string | null {
  const names =
    process.platform === "win32" && !path.extname(command)
      ? [command, `${command}.exe`, `${command}.cmd`]
      : [command];
  for (const entry of (env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    for (const name of names) {
      const candidate = path.resolve(entry, name);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // Continue through PATH.
      }
    }
  }
  return null;
}

function createImageProcessor(env: NodeJS.ProcessEnv) {
  return createRastermill({
    execution: "auto",
    limits: { inputPixels: MAX_IMAGE_PIXELS, outputPixels: MAX_IMAGE_PIXELS },
    temp: { rootDir: resolvePreferredOpenClawTmpDir(), prefix: "openclaw-cua-computer-" },
    commandResolver: (command) => resolveImageCommand(command, env),
  });
}

function clickArgs(
  platform: NodeJS.Platform,
  frame: CuaLastFrame,
  params: CuaComputerActParams,
  button: "left" | "right" | "middle",
  count: 1 | 2 | 3,
) {
  const point = scalePoint(frame, params.x, params.y, params.action);
  const modifiers = normalizeModifiers(params.modifiers, platform);
  if (modifiers.length > 0) {
    throw new Error(
      "COMPUTER_UNSUPPORTED_ACTION: modifier-held desktop clicks are unsupported by cua-driver",
    );
  }
  return {
    ...point,
    button: { left: ClickButton.Left, right: ClickButton.Right, middle: ClickButton.Middle }[
      button
    ],
    count,
  };
}

async function currentFrame(
  driver: CuaDriverSession,
  frameState: CuaFrameState,
  params: CuaComputerActParams,
  signal?: AbortSignal,
  assertAuthority?: () => void,
): Promise<CuaLastFrame> {
  const current = screenSize(await driver.getScreenSize(signal, assertAuthority));
  assertAuthority?.();
  if (driver.generation !== frameState.generation) {
    invalidateDesktopFrames(frameState);
    throw new Error("COMPUTER_STALE_FRAME: the computer driver reconnected; take a new screenshot");
  }
  return verifyFrame(frameState, params.displayFrameId, current, params.refWidth);
}

async function handleDesktopAct(
  platform: NodeJS.Platform,
  driver: CuaDriverSession,
  frameState: CuaFrameState,
  params: ComputerActParams,
  signal?: AbortSignal,
  assertAuthority?: () => void,
): Promise<string> {
  // `wait` is local pacing in core and never reaches the native wire.
  if (!(CUA_WIRE_ACTION_NAMES as readonly string[]).includes(params.action)) {
    throw new Error(`COMPUTER_UNSUPPORTED_ACTION: ${params.action}`);
  }
  const desktopParams = params as CuaComputerActParams;
  assertPrimaryDisplay(desktopParams.screenIndex);
  if (desktopParams.action === "hold_key") {
    throw new Error("COMPUTER_UNSUPPORTED_ACTION: hold_key; this driver supports key taps only");
  }
  if (desktopParams.action === "left_mouse_down" || desktopParams.action === "left_mouse_up") {
    throw new Error(
      `COMPUTER_UNSUPPORTED_ACTION: ${desktopParams.action}; ` +
        (platform === "linux"
          ? "requires a background window pixel target with windowRef and observationId"
          : "held mouse buttons are unavailable on this platform"),
    );
  }

  // Every action targets the primary desktop, a global SendInput/XTest/wayland_desktop
  // injection that is inherently foreground and ignores delivery_mode (that
  // background-vs-foreground contract is window-targeted only). We deliberately
  // never send delivery_mode.
  let result: CuaToolResult;
  switch (desktopParams.action) {
    case "type": {
      if (!desktopParams.text) {
        throw new Error("COMPUTER_INVALID_REQUEST: text is required for type");
      }
      result = assertToolSuccess(
        await driver.typeText(desktopParams.text, signal, assertAuthority),
        "type_text",
      );
      break;
    }
    case "key": {
      // press_key applies the modifier array on every backend: X11 via XTest,
      // and native Wayland by internally promoting a modifier chord to
      // hotkey_focused. No separate hotkey call is needed for chords.
      const chord = parseKeyChord(desktopParams.keys, platform);
      result = assertToolSuccess(
        await driver.pressKey(chord, signal, assertAuthority),
        "press_key",
      );
      break;
    }
    case "scroll": {
      if (!desktopParams.scrollDirection) {
        throw new Error("COMPUTER_INVALID_REQUEST: scrollDirection is required for scroll");
      }
      if (normalizeModifiers(desktopParams.modifiers, platform).length > 0) {
        throw new Error(
          "COMPUTER_UNSUPPORTED_ACTION: modifier-held scroll is unsupported by cua-driver",
        );
      }
      // Desktop-scope scroll requires explicit coordinates, and they must be
      // frame-authorized like clicks. We deliberately do not synthesize a point
      // from get_cursor_position: that mixes cursor and capture coordinate
      // spaces across X11/Wayland/Windows and would scroll an unverified target.
      const frame = await currentFrame(driver, frameState, desktopParams, signal, assertAuthority);
      const point = scalePoint(frame, desktopParams.x, desktopParams.y, desktopParams.action);
      const direction = {
        up: ScrollDirection.Up,
        down: ScrollDirection.Down,
        left: ScrollDirection.Left,
        right: ScrollDirection.Right,
      }[desktopParams.scrollDirection];
      result = assertToolSuccess(
        await driver.scroll(
          {
            direction,
            // Schema guarantees a positive amount; cap at the driver's max of 50.
            amount: BigInt(Math.min(50, desktopParams.scrollAmount ?? 3)),
            ...point,
          },
          signal,
          assertAuthority,
        ),
        "scroll",
      );
      break;
    }
    default: {
      const frame = await currentFrame(driver, frameState, desktopParams, signal, assertAuthority);
      switch (desktopParams.action) {
        case "left_click":
        case "right_click":
        case "middle_click":
        case "double_click":
        case "triple_click": {
          const { button, count } = CLICK_ACTIONS[desktopParams.action];
          result = assertToolSuccess(
            await driver.click(
              clickArgs(platform, frame, desktopParams, button, count),
              signal,
              assertAuthority,
            ),
            "click",
          );
          break;
        }
        case "mouse_move": {
          const point = scalePoint(frame, desktopParams.x, desktopParams.y, desktopParams.action);
          result = assertToolSuccess(
            await driver.moveCursor(point, signal, assertAuthority),
            "move_cursor",
          );
          break;
        }
        case "left_click_drag": {
          const from = scalePoint(frame, desktopParams.fromX, desktopParams.fromY, "drag start");
          const to = scalePoint(frame, desktopParams.x, desktopParams.y, "drag end");
          result = assertToolSuccess(
            await driver.drag(
              {
                fromX: from.x,
                fromY: from.y,
                toX: to.x,
                toY: to.y,
                // CUA caps desktop drag duration at 10 seconds; clamp rather than
                // rejecting a valid computer.act request at the SDK boundary.
                ...(desktopParams.durationMs === undefined
                  ? {}
                  : { durationMs: BigInt(Math.min(10_000, desktopParams.durationMs)) }),
              },
              signal,
              assertAuthority,
            ),
            "drag",
          );
          break;
        }
        default:
          throw new Error("COMPUTER_UNSUPPORTED_ACTION: unknown action");
      }
    }
  }
  return JSON.stringify(
    actionEnvelope(result, {
      scope: "desktop",
      ...(desktopParams.deliveryMode ? { deliveryModeApplicable: false } : {}),
    }),
  );
}

export function createCuaComputerProvider(): ComputerUseProvider {
  const platform = process.platform;
  const env = process.env;
  const macOsEndpoint = platform === "darwin" ? resolveMacOsMcpEndpoint(env) : undefined;
  const generation = `cua-computer-v2:${randomUUID()}`;
  let ownedAvailabilityDriver: CuaDriverSession | undefined;
  let availabilityDisposal: Promise<void> | undefined;
  let stopped = false;
  const createDriver = macOsEndpoint
    ? () => createCuaMcpDriver({ ...macOsEndpoint, env })
    : createCuaDriver;
  const availabilityDriver = () => {
    if (stopped) {
      throw new Error("COMPUTER_DRIVER_UNAVAILABLE: cua-computer is stopping");
    }
    return (ownedAvailabilityDriver ??= createDriver());
  };
  const disposeAvailabilityDriver = () => {
    stopped = true;
    // Driver disposal is terminal; every stop must observe its actual result.
    return (availabilityDisposal ??= Promise.resolve().then(async () => {
      const current = ownedAvailabilityDriver;
      ownedAvailabilityDriver = undefined;
      await current?.dispose();
    }));
  };
  const imageProcessor = createImageProcessor(env);
  const isSupportedPlatform =
    platform === "linux" || platform === "win32" || macOsEndpoint !== undefined;
  // The app injects the endpoint only after the host-owned daemon socket is
  // accepting connections. Node-host manifests are one-shot, so the validated
  // endpoint is the synchronous macOS readiness lease; invocation still
  // awaits the MCP initialize handshake and fails visibly if it cannot attach.
  const isAvailable = () =>
    macOsEndpoint !== undefined || (isSupportedPlatform && availabilityDriver().isAvailable());

  return {
    id: "cua-computer",
    label: "CUA Computer",
    capabilities: () => ({
      contractVersion: 2,
      provider: {
        id: "cua-computer",
        label: "CUA Computer",
        generation,
      },
      actions: platformActions(platform),
      targets: ["screen", "window", "element", "browser"],
      deliveryModes: ["background", "foreground"],
      observations: ["image", "accessibility", "browser"],
      features: { recording: true, agentCursor: false, multiDisplay: false },
    }),
    isAvailable,
    prepare: async () => {
      if (isSupportedPlatform && macOsEndpoint === undefined && !stopped) {
        await availabilityDriver().prepareAvailability?.();
      }
    },
    watchAvailability: (_context, onChange) => {
      let knownAvailable = isAvailable();
      const timer = setInterval(() => {
        availabilityDriver().resetAvailabilityCache();
        const available = isAvailable();
        if (available !== knownAvailable) {
          knownAvailable = available;
          onChange();
        }
      }, AVAILABILITY_POLL_MS);
      timer.unref?.();
      return () => {
        clearInterval(timer);
        return disposeAvailabilityDriver();
      };
    },
    openExecution: async () => {
      if (stopped) {
        throw new Error("COMPUTER_DRIVER_UNAVAILABLE: cua-computer is stopping");
      }
      const executionDriver = createDriver();
      const resources = createLazyCuaExecutionResources();
      const executionState: CuaExecutionState = { resources, recording: {} };
      const queue = new KeyedAsyncQueue();
      const frameState: CuaFrameState = { generation: executionDriver.generation };
      const prepareExecution = async (signal?: AbortSignal, assertCurrent?: () => void) => {
        const assertAuthority = () => {
          signal?.throwIfAborted();
          assertOpen();
          assertCurrent?.();
        };
        assertAuthority();
        try {
          await executionDriver.prepareExecution?.(signal, assertAuthority);
        } finally {
          // Released recording ownership must not survive an interrupted renewal.
          if (frameState.generation !== executionDriver.generation) {
            executionState.recording.active = undefined;
          }
        }
        // Close/cancellation can arrive while the native health call is pending.
        assertAuthority();
        // Renewal revokes refs before action validation, not after dispatch.
        adoptGeneration(frameState, executionDriver.generation);
      };
      let closing = false;
      let closePromise: Promise<void> | undefined;
      const assertOpen = () => {
        if (closing) {
          throw new Error("COMPUTER_DRIVER_UNAVAILABLE: provider execution is closing");
        }
        if (!isSupportedPlatform) {
          throw new Error(
            platform === "darwin"
              ? `COMPUTER_DRIVER_UNAVAILABLE: cua-computer requires app-provided ${CUA_DRIVER_ENDPOINT_ENV}`
              : "COMPUTER_DRIVER_UNAVAILABLE: cua-computer supports macOS, Windows, and Linux",
          );
        }
      };
      return {
        snapshot: async (paramsJSON, signal, assertCurrent) =>
          await queue.enqueue("execution", async () => {
            assertOpen();
            const params = parseScreenSnapshotParamsJSON(paramsJSON);
            assertPrimaryDisplay(params.screenIndex);
            await prepareExecution(signal, assertCurrent);
            const format = params.format ?? "jpeg";
            const maxWidth = params.maxWidth ?? (format === "png" ? 900 : 1_600);
            const quality = Math.min(1, Math.max(0.05, params.quality ?? 0.72));
            const desktop = await executionDriver.getDesktopState(signal, assertCurrent);
            const geometry = desktopGeometry(desktop);
            // Windows and Linux report capture and input geometry in the same
            // physical-pixel space. macOS intentionally reports logical screen
            // points plus native Retina pixels; its desktop tools consume the
            // native screenshot coordinates and undo that scale internally.
            if (
              platform !== "darwin" &&
              (geometry.screenWidth !== geometry.screenshotWidth ||
                geometry.screenHeight !== geometry.screenshotHeight)
            ) {
              throw new Error(
                "COMPUTER_UNSUPPORTED_DISPLAY: cua-driver reported capture and screen geometry in different pixel spaces",
              );
            }
            const nativePng = desktopPng(desktop);
            let encoded = nativePng;
            let width = geometry.screenshotWidth;
            let height = geometry.screenshotHeight;
            if (format === "jpeg" || Math.max(width, height) > maxWidth) {
              const result = await imageProcessor.encode(nativePng, {
                format,
                ...(format === "jpeg" ? { quality: Math.round(quality * 100) } : {}),
                resize: { maxSide: maxWidth, enlarge: false },
              });
              encoded = result.data;
              width = result.width;
              height = result.height;
            }
            assertCurrent?.();
            adoptGeneration(frameState, executionDriver.generation);
            const displayFrameId = issueFrame(frameState, geometry, {
              width,
              height,
              referenceWidth: maxWidth,
            });
            return JSON.stringify({
              format,
              base64: encoded.toString("base64"),
              displayFrameId,
              screenIndex: 0,
              width,
              height,
            });
          }),
        act: async (paramsJSON, signal, assertCurrent) =>
          await queue.enqueue("execution", async () => {
            assertOpen();
            const params = parseComputerActParamsJSON(paramsJSON);
            await prepareExecution(signal, assertCurrent);
            if (assertCurrent) {
              if (
                ("windowRef" in params && params.windowRef) ||
                ("elementRef" in params && params.elementRef)
              ) {
                throw new Error(
                  "COMPUTER_UNSUPPORTED_ACTION: desktop viewers cannot target windows or elements",
                );
              }
              return await handleDesktopAct(
                platform,
                executionDriver,
                frameState,
                params,
                signal,
                assertCurrent,
              );
            }
            return await handleWindowAct(
              platform,
              executionDriver,
              frameState,
              executionState,
              params,
              handleDesktopAct,
              signal,
            );
          }),
        close: async (reason) => {
          if (closePromise) {
            return await closePromise;
          }
          closing = true;
          closePromise = queue.enqueue("execution", async () => {
            let failure: unknown;
            try {
              await closeRecordingExecution({
                driver: executionDriver,
                state: executionState.recording,
                resources,
                reason,
              });
            } catch (error) {
              failure = error;
            }
            await resources.dispose(reason !== "completion").catch((error: unknown) => {
              failure ??= error;
            });
            await executionDriver.dispose().catch((error: unknown) => {
              failure ??= error;
            });
            if (failure) {
              throw failure instanceof Error
                ? failure
                : new Error("CUA Computer cleanup failed", { cause: failure });
            }
          });
          return await closePromise;
        },
      };
    },
  };
}

import { randomUUID } from "node:crypto";
import { canonicalizeBase64 } from "@openclaw/media-core/base64";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { DEFAULT_IMAGE_MAX_DIMENSION_PX } from "../../agents/image-sanitization.js";
import { COMPUTER_REF_WIDTH, SCREENSHOT_QUALITY } from "../../agents/tools/computer-tool-shared.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { createLocalImageProcessor } from "../../media/image-processor-config.js";
import {
  parseComputerActResult,
  parseScreenSnapshotResult,
  type ComputerActParams,
  type ScreenSnapshotParams,
} from "../../plugins/computer-use-contract.js";
import { markerBits, openReadinessWindow } from "./computer-readiness-window.js";
import type { GatewayComputerService } from "./computer-service.js";
import { openNativeReadinessWindow } from "./native-computer-launch.js";

function containsMarker(pixels: Uint8Array, width: number, bits: string) {
  const rgba = new DataView(pixels.buffer, pixels.byteOffset, pixels.byteLength);
  const cyan = (i: number) =>
    rgba.getUint8(i + 3) > 200 &&
    rgba.getUint8(i) < 100 &&
    rgba.getUint8(i + 1) > 155 &&
    rgba.getUint8(i + 2) > 155;
  for (let row = 0; row < pixels.length; row += width * 4) {
    let previous = -1;
    for (let x = 0; x < width; x++) {
      if (!cyan(row + x * 4)) {
        continue;
      }
      const start = x;
      while (x + 1 < width && cyan(row + (x + 1) * 4)) {
        x++;
      }
      const center = (start + x) / 2;
      const pitch = (center - previous) / (bits.length + 1);
      if (previous >= 0 && pitch >= 2) {
        let matched = true;
        for (let bit = 0; bit < bits.length; bit++) {
          const p = row + 4 * Math.round(previous + (bit + 1) * pitch);
          const light = rgba.getUint8(p) + rgba.getUint8(p + 1) + rgba.getUint8(p + 2);
          if (rgba.getUint8(p + 3) < 200 || (bits[bit] === "1" ? light > 300 : light < 465)) {
            matched = false;
            break;
          }
        }
        if (matched) {
          return true;
        }
      }
      previous = center;
    }
  }
  return false;
}

type Step =
  | "provider"
  | "unsupported"
  | "window"
  | "capture"
  | "click"
  | "focus"
  | "type"
  | "readback"
  | "cancelled"
  | "timeout"
  | "cleanup";
export type ComputerReadiness = { ready: true } | { ready: false; step: Step };

export async function checkGatewayComputerReadiness(options: {
  computer: Pick<GatewayComputerService, "status" | "invoke">;
  assertCurrent(): void;
  signal: AbortSignal;
  env: NodeJS.ProcessEnv;
}): Promise<ComputerReadiness> {
  const x11 =
    process.platform === "linux" &&
    options.env.XDG_SESSION_TYPE === "x11" &&
    Boolean(options.env.DISPLAY) &&
    !options.env.WAYLAND_DISPLAY &&
    (!options.env.GDK_BACKEND || options.env.GDK_BACKEND === "x11");
  const timeoutMs = resolveTimeoutMs("desktop.readiness", 60_000);
  const deadline = AbortSignal.timeout(timeoutMs);
  const cancelled = AbortSignal.any([options.signal, deadline]);
  const executionId = randomUUID();
  const title = "OpenClaw Desktop Check " + randomUUID();
  const field = randomUUID().slice(0, 12);
  let step: Step = "provider";
  let fixture: ReturnType<typeof openReadinessWindow> | undefined;
  let release: (() => Promise<void>) | undefined;
  const assertCurrent = () => {
    cancelled.throwIfAborted();
    options.assertCurrent();
    fixture?.lost.throwIfAborted();
  };
  let verified: boolean;
  try {
    assertCurrent();
    const status = await racePromiseWithAbortSignal(
      options.computer.status({ probe: true, signal: cancelled }),
      cancelled,
    );
    const caps = status.computerUse;
    if (!status.configured || !status.available || !caps) {
      return { ready: false, step };
    }
    if (
      caps.provider.id !== "cua-computer" ||
      !caps.targets.includes("screen") ||
      !caps.actions.includes("screenshot") ||
      !caps.targets.includes("window") ||
      !caps.targets.includes("element") ||
      !caps.deliveryModes.includes("background") ||
      (x11 && !caps.deliveryModes.includes("foreground")) ||
      !caps.observations.includes("image") ||
      !caps.observations.includes("accessibility") ||
      !(
        ["list_windows", "get_window_state", "left_click", x11 ? "set_value" : "key"] as const
      ).every((action) => caps.actions.includes(action))
    ) {
      return { ready: false, step: "unsupported" };
    }
    step = "window";
    assertCurrent();
    fixture =
      process.platform === "darwin"
        ? openReadinessWindow({ title, field, env: options.env }, timeoutMs)
        : await openNativeReadinessWindow(
            { title, field, signal: cancelled, assertCurrent },
            (input) => openReadinessWindow(input, timeoutMs),
          );
    const signal = AbortSignal.any([cancelled, fixture.lost]);
    await racePromiseWithAbortSignal(fixture.ready, signal);
    const request = {
      owner: executionId,
      generation: caps.provider.generation,
      assertCurrent,
    } as const;
    const invoke = async (params: ComputerActParams | ScreenSnapshotParams) => {
      assertCurrent();
      const action = "action" in params ? params.action : undefined;
      const raw = await racePromiseWithAbortSignal(
        options.computer.invoke({
          ...request,
          command: action ? "computer.act" : "screen.snapshot",
          signal: x11 && action === "get_window_state" ? cancelled : signal,
          idempotencyKey: randomUUID(),
          params: { ...params, executionId },
        }),
        signal,
      );
      assertCurrent();
      return raw;
    };
    const act = async (params: ComputerActParams) => {
      const result = parseComputerActResult(await invoke(params));
      if (!result.ok || result.escalation || result.effect === "suspected_noop") {
        throw new Error("Desktop action not confirmed");
      }
      return result;
    };
    release = async () => {
      const result = await options.computer.invoke({
        ...request,
        command: "computer.act",
        idempotencyKey: randomUUID(),
        params: { executionId, action: "__close_execution" },
      });
      if (!isRecord(result) || result.ok !== true) {
        throw new Error("Execution release not confirmed");
      }
    };
    const windows = (await act({ action: "list_windows" })).details?.windows;
    const matches = Array.isArray(windows)
      ? windows.filter(isRecord).filter((w) => w.title === title)
      : [];
    const windowRef = matches[0]?.windowRef;
    if (
      matches.length !== 1 ||
      typeof windowRef !== "string" ||
      !windowRef ||
      matches[0]?.minimized === true ||
      matches[0]?.isOnScreen === false
    ) {
      throw new Error("Missing test window");
    }
    const processor = createLocalImageProcessor("internal");
    const verifyImage = async ({ base64, format }: { base64?: string; format?: string }) => {
      const data = base64 && canonicalizeBase64(base64);
      const bytes = data && Buffer.from(data, "base64");
      if (!bytes || !format || (await processor.probe(bytes))?.format !== format) {
        throw new Error("Invalid desktop image");
      }
      const { default: photon } = await import("@silvia-odwyer/photon-node");
      assertCurrent();
      const image = photon.PhotonImage.new_from_byteslice(bytes);
      try {
        if (!containsMarker(image.get_raw_pixels(), image.get_width(), markerBits(field))) {
          throw new Error("Test window not visible");
        }
      } finally {
        image.free();
      }
    };
    const seen = new Set<string>();
    const observe = async (expected: string) => {
      const includeScreenshot = seen.size === 0;
      const { observation, details } = await act({
        action: "get_window_state",
        windowRef,
        includeScreenshot,
      });
      const fields = observation?.elements?.filter((e) =>
        /^(?:AX)?(?:text[ _-]?(?:field|box)?|entry|edit|editable text)$/iu.test(e.role),
      );
      const entry = fields?.[0];
      if (
        observation?.kind !== "window" ||
        !observation.observationId ||
        seen.has(observation.observationId) ||
        details?.degraded ||
        details?.screenshotError ||
        !entry ||
        fields?.length !== 1 ||
        entry.label !== field ||
        entry.bounds.width <= 0 ||
        entry.bounds.height <= 0 ||
        (entry.value ?? "") !== expected
      ) {
        throw new Error("Test field not verified");
      }
      if (includeScreenshot) {
        await verifyImage(observation);
      }
      seen.add(observation.observationId);
      return {
        windowRef,
        elementRef: entry.elementRef,
        observationId: observation.observationId,
        deliveryMode: "background",
      } as const;
    };
    step = "capture";
    const target = await observe("");
    const snapshot = parseScreenSnapshotResult(
      await invoke({
        screenIndex: 0,
        format: "jpeg",
        maxWidth: Math.min(COMPUTER_REF_WIDTH, DEFAULT_IMAGE_MAX_DIMENSION_PX),
        quality: SCREENSHOT_QUALITY,
      }),
    );
    if (!snapshot.displayFrameId) {
      throw new Error("Missing desktop frame");
    }
    await verifyImage(snapshot);
    assertCurrent();
    step = "click";
    const nativeClick = process.platform === "darwin" || process.platform === "win32";
    if (x11 || nativeClick) {
      const armed = await racePromiseWithAbortSignal(
        Promise.race([fixture.focused.then(() => false), fixture.armClick().then(() => true)]),
        signal,
      );
      if (!armed) {
        throw new Error("Test field focused before click");
      }
    }
    const click = await act({
      action: "left_click",
      ...target,
      deliveryMode: x11 ? "foreground" : "background",
    });
    step = "focus";
    const clicked = await racePromiseWithAbortSignal(fixture.focused, signal);
    if (nativeClick && !clicked && click.effect !== "confirmed") {
      step = "click";
      throw new Error("Test field click not verified");
    }
    let value = "";
    for (const keys of "ok") {
      const current = await observe(value);
      step = "type";
      await act(
        x11
          ? { action: "set_value", ...current, value: value + keys }
          : { action: "key", ...current, keys },
      );
      value += keys;
      step = "readback";
    }
    await observe(value);
    await racePromiseWithAbortSignal(fixture.verified, signal);
    assertCurrent();
    verified = true;
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.startsWith("COMPUTER_REFUSED_background_unavailable:")
    ) {
      step = "unsupported";
    }
    verified = false;
  }
  try {
    const results = await racePromiseWithAbortSignal(
      Promise.allSettled([fixture?.close(), release?.()]),
      AbortSignal.timeout(resolveTimeoutMs("desktop.readiness-cleanup", 35_000)),
    );
    if (results.some((result) => result.status === "rejected")) {
      return { ready: false, step: "cleanup" };
    }
  } catch {
    return { ready: false, step: "cleanup" };
  }
  if (options.signal.aborted || (!verified && deadline.aborted)) {
    return { ready: false, step: options.signal.aborted ? "cancelled" : "timeout" };
  }
  if (!verified) {
    return { ready: false, step };
  }
  try {
    options.assertCurrent();
    return { ready: true };
  } catch {
    return { ready: false, step: "cancelled" };
  }
}

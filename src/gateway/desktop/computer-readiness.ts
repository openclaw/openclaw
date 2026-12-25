import { randomUUID } from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import {
  parseComputerActResult,
  type ComputerActParams,
} from "../../plugins/computer-use-contract.js";
import { openReadinessWindow } from "./computer-readiness-window.js";
import type { GatewayComputerService } from "./computer-service.js";
import { openNativeReadinessWindow } from "./native-computer-launch.js";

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
  const deadline = AbortSignal.timeout(60_000);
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
      options.computer.status({ probe: true }),
      cancelled,
    );
    const caps = status.computerUse;
    if (!status.configured || !status.available || !caps) {
      return { ready: false, step };
    }
    if (
      caps.provider.id !== "cua-computer" ||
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
        ? openReadinessWindow({ title, field, env: options.env })
        : await openNativeReadinessWindow(
            { title, field, signal: cancelled, assertCurrent },
            openReadinessWindow,
          );
    const signal = AbortSignal.any([cancelled, fixture.lost]);
    await racePromiseWithAbortSignal(fixture.ready, signal);
    const request = {
      owner: executionId,
      generation: caps.provider.generation,
      command: "computer.act",
      assertCurrent,
    } as const;
    const act = async (params: ComputerActParams) => {
      assertCurrent();
      const raw = await racePromiseWithAbortSignal(
        options.computer.invoke({
          ...request,
          signal: x11 && params.action === "get_window_state" ? cancelled : signal,
          idempotencyKey: randomUUID(),
          params: { ...params, executionId },
        }),
        signal,
      );
      assertCurrent();
      const result = parseComputerActResult(raw);
      if (!result.ok || result.escalation || result.effect === "suspected_noop") {
        throw new Error("Desktop action not confirmed");
      }
      return result;
    };
    release = async () => {
      const result = await options.computer.invoke({
        ...request,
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
    const seen = new Set<string>();
    const observe = async (expected: string) => {
      const { observation, details } = await act({
        action: "get_window_state",
        windowRef,
        includeScreenshot: true,
      });
      const fields = observation?.elements?.filter((e) =>
        /^(?:AX)?(?:text[ _-]?(?:field|box)?|entry|edit|editable text)$/iu.test(e.role),
      );
      const entry = fields?.[0];
      if (
        observation?.kind !== "window" ||
        !observation.observationId ||
        seen.has(observation.observationId) ||
        !observation.base64 ||
        !observation.format ||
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
      AbortSignal.timeout(35_000),
    );
    if (results.some((result) => result.status === "rejected")) {
      return { ready: false, step: "cleanup" };
    }
  } catch {
    return { ready: false, step: "cleanup" };
  }
  if (cancelled.aborted) {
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

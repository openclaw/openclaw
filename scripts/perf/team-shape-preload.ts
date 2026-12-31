import type { ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isRecord } from "../../packages/normalization-core/src/record-coerce.ts";
import type { StressRun } from "./team-shape-stress-report.ts";

export type SrePreload = { mode: "heap-limit" | "root-pileup" | "unverified"; sha256: string };
export function resolveSrePreload(file: string | undefined): SrePreload | undefined {
  if (!file) {
    return undefined;
  }
  const actual = realpathSync(file);
  const mode =
    actual === fileURLToPath(new URL("./sre-heap-ballast-preload.mjs", import.meta.url))
      ? "heap-limit"
      : actual === fileURLToPath(new URL("./sre-root-leak-preload.mjs", import.meta.url))
        ? "root-pileup"
        : "unverified";
  return { mode, sha256: createHash("sha256").update(readFileSync(actual)).digest("hex") };
}

export function controlSrePreload(child: ChildProcess, action: "prepare"): Promise<unknown>;
export function controlSrePreload(
  child: ChildProcess,
  action: "start" | "stop",
  window: { start: number; end?: number },
): Promise<void>;
export async function controlSrePreload(
  child: ChildProcess,
  action: "prepare" | "start" | "stop",
  window?: { start: number; end?: number },
) {
  const id = randomUUID();
  return await new Promise<unknown>((resolve, reject) => {
    const finish = (error?: Error, preparation?: unknown) => {
      clearTimeout(timer);
      child.off("message", receive);
      child.off("exit", exited);
      child.off("error", finish);
      if (error) {
        reject(error);
      } else {
        resolve(preparation);
      }
    };
    const receive = (value: unknown) => {
      if (!isRecord(value) || value.channel !== "team-shape-sre-preload" || value.id !== id) {
        return;
      }
      finish(
        value.ok === true ? undefined : new Error("SRE preload control refused"),
        action === "prepare" ? value.preparation : undefined,
      );
    };
    const exited = () => finish(new Error("Gateway exited during SRE preload control"));
    const timer = setTimeout(
      () => finish(new Error("SRE preload control timed out")),
      action === "prepare" ? 60_000 : 10_000,
    );
    child.on("message", receive);
    child.once("exit", exited);
    child.once("error", finish);
    child.send({ channel: "team-shape-sre-preload", id, action, ...window }, (error) => {
      if (error) {
        finish(error);
      }
    });
  });
}

export async function stopSrePreload(
  child: ChildProcess,
  window: { start: number; end: number },
  output: string,
) {
  try {
    await controlSrePreload(child, "stop", window);
    return true;
  } catch {
    writeFileSync(
      path.join(output, "sre-preload-control-error.json"),
      JSON.stringify({
        format: "openclaw-team-sre-preload-control-error-v1",
        action: "stop",
        window,
        reason: "preload stop was not acknowledged",
      }),
    );
    return false;
  }
}

const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
export function hasPreparedHeapPressure(target: unknown, usedHeapBytes: unknown): boolean {
  return (
    isRecord(target) &&
    count(target.heapSizeLimitBytes) &&
    target.heapSizeLimitBytes > 0 &&
    count(target.goalBytes) &&
    target.goalBytes === Math.floor(target.heapSizeLimitBytes * 0.8) &&
    target.goalBytes <= target.heapSizeLimitBytes - 256 * 1024 ** 2 &&
    count(usedHeapBytes) &&
    usedHeapBytes <= target.heapSizeLimitBytes &&
    usedHeapBytes >= target.goalBytes - 2 * 1024 ** 2 &&
    usedHeapBytes / target.heapSizeLimitBytes >= 0.79
  );
}

export function preloadEvidenceProblem(
  run: Pick<StressRun, "resultDir" | "workloadWindow">,
  preload: SrePreload | undefined,
  certifyUnknown: boolean,
): string | undefined {
  if (!preload) {
    return undefined;
  }
  if (existsSync(path.join(run.resultDir, "sre-preload-control-error.json"))) {
    return "preload stop was not acknowledged";
  }
  if (preload.mode === "unverified") {
    return certifyUnknown ? "custom preload effect not verified" : undefined;
  }
  let evidence: unknown;
  try {
    evidence = JSON.parse(readFileSync(path.join(run.resultDir, "sre-preload.json"), "utf8"));
  } catch {
    return "missing preload evidence";
  }
  const window = run.workloadWindow;
  if (
    !window ||
    !count(window.start) ||
    !count(window.end) ||
    window.end <= window.start ||
    !isRecord(evidence) ||
    evidence.format !== "openclaw-team-sre-preload-v1" ||
    evidence.mode !== preload.mode ||
    evidence.sourceSha256 !== preload.sha256 ||
    !count(evidence.initializedAt) ||
    evidence.initializedAt > window.start ||
    !isRecord(evidence.window) ||
    evidence.window.start !== window.start ||
    evidence.window.end !== window.end ||
    !isRecord(evidence.effect)
  ) {
    return "preload evidence does not match the measured run";
  }
  const effect = evidence.effect;
  if (preload.mode === "heap-limit") {
    const pressureAt = (sample: unknown, boundary: number) =>
      isRecord(sample) &&
      count(sample.at) &&
      sample.at >= boundary &&
      sample.at - boundary <= 10_000 &&
      count(sample.heapSizeLimitBytes) &&
      sample.heapSizeLimitBytes === effect.heapSizeLimitBytes &&
      count(sample.usedHeapBytes) &&
      sample.usedHeapBytes <= sample.heapSizeLimitBytes &&
      sample.usedHeapBytes / sample.heapSizeLimitBytes >= 0.79;
    if (
      !count(evidence.preparedAt) ||
      evidence.preparedAt < evidence.initializedAt ||
      evidence.preparedAt > window.start ||
      !pressureAt(effect.startSample, window.start) ||
      !pressureAt(effect.stopSample, window.end) ||
      !hasPreparedHeapPressure(effect, effect.usedHeapAfterBytes)
    ) {
      return "heap preload did not reach the requested pressure";
    }
  } else if (
    effect.everyMs !== 3000 ||
    effect.retired !== 0 ||
    !count(effect.held) ||
    effect.held === 0 ||
    !count(effect.attempts) ||
    effect.attempts < Math.max(1, Math.floor((window.end - window.start) / 3000) - 2) ||
    effect.refused !== 0 ||
    !count(effect.longestGapMs) ||
    effect.longestGapMs > 6000 ||
    effect.held + effect.refused !== effect.attempts ||
    !count(effect.first) ||
    !count(effect.last) ||
    effect.first < window.start ||
    effect.first - window.start > 6000 ||
    effect.last < effect.first ||
    (effect.attempts === 1 && effect.first !== effect.last) ||
    effect.last - effect.first < (effect.attempts - 1) * 2999 - 2 ||
    effect.last > window.end ||
    window.end - effect.last > 6000
  ) {
    return "root preload did not record the requested admissions through cutoff";
  }
  return undefined;
}

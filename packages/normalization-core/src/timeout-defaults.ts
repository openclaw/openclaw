import { MAX_TIMER_TIMEOUT_MS } from "./number-coercion.ts";
import { isRecord } from "./record-coerce.ts";

declare const CONTROL_UI_BROWSER_BUILD: boolean;
const browserBuild = typeof CONTROL_UI_BROWSER_BUILD === "boolean" && CONTROL_UI_BROWSER_BUILD;

type TimeoutSettings = { timeouts?: Readonly<Record<string, number>> };
const timeoutSettingsKey = "openclaw.timeoutDefaults";
let runtimeTimeouts: TimeoutSettings["timeouts"];
let previousPublishedTimeouts: unknown;
let previousTimeoutEnv: string | undefined;
let environmentTimeouts: ReadonlyMap<string, number> | undefined;

function workerThreads() {
  return !browserBuild && typeof process !== "undefined"
    ? process.getBuiltinModule?.("node:worker_threads")
    : undefined;
}

function timeoutMilliseconds(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= MAX_TIMER_TIMEOUT_MS
    ? value
    : undefined;
}

export function setRuntimeTimeoutDefaults(timeouts: TimeoutSettings["timeouts"]) {
  const threads = workerThreads();
  threads?.setEnvironmentData?.(timeoutSettingsKey, timeouts);
  previousPublishedTimeouts = threads ? timeouts : undefined;
  runtimeTimeouts = timeouts;
}

export function captureTimeoutEnvironmentData() {
  return [timeoutSettingsKey, workerThreads()?.getEnvironmentData?.(timeoutSettingsKey)] as const;
}

function publishedTimeouts() {
  if (browserBuild) {
    return runtimeTimeouts;
  }
  const inherited: unknown = captureTimeoutEnvironmentData()[1];
  if (inherited !== previousPublishedTimeouts) {
    previousPublishedTimeouts = inherited;
    runtimeTimeouts = isRecord(inherited)
      ? Object.fromEntries(
          Object.entries(inherited).filter(
            (entry): entry is [string, number] => typeof entry[1] === "number",
          ),
        )
      : undefined;
  }
  return runtimeTimeouts;
}

function environmentTimeoutMs(key: string, raw: string | undefined): number | undefined {
  if (raw !== previousTimeoutEnv) {
    previousTimeoutEnv = raw;
    environmentTimeouts = undefined;
    if (raw) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (isRecord(parsed)) {
          const values = new Map<string, number>();
          for (const [name, value] of Object.entries(parsed)) {
            const delay = timeoutMilliseconds(value);
            if (delay !== undefined) {
              values.set(name, delay);
            }
          }
          environmentTimeouts = values;
        }
      } catch {}
    }
  }
  return environmentTimeouts?.get(key);
}

function configuredTimeoutMs(
  key: string,
  cfg: TimeoutSettings | undefined,
  env = !browserBuild && typeof process !== "undefined" ? process.env : undefined,
) {
  const values = cfg === undefined ? publishedTimeouts() : cfg.timeouts;
  const value = values && Object.hasOwn(values, key) ? values[key] : undefined;
  return (
    timeoutMilliseconds(value) ??
    (browserBuild ? undefined : environmentTimeoutMs(key, env?.OPENCLAW_TIMEOUTS))
  );
}

export function resolvePackageTimeoutMs(
  key: string,
  fallbackMs: number,
  cfg?: TimeoutSettings,
  env?: NodeJS.ProcessEnv,
): number {
  return configuredTimeoutMs(key, cfg, env) ?? fallbackMs;
}

export function resolvePackageTimeoutSeconds(
  key: string,
  fallbackSeconds: number,
  cfg?: TimeoutSettings,
): number {
  const value = configuredTimeoutMs(key, cfg);
  return value === undefined ? fallbackSeconds : Math.ceil(value / 1000);
}

import path from "node:path";
import { safeParseJson } from "@openclaw/normalization-core/json-coercion";
import { PLUGIN_CAPABILITY_CONSENT_REQUIRED } from "../../packages/gateway-protocol/src/capability-consent-error-details.js";
import { stripAnsi } from "../../packages/terminal-core/src/ansi.js";
import type { PostCorePluginUpdateResult } from "../cli/update-cli/update-command-plugins-internals.js";
import type { UpdateChannel } from "../infra/update-channels.js";
import { UpdateDoctorConfigChangeSchema } from "../infra/update-doctor-config-schema.js";
import { createPluginMaintenanceRetry } from "../infra/update-run-notice.js";
import type { UpdateRunStep } from "../infra/update-run-record.js";
import type { UpdateRunStepInput } from "../infra/update-run-mutation.types.js";
import { runCommandWithTimeout } from "../process/exec.js";
import type { checkRelease } from "./check-release.js";

export async function runCheckRelease(
  root: string,
  node: string,
  env: NodeJS.ProcessEnv,
  leftMs: number,
) {
  if (leftMs <= 0) {
    return { ok: false, reason: "timed out", detail: "" };
  }
  const result = await runReleaseCommand(
    root,
    node,
    env,
    ["--timeout", String(Math.ceil(leftMs / 1000)), "check-release", "--json"],
    leftMs,
  );
  // SAFETY: the child is this release's own `update check-release --json`, which writes checkRelease's result.
  const parsed = result.parsed as Awaited<ReturnType<typeof checkRelease>> | undefined;
  if (!parsed) {
    return {
      ok: false,
      reason: result.code === null ? "timed out" : `exited ${result.code}`,
      detail: result.stderr,
    };
  }
  const failed = parsed.surfaces.filter((surface) => surface.error);
  return {
    ok: parsed.ok && result.code === 0,
    candidate: parsed,
    reason: parsed.reason,
    detail: failed.map((s) => `${s.plugin}/${s.surface}: ${s.error}`).join("\n") || result.stderr,
  };
}

export async function runPluginMaintenance(params: {
  root: string;
  node: string;
  env: NodeJS.ProcessEnv;
  channel: UpdateChannel;
  timeoutMs: number;
  acceptCapabilities?: boolean;
  windowsBoot?: boolean;
}): Promise<{
  plugins: PostCorePluginUpdateResult | undefined;
  step: UpdateRunStepInput;
}> {
  const { root, node, env, timeoutMs } = params;
  const startedAtMs = Date.now();
  const args = [
    params.windowsBoot ? "plugins-on-boot" : "plugins",
    "--json",
    "--channel",
    params.channel,
    "--timeout",
    String(Math.max(1, Math.ceil(timeoutMs / 1000))),
    ...(params.acceptCapabilities ? ["--accept-capabilities"] : []),
  ];
  const result = await runReleaseCommand(root, node, env, args, timeoutMs, 5_000);
  // SAFETY: the child is this release's own `update plugins --json`, which writes updatePluginsAfterCoreUpdate's result.
  const plugins = result.parsed as PostCorePluginUpdateResult | undefined;
  if (plugins) {
    plugins.npm.outcomes = [
      ...new Map(plugins.npm.outcomes.map((outcome) => [outcome.pluginId, outcome])).values(),
    ];
  }
  const failures = plugins?.npm.outcomes.filter((outcome) => outcome.status === "error") ?? [];
  const failed =
    result.code !== 0 ||
    !plugins ||
    plugins.status === "error" ||
    plugins.sync.errors.length > 0 ||
    failures.length > 0;
  const failedIds = failures.map((outcome) => outcome.pluginId);
  const consentOnly =
    failures.length > 0 &&
    failures.every((outcome) => outcome.code === PLUGIN_CAPABILITY_CONSENT_REQUIRED);
  const messages = plugins
    ? [
        ...(plugins.warnings ?? []).flatMap((warning) =>
          warning.pluginId && failedIds.includes(warning.pluginId)
            ? []
            : warning.reason === "plugin-operator-managed"
              ? [`${warning.pluginId} is loaded from plugins.load.paths and was not updated.`]
              : [warning.message],
        ),
        ...plugins.sync.warnings,
        ...plugins.sync.errors,
        ...(consentOnly ? [] : failures.map((outcome) => outcome.message)),
        ...(plugins.reason ? [plugins.reason] : []),
      ]
    : [];
  if (failed && !consentOnly && messages.length === 0) {
    const reason = /^\[openclaw\] Reason: (.*)$/mu.exec(stripAnsi(result.stderr))?.[1];
    const fallback = result.code === null ? "timed out" : `exited ${result.code}`;
    messages.push(reason || result.stderr.trim() || fallback);
  }
  const retry = failed ? createPluginMaintenanceRetry("update", failedIds, consentOnly) : undefined;
  return {
    plugins,
    step: {
      step: "plugins",
      ...(plugins?.configChanges?.length ? { configChanges: UpdateDoctorConfigChangeSchema.array().parse(plugins.configChanges) } : {}),
      status: failed ? "failed" : "completed",
      startedAtMs,
      endedAtMs: Date.now(),
      ...(retry ? { failureFacts: [retry.fact] } : {}),
      ...(messages.length > 0 ? { detail: messages.join("\n") } : {}),
    },
  };
}

async function runReleaseCommand(
  root: string,
  node: string,
  env: NodeJS.ProcessEnv,
  args: string[],
  timeoutMs: number,
  killGraceMs?: number,
) {
  const childEnv = { ...env };
  delete childEnv.OPENCLAW_LAUNCHER_IPC;
  const runReleaseChildCommand =
    args[0] === "plugins-on-boot"
      ? (await import("../gateway/windows-boot-plugin-command.js")).runWindowsBootPluginCommand
      : runCommandWithTimeout;
  const result = await runReleaseChildCommand(
    [node, path.join(root, "openclaw.mjs"), "update", ...args],
    { cwd: root, baseEnv: childEnv, timeoutMs, killProcessTree: true, killGraceMs },
  );
  return {
    code: result.termination === "exit" ? result.code : null,
    parsed: safeParseJson(result.stdout.trim().split("\n").at(-1) ?? ""),
    stderr: result.stderr.slice(-8192),
  };
}

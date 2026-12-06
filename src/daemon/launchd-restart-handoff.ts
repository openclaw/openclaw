import { spawn } from "node:child_process";
import { Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { err, ok, type Result } from "@openclaw/normalization-core/result";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { formatErrorMessage } from "../infra/errors.js";
import { mergeProcessEnv } from "../infra/process-env.js";
import { resolveLaunchAgentLabel } from "./launchd-label.js";
import { LAUNCH_AGENT_EXIT_TIMEOUT_SECONDS } from "./launchd-plist.js";
import { resolveLaunchAgentGuiDomain } from "./launchd-runtime.js";
import { renderSystemLaunchDaemonOwnershipShellProbe } from "./launchd-system.js";
import { renderPosixRestartLogSetup } from "./restart-logs.js";
import { resolveServiceManagerEnv } from "./service-process-env.js";

type LaunchdRestartHandoffMode = "kickstart" | "reload" | "start-after-exit";
type LaunchdHandoffMode = LaunchdRestartHandoffMode | "park";

type LaunchdRestartHandoffResult = Result<Promise<boolean>, string>;

// The booted-out label stays registered until launchd finishes stopping the
// old process. ExitTimeOut bounds that stop with SIGKILL, so the reload wait is
// that ceiling plus teardown margin. A 3s poll could advance mid-stop and
// strand the LaunchAgent (#110137).
const RELOAD_BOOTOUT_WAIT_DELAY_SECONDS = 1;
const RELOAD_BOOTOUT_WAIT_COUNT = LAUNCH_AGENT_EXIT_TIMEOUT_SECONDS + 15;
const RELOAD_BOOTSTRAP_RETRY_COUNT = 15;

function buildLaunchdRestartScript(
  mode: LaunchdHandoffMode,
  restartLogEnv: NodeJS.ProcessEnv,
  label: string,
): string {
  // Node closes the unreferenced pipe during native cleanup, after its synchronous
  // exit handlers. Its JS watchdog can no longer fire if teardown stalls there.
  // Signal only our outgoing parent so a KeepAlive replacement keeps running.
  const waitForCaller =
    mode === "start-after-exit"
      ? `IFS= read -r _ || :
  remaining=${LAUNCH_AGENT_EXIT_TIMEOUT_SECONDS}
  while kill -0 "$wait_pid" 2>/dev/null; do
    if [ "$remaining" -le 0 ]; then
      parent_pid=$(ps -o ppid= -p "$$") || exit 1
      [ "$parent_pid" -eq "$wait_pid" ] || break
      if [ "$remaining" -lt 0 ]; then
        printf '[%s] openclaw restart failed source=handoff mode=start-after-exit pid=%s still present\\n' "$(date -u +%FT%TZ)" "$wait_pid" >&2
        exit 1
      fi
      printf '[%s] openclaw restart timeout source=handoff mode=start-after-exit pid=%s; terminating outgoing process\\n' "$(date -u +%FT%TZ)" "$wait_pid" >&2
      kill -KILL "$wait_pid" 2>/dev/null || :
    fi
    remaining=$((remaining - 1))
    sleep 1
  done`
      : `while kill -0 "$wait_pid" >/dev/null 2>&1; do
    sleep 0.1
  done`;
  const preamble = `service_target="$1"
domain="$2"
plist_path="$3"
wait_pid="$4"
${renderPosixRestartLogSetup(restartLogEnv)}
printf '[%s] openclaw restart attempt source=handoff mode=${mode} target=%s pid=%s interactive=0\\n' "$(date -u +%FT%TZ)" "$service_target" "$wait_pid" >&2
if [ -n "$wait_pid" ] && [ "$wait_pid" -gt 1 ] 2>/dev/null; then
  ${waitForCaller}
fi
`;

  const systemOwnershipGuard = `${renderSystemLaunchDaemonOwnershipShellProbe(label)}
if [ -n "$openclaw_system_launchd_conflict" ]; then
  printf '[%s] openclaw restart blocked source=handoff mode=${mode} reason=%s interactive=0\n' "$(date -u +%FT%TZ)" "$openclaw_system_launchd_detail" >&2
  exit 78
fi
`;

  if (mode === "park") {
    return `${preamble}
status=0
if launchctl bootout "$service_target"; then
  status=0
else
  status=$?
fi
if [ "$status" -eq 0 ]; then
  printf '[%s] openclaw service park done source=handoff interactive=0\\n' "$(date -u +%FT%TZ)" >&2
else
  printf '[%s] openclaw service park failed source=handoff status=%s interactive=0\\n' "$(date -u +%FT%TZ)" "$status" >&2
fi
exit "$status"
`;
  }

  const completion = `if [ "$status" -eq 0 ]; then
  printf '[%s] openclaw restart done source=handoff mode=${mode} interactive=0\\n' "$(date -u +%FT%TZ)" >&2
else
  printf '[%s] openclaw restart failed source=handoff mode=${mode} status=%s interactive=0\\n' "$(date -u +%FT%TZ)" "$status" >&2
fi
exit "$status"
`;

  if (mode === "reload") {
    // Reloading is required after plist content changes; kickstart alone keeps
    // launchd's already-loaded stdout/stderr/stdin paths.
    // After bootout the label stays registered until launchd finishes its
    // ExitTimeOut-bounded stop, so this poll must outlast that stop window.
    // Bootstrapping early fails with EIO (Bootstrap failed: 5) and can leave
    // the LaunchAgent deregistered (#110137).
    const bootoutWaitLoop = `bootout_wait_count="${RELOAD_BOOTOUT_WAIT_COUNT}"
while [ "$bootout_wait_count" -gt 0 ]; do
  if ! launchctl print "$service_target" >/dev/null 2>&1; then
    break
  fi
  bootout_wait_count=$((bootout_wait_count - 1))
  sleep ${RELOAD_BOOTOUT_WAIT_DELAY_SECONDS}
done
`;
    // kickstart -k cannot succeed on a booted-out label, so it is only a valid
    // fallback while the label is registered; otherwise retry bootstrap so the
    // handoff never exits with the service deregistered (#110137).
    const bootstrapRetryLoop = `bootstrap_retry_count="${RELOAD_BOOTSTRAP_RETRY_COUNT}"
while :; do
  if launchctl bootstrap "$domain" "$plist_path"; then
    launchctl kickstart "$service_target"
    status=$?
    break
  else
    # Capture inside the else: after a completed if with a false condition,
    # $? is 0, which would let exhausted retries report a successful restart.
    status=$?
  fi
  if launchctl print "$service_target" >/dev/null 2>&1; then
    if launchctl kickstart -k "$service_target"; then
      status=0
      break
    else
      # The pending bootout can finish between print and kickstart. Keep
      # retrying bootstrap if that check-then-act race deregisters the label.
      status=$?
    fi
  fi
  bootstrap_retry_count=$((bootstrap_retry_count - 1))
  if [ "$bootstrap_retry_count" -le 0 ]; then
    break
  fi
  sleep ${RELOAD_BOOTOUT_WAIT_DELAY_SECONDS}
done
`;
    return `${preamble}
${systemOwnershipGuard}
status=0
launchctl enable "$service_target"
launchctl bootout "$service_target" >/dev/null 2>&1 || true
${bootoutWaitLoop}
${bootstrapRetryLoop}
${completion}`;
  }

  // Without -k, kickstart starts an inert service but leaves a KeepAlive
  // replacement alone. This actively schedules relaunch without a second
  // interruption when launchd wins the race after the caller exits.
  const kickstart = mode === "kickstart" ? "kickstart -k" : "kickstart";
  return `${preamble}
${systemOwnershipGuard}
status=0
launchctl enable "$service_target"
if launchctl ${kickstart} "$service_target"; then
  status=0
else
  status=$?
  if launchctl bootstrap "$domain" "$plist_path"; then
    status=0
  else
    launchctl ${kickstart} "$service_target"
    status=$?
  fi
fi
${completion}`;
}

function scheduleDetachedLaunchdHandoff(params: {
  env?: Record<string, string | undefined>;
  mode: LaunchdHandoffMode;
  waitForPid?: number;
}): Result<{ spawned: Promise<boolean>; pid: number | undefined }, string> {
  const env = params.env ?? process.env;
  const domain = resolveLaunchAgentGuiDomain();
  const label = resolveLaunchAgentLabel(env);
  const home = normalizeOptionalString(env.HOME) || os.homedir();
  const plistPath = path.join(home, "Library", "LaunchAgents", `${label}.plist`);
  const waitForPid =
    typeof params.waitForPid === "number" && Number.isFinite(params.waitForPid)
      ? Math.floor(params.waitForPid)
      : 0;
  const restartLogEnv = { ...process.env, ...params.env };
  // Keep the caller's executable search path: service overrides must not redirect
  // the detached control shell's launchctl, as with the previous host sanitizer.
  const restartEnv = resolveServiceManagerEnv(
    mergeProcessEnv([process.env, params.env, { PATH: process.env.PATH }]),
  );
  try {
    const child = spawn(
      "/bin/sh",
      [
        "-c",
        buildLaunchdRestartScript(params.mode, restartLogEnv, label),
        "openclaw-launchd-restart-handoff",
        `${domain}/${label}`,
        domain,
        plistPath,
        String(waitForPid),
      ],
      {
        detached: true,
        stdio: params.mode === "start-after-exit" ? ["pipe", "ignore", "ignore"] : "ignore",
        env: restartEnv,
      },
    );
    if (child.stdin instanceof Socket) {
      child.stdin.unref();
    }
    // Node reports OS-level spawn failures asynchronously. The caller must
    // confirm this before exiting or a failed handoff can strand the gateway.
    const spawned = new Promise<boolean>((resolve) => {
      child.once("spawn", () => resolve(true));
      child.once("error", () => resolve(false));
    });
    child.unref();
    return ok({ spawned, pid: child.pid });
  } catch (error) {
    return err(formatErrorMessage(error));
  }
}

export function scheduleDetachedLaunchdRestartHandoff(params: {
  env?: Record<string, string | undefined>;
  mode: LaunchdRestartHandoffMode;
  waitForPid?: number;
}): LaunchdRestartHandoffResult {
  const handoff = scheduleDetachedLaunchdHandoff(params);
  return handoff.ok ? ok(handoff.value.spawned) : handoff;
}

/** Synchronous supervisor exit can confirm a PID, but cannot wait for the spawn event. */
export function scheduleDetachedLaunchdRestartHandoffSync(
  params: Parameters<typeof scheduleDetachedLaunchdRestartHandoff>[0],
): Result<void, string> {
  const handoff = scheduleDetachedLaunchdHandoff(params);
  if (!handoff.ok) {
    return handoff;
  }
  // A later spawn error is accepted here; login/boot still reads the staged plist.
  return handoff.value.pid ? ok(undefined) : err("helper failed to spawn");
}

export function scheduleDetachedLaunchdMaintenancePark(params: {
  env?: Record<string, string | undefined>;
  waitForPid?: number;
}): LaunchdRestartHandoffResult {
  const handoff = scheduleDetachedLaunchdHandoff({ ...params, mode: "park" });
  return handoff.ok ? ok(handoff.value.spawned) : handoff;
}

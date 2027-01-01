import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";

export function createCrabboxBrowserReadiness(target: "linux" | "macos") {
  const readyMs = resolveTimeoutMs("plugin.crabbox.desktop-browser-ready", 20_000);
  const probeMs = resolveTimeoutMs("plugin.crabbox.desktop-browser-cdp-probe", 1_000);
  const clock =
    target === "linux"
      ? "awk '{printf \"%.0f\\n\", $1 * 1000}' /proc/uptime"
      : "/usr/bin/perl -MTime::HiRes=clock_gettime,CLOCK_MONOTONIC -e 'printf \"%.0f\\n\", 1000 * clock_gettime(CLOCK_MONOTONIC)'";
  const curl = target === "linux" ? "curl --show-error" : "/usr/bin/curl";
  return {
    readyMs,
    script: `monotonic_ms() { ${clock}; }
ready_deadline=$(( $(monotonic_ms) + ${readyMs} ))
ready_remaining() {
  remaining_ms=$((ready_deadline - $(monotonic_ms)))
  (( remaining_ms > 0 ))
}
bounded_seconds() {
  local ms=$1
  (( ms <= remaining_ms )) || ms=$remaining_ms
  printf '%d.%03d' "$((ms / 1000))" "$((ms % 1000))"
}
cdp_ready() {
  ready_remaining && ${curl} --fail --silent --max-time "$(bounded_seconds ${probeMs})" "$cdp_url" >/dev/null
}
wait_for_cdp() {
  while :; do
    if cdp_ready && "$@"; then return 0; fi
    ready_remaining || break
    sleep "$(bounded_seconds 500)"
  done
  return 1
}`,
  };
}

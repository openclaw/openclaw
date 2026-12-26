import path from "node:path";
import { shellEscapeBackslash as quote } from "../shared/shell-quote.js";

export function macosAppCliScripts(state: string, profile: string) {
  const current = path.join(state, "runtime/current");
  const packageRoot = path.join(current, "lib/node_modules/openclaw");
  const serviceBun = path.join(state, "runtime/service/bun");
  const library = quote(path.join(current, "lib/libsqlite3.dylib"));
  const selected = path.join(state, "git-install/openclaw/openclaw.mjs");
  const legacy = path.join(state, "git-install/lib/node_modules/openclaw/openclaw.mjs");
  const releaseLauncher = path.join(state, "git-install/openclaw-launcher.mjs");
  const signature = "#!/bin/sh\n# OpenClaw.app managed CLI (bundled runtime)\n";
  const profileLine = `export OPENCLAW_PROFILE="\${OPENCLAW_PROFILE:-${profile}}"\n`;
  const terminal = `export OPENCLAW_SQLITE_LIBRARY=${library}
exec ${quote(path.join(current, "bin/bun"))} ${quote(path.join(packageRoot, "openclaw.mjs"))} "$@"
`;
  const service = `if [ "\${OPENCLAW_SERVICE_MARKER:-}" = openclaw ] && [ "\${OPENCLAW_SERVICE_KIND:-gateway}" = gateway ] && [ "\${OPENCLAW_LAUNCHER_IPC:-}" = 1 ] && [ -x ${quote(serviceBun)} ] && [ -f ${quote(releaseLauncher)} ]; then
  if [ -z "\${OPENCLAW_SQLITE_LIBRARY:-}" ]; then
    export OPENCLAW_SQLITE_LIBRARY=${library}
  fi
  for entry in ${quote(selected)} ${quote(legacy)}; do
    if [ -f "$entry" ]; then
      OPENCLAW_RELEASE_LAUNCHER_FORWARDED=1 exec ${quote(serviceBun)} "$entry" "$@"
    fi
  done
fi
`;
  const legacyProfile = profile === "default" ? "" : `export OPENCLAW_PROFILE=${quote(profile)}\n`;
  return {
    current,
    packageRoot,
    serviceBun,
    releaseLauncher,
    selected,
    legacy,
    script: signature + profileLine + service + terminal,
    previous: [signature + profileLine + terminal, signature + legacyProfile + terminal],
  };
}

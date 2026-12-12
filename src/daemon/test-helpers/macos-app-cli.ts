import fs from "node:fs";
import path from "node:path";
import { MACOS_APP_INSTALL_OWNER_MARKER } from "../../commands/test-runtime-config-helpers.js";
import { shellEscapeBackslash as quote } from "../../shared/shell-quote.js";
import { resolveTestNodeExecPath } from "../../test-utils/node-process.js";

export function createMacosAppCliFixture(state: string, profile = "default") {
  const runtime = path.join(state, "runtime/build");
  const packageRoot = path.join(runtime, "lib/node_modules/openclaw");
  const active = path.join(packageRoot, "openclaw.mjs");
  fs.mkdirSync(path.join(packageRoot, "dist"), { recursive: true });
  fs.writeFileSync(path.join(packageRoot, "package.json"), '{"name":"openclaw"}');
  fs.writeFileSync(active, 'process.stdout.write(process.env.OPENCLAW_PROFILE ?? "missing");');
  fs.copyFileSync(active, path.join(packageRoot, "dist/index.js"));
  fs.copyFileSync(active, path.join(packageRoot, "dist/entry.js"));
  fs.writeFileSync(
    path.join(packageRoot, "openclaw-install-owner.json"),
    MACOS_APP_INSTALL_OWNER_MARKER,
  );
  fs.mkdirSync(path.join(runtime, "bin"));
  fs.symlinkSync(resolveTestNodeExecPath(), path.join(runtime, "bin/bun"));
  fs.mkdirSync(path.join(state, "runtime/service"));
  fs.symlinkSync(resolveTestNodeExecPath(), path.join(state, "runtime/service/bun"));
  fs.symlinkSync("build", path.join(state, "runtime/current"));
  const current = path.join(state, "runtime/current");
  const bin = path.join(state, "bin");
  fs.mkdirSync(bin);
  const releaseLauncher = path.join(state, "git-install/openclaw-launcher.mjs");
  const selected = path.join(state, "git-install/openclaw/openclaw.mjs");
  const legacy = path.join(state, "git-install/lib/node_modules/openclaw/openclaw.mjs");
  const shim = [
    "#!/bin/sh",
    "# OpenClaw.app managed CLI (bundled runtime)",
    `export OPENCLAW_PROFILE="\${OPENCLAW_PROFILE:-${profile}}"`,
    `if [ "\${OPENCLAW_SERVICE_MARKER:-}" = openclaw ] && [ "\${OPENCLAW_SERVICE_KIND:-gateway}" = gateway ] && [ "\${OPENCLAW_RELEASE_LAUNCHER_FORWARDED:-}" = 1 ] && [ -x ${quote(path.join(state, "runtime/service/bun"))} ] && [ -f ${quote(releaseLauncher)} ]; then`,
    '  if [ -z "${OPENCLAW_SQLITE_LIBRARY:-}" ]; then',
    `    export OPENCLAW_SQLITE_LIBRARY=${quote(path.join(current, "lib/libsqlite3.dylib"))}`,
    "  fi",
    `  if [ -f ${quote(selected)} ]; then`,
    `    exec ${quote(path.join(state, "runtime/service/bun"))} ${quote(selected)} "$@"`,
    "  fi",
    `  if [ -f ${quote(legacy)} ]; then`,
    `    exec ${quote(path.join(state, "runtime/service/bun"))} ${quote(legacy)} "$@"`,
    "  fi",
    "fi",
    `export OPENCLAW_SQLITE_LIBRARY=${quote(path.join(current, "lib/libsqlite3.dylib"))}`,
    `exec ${quote(path.join(current, "bin/bun"))} ${quote(path.join(current, "lib/node_modules/openclaw/openclaw.mjs"))} "$@"`,
    "",
  ].join("\n");
  const launcher = path.join(bin, "openclaw");
  fs.writeFileSync(launcher, shim, { mode: 0o755 });
  return { packageRoot, active, bin, launcher, shim };
}

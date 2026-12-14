import fs from "node:fs";
import path from "node:path";
import { MACOS_APP_INSTALL_OWNER_MARKER } from "../../commands/test-runtime-config-helpers.js";
import { resolveTestNodeExecPath } from "../../test-utils/node-process.js";
import { macosAppCliScripts } from "../macos-app-cli.js";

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
  const bin = path.join(state, "bin");
  fs.mkdirSync(bin);
  const { script: shim } = macosAppCliScripts(state, profile);
  const launcher = path.join(bin, "openclaw");
  fs.writeFileSync(launcher, shim, { mode: 0o755 });
  return { packageRoot, active, bin, launcher, shim };
}

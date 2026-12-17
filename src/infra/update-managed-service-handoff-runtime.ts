import fs from "node:fs";
import path from "node:path";
import { resolveRuntimeWorkerUrl } from "./runtime-worker-url.js";
import { stageManagedHandoffNativeRuntime } from "./update-managed-service-handoff-native.js";
import {
  MANAGED_HANDOFF_RUNTIME_ENTRY,
  managedHandoffRuntimeEntrypoint,
  managedHandoffPostgresBridgeEntrypoint,
} from "./update-managed-service-handoff-runtime-assets.js";

export function stageManagedHandoffRuntime(
  directory: string,
  options?: { windowsBreakaway?: boolean },
): string[] {
  const source = resolveRuntimeWorkerUrl(managedHandoffRuntimeEntrypoint);
  if (!source.pathname.endsWith(".mjs")) {
    throw new Error(
      "Managed handoff requires its sealed runtime; use the repository test runner or the dist-backed pnpm openclaw CLI.",
    );
  }
  const destination = path.join(directory, "runtime", MANAGED_HANDOFF_RUNTIME_ENTRY);
  fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
  fs.writeFileSync(destination, fs.readFileSync(source), { mode: 0o600, flag: "wx" });
  const bridge = path.join(
    directory,
    "runtime",
    managedHandoffPostgresBridgeEntrypoint.distWorkerPath,
  );
  fs.writeFileSync(
    bridge,
    fs.readFileSync(resolveRuntimeWorkerUrl(managedHandoffPostgresBridgeEntrypoint)),
    { mode: 0o600, flag: "wx" },
  );
  const staged = [destination, bridge];
  if (process.platform === "win32") {
    const helper = path.join(path.dirname(destination), "windows-security-helper.exe");
    fs.writeFileSync(helper, fs.readFileSync(new URL("./windows-security-helper.exe", source)), {
      mode: 0o700,
      flag: "wx",
    });
    staged.push(helper);
  }
  return [...staged, ...stageManagedHandoffNativeRuntime(directory, options)];
}

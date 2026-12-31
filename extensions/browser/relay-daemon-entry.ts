import { fileURLToPath } from "node:url";
import { readBrowserHostConfig } from "./src/browser/extension-host-config.js";
import { runExtensionRelayDaemon } from "./src/browser/relay-daemon.js";

const DEFAULT_RELAY_PORT = 18_799;

async function resolveAllowLegacyAuth(): Promise<boolean> {
  try {
    return (await readBrowserHostConfig()).browser?.extensionRelay?.allowLegacyAuth === true;
  } catch {
    return false;
  }
}

function resolvePortArgument(argv: string[]): number {
  const index = argv.indexOf("--port");
  const raw = index >= 0 ? argv[index + 1] : undefined;
  if (raw === undefined) {
    return DEFAULT_RELAY_PORT;
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 65_535) {
    throw new Error(`invalid --port value: ${raw}`);
  }
  return parsed;
}

async function main(): Promise<void> {
  if (import.meta.url.includes("/releases/")) {
    try {
      const { holdPackageReleaseLeaseForModule } =
        await import("openclaw/plugin-sdk/process-runtime");
      holdPackageReleaseLeaseForModule(import.meta.url);
    } catch {}
  }
  const run = await runExtensionRelayDaemon({
    port: resolvePortArgument(process.argv.slice(2)),
    allowLegacyAuth: await resolveAllowLegacyAuth(),
    installationPath: fileURLToPath(import.meta.url),
  });
  const stop = (): void => run.stop();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const reason = await run.done;
  process.exitCode = reason === "no-credential" ? 1 : 0;
}

void main().catch((error: unknown) => {
  process.stderr.write(`openclaw relay daemon failed: ${String(error)}\n`);
  process.exitCode = 1;
});

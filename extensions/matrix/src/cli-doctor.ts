import path from "node:path";
import { normalizeAccountId } from "openclaw/plugin-sdk/account-id";
import type { PluginDoctorRecoveryCliContext } from "openclaw/plugin-sdk/runtime-doctor-migrations";
import {
  listMatrixCryptoUnsafeState,
  recoverMatrixCryptoUnsafeState,
} from "./matrix/crypto-unsafe-state-doctor.js";
import { sanitizeMatrixPathSegment } from "./storage-paths.js";

export function registerMatrixDoctorCommands(
  params: Pick<PluginDoctorRecoveryCliContext, "program" | "stateDir" | "context">,
): void {
  const accountForRoot = (rootDir: string, stateDir: string) =>
    rootDir === path.resolve(stateDir, "matrix")
      ? "default"
      : path.basename(path.dirname(path.dirname(rootDir)));
  const doctor = params.program.description("Inspect and recover Matrix crypto storage refusal");
  doctor
    .command("inspect")
    .description("List accounts blocked by an unsafe crypto final save (read-only)")
    .option("--json", "Output JSON")
    .action(async (options: { json?: boolean }) => {
      const stateDir = params.stateDir;
      const roots = await listMatrixCryptoUnsafeState(stateDir, {
        openKeyedStoreV2: params.context.openPluginStateKeyedStore,
      });
      const accounts = roots.map((rootDir) => ({
        account: accountForRoot(rootDir, stateDir),
        rootDir,
      }));
      if (options.json) {
        process.stdout.write(`${JSON.stringify({ blocked: accounts }, null, 2)}\n`);
      } else {
        console.log(
          accounts.length
            ? `Matrix crypto refusal: ${accounts.length} account store(s) blocked`
            : "No blocked Matrix crypto stores found.",
        );
        for (const account of accounts) {
          console.log(`- ${account.account}: ${account.rootDir}`);
        }
      }
    });
  doctor
    .command("recover")
    .description("Accept rollback to a validated SQLite snapshot and clear one account's refusal")
    .requiredOption("--account <id>", "Blocked account ID")
    .requiredOption(
      "--accept-snapshot-rollback",
      "Acknowledge that keys from the failed owner may be lost",
    )
    .action(async (options: { account: string; acceptSnapshotRollback?: boolean }) => {
      const stateDir = params.stateDir;
      const account = sanitizeMatrixPathSegment(normalizeAccountId(options.account));
      const stateRuntime = { openKeyedStoreV2: params.context.openPluginStateKeyedStore };
      const roots = (await listMatrixCryptoUnsafeState(stateDir, stateRuntime)).filter(
        (rootDir) => accountForRoot(rootDir, stateDir) === account,
      );
      if (roots.length !== 1) {
        throw new Error(
          `Expected exactly one blocked Matrix crypto store for account ${account}; found ${roots.length}. Refusing ambiguous recovery.`,
        );
      }
      await recoverMatrixCryptoUnsafeState({
        storageRootDir: roots[0]!,
        acceptSnapshotRollback: options.acceptSnapshotRollback === true,
        stateRuntime,
      });
      console.log(
        `Matrix crypto refusal cleared for account ${account}. Run openclaw update repair (or openclaw doctor --fix) to finish pending migrations, then restart the Gateway.`,
      );
    });
}

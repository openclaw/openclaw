import { homedir } from "node:os";
import { runOutsideSetupCredentialAccess } from "../agents/auth-profiles/setup-access.js";
import {
  appendConfigAuditRecord,
  type ConfigExternalChangeAuditRecord,
} from "../config/io.audit.js";
import { loadInstalledPluginIndexInstallRecords } from "../plugins/installed-plugin-index-records.js";
import { createPluginCache, withPluginCache } from "../plugins/plugin-cache.js";
import { runWithCandidateWaitingRoots } from "./config-reload-candidates.js";
import type {
  GatewayConfigReloaderOptions,
  GatewayConfigReloadCandidate,
} from "./config-reload.types.js";

export function createReloadOperations(opts: GatewayConfigReloaderOptions) {
  const appendExternalAudit = async (
    record: Omit<ConfigExternalChangeAuditRecord, "ts" | "source" | "event" | "configPath">,
  ) => {
    await appendConfigAuditRecord({
      env: process.env,
      homedir,
      record: {
        ts: new Date().toISOString(),
        source: "config-io",
        event: "config.external",
        configPath: opts.watchPath,
        ...record,
      },
    });
  };

  // An observed source must compare against current ledger rows, not a frozen caller cache.
  const readCurrentInstallRecords = () =>
    withPluginCache(createPluginCache(), loadInstalledPluginIndexInstallRecords);

  const runAcceptedTransaction = async (
    run: () => Promise<void>,
    candidate?: GatewayConfigReloadCandidate,
  ) => {
    // Writer continuations identify roots waiting for this receipt, not the reload's
    // lifecycle owner. Always restore the Gateway context before borrowing those roots.
    const runTransaction = opts.runTransaction;
    const transaction = () => runWithCandidateWaitingRoots(run, candidate);
    await runOutsideSetupCredentialAccess(() =>
      runTransaction ? runTransaction(transaction) : transaction(),
    );
  };

  return { appendExternalAudit, readCurrentInstallRecords, runAcceptedTransaction };
}

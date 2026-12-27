import { homedir } from "node:os";
import { resolve } from "node:path";
import { updateAuthProfileStoreWithLock } from "../../../agents/auth-profiles/store-runtime.js";
import { collectConfigWriteChangedPaths } from "../../../config/config-change-paths.js";
import {
  configSnapshotAuditRecordMatchesPath,
  fingerprintConfigSnapshotAuthoredConfigReadOnlySync,
  readLatestConfigSnapshotAuditRecordAsync,
} from "../../../config/config-journal-snapshot.js";
import { readRecentConfigAuditRecords } from "../../../config/io.audit.js";
import type { ConfigFileSnapshot } from "../../../config/types.openclaw.js";

function changesOrder(paths: readonly string[], provider: string) {
  return paths.some(
    (path) =>
      path === "auth" ||
      path === "auth.order" ||
      path === "auth.order." + provider ||
      path.startsWith("auth.order." + provider + ".") ||
      path.startsWith("auth.order." + provider + "["),
  );
}

export async function rememberGeneratedAuthOrders(snapshot: ConfigFileSnapshot) {
  const { profiles, order } = snapshot.sourceConfig.auth ?? {};
  if (!order || !profiles) {
    return;
  }
  const mixed = Object.entries(order).filter(
    ([, ids]) =>
      ids[0] !== undefined &&
      profiles[ids[0]]?.mode === "api_key" &&
      ids.some((id) => profiles[id]?.mode === "oauth" || profiles[id]?.mode === "token"),
  );
  if (!mixed.length) {
    return;
  }
  const records = readRecentConfigAuditRecords({ env: process.env, homedir, limit: 2048 });
  const prior = await readLatestConfigSnapshotAuditRecordAsync();
  const offline =
    configSnapshotAuditRecordMatchesPath(prior, snapshot.path) && prior.rawHash !== snapshot.hash
      ? [
          ...collectConfigWriteChangedPaths(
            prior.fingerprintedAuthoredConfig,
            fingerprintConfigSnapshotAuthoredConfigReadOnlySync(snapshot.parsed),
            [],
          ),
        ]
      : undefined;
  const chosen = new Set<string>();
  const generated = mixed.filter(([provider, ids]) => {
    if (offline && changesOrder(offline, provider)) {
      chosen.add(provider);
      return false;
    }
    let hash = offline ? prior?.rawHash : snapshot.hash;
    for (const record of records) {
      if (
        !hash ||
        record.event === "config.observe" ||
        record.nextHash !== hash ||
        resolve(record.configPath) !== resolve(snapshot.path)
      ) {
        continue;
      }
      const paths = record.changedPaths;
      if (record.event === "config.external") {
        if (!record.valid || !paths) {
          return false;
        }
        if (changesOrder(paths, provider)) {
          chosen.add(provider);
          return false;
        }
      } else {
        if (record.result !== "rename" && record.result !== "copy-fallback") {
          continue;
        }
        if (!paths || paths.length !== record.changedPathCount) {
          return false;
        }
        if (changesOrder(paths, provider)) {
          if (record.origin === "config-rpc" || record.origin === "cli") {
            chosen.add(provider);
            return false;
          }
          return (
            paths.includes("auth.profiles." + ids[0]) &&
            record.argv.some((arg) =>
              ["gateway", "paste-api-key", "onboard", "setup"].includes(arg),
            )
          );
        }
      }
      hash = record.previousHash ?? undefined;
    }
    return false;
  });
  if (!generated.length && !chosen.size) {
    return;
  }
  await updateGeneratedOrders(
    (provider) => chosen.has(provider),
    generated.map(([provider, ids]) => [provider, JSON.stringify(ids)]),
  );
}

export async function forgetEditedAuthOrders(paths: readonly string[]) {
  const removed = await updateGeneratedOrders((provider) => changesOrder(paths, provider), []);
  return removed.length ? () => updateGeneratedOrders(() => false, removed) : undefined;
}

async function updateGeneratedOrders(
  clear: (provider: string) => boolean,
  generated: [string, string][],
) {
  const removed: [string, string][] = [];
  const result = await updateAuthProfileStoreWithLock({
    sharedStoreWrite: true,
    updater: (store) => {
      let changed = false;
      for (const [provider, source] of Object.entries(store.generatedOrder ?? {})) {
        if (store.generatedOrder && clear(provider)) {
          removed.push([provider, source]);
          delete store.generatedOrder[provider];
          changed = true;
        }
      }
      for (const [provider, source] of generated) {
        if (store.generatedOrder?.[provider] !== source) {
          store.generatedOrder = { ...store.generatedOrder, [provider]: source };
          changed = true;
        }
      }
      return changed;
    },
  });
  if (!result) {
    throw new Error(
      "Could not save the account order for review. Run openclaw doctor --fix again.",
    );
  }
  return removed;
}

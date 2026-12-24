import { homedir } from "node:os";
import { resolve } from "node:path";
import { updateAuthProfileStoreWithLock } from "../../../agents/auth-profiles/store-runtime.js";
import { readRecentConfigAuditRecords, type ConfigAuditRecord } from "../../../config/io.audit.js";
import type { ConfigFileSnapshot } from "../../../config/types.openclaw.js";

function wasSavedWithKey(
  snapshot: Pick<ConfigFileSnapshot, "hash" | "path">,
  records: readonly ConfigAuditRecord[],
  provider: string,
  first: string | undefined,
): boolean {
  let hash: string | null | undefined = snapshot.hash;
  for (const record of records) {
    if (
      !hash ||
      record.event !== "config.write" ||
      record.nextHash !== hash ||
      resolve(record.configPath) !== resolve(snapshot.path) ||
      (record.result !== "rename" && record.result !== "copy-fallback")
    ) {
      continue;
    }
    const paths = record.changedPaths;
    if (!paths || paths.length !== record.changedPathCount) {
      return false;
    }
    if (
      paths.some(
        (path) =>
          path === "auth" ||
          path === "auth.order" ||
          path === "auth.order." + provider ||
          path.startsWith("auth.order." + provider + "."),
      )
    ) {
      return (
        first !== undefined &&
        paths.includes("auth.profiles." + first) &&
        (record.argv.includes("gateway") ||
          record.argv.includes("paste-api-key") ||
          record.argv.includes("onboard") ||
          record.argv.includes("setup"))
      );
    }
    hash = record.previousHash;
  }
  return false;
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
  const generated = mixed.filter(([provider, ids]) =>
    wasSavedWithKey(snapshot, records, provider, ids[0]),
  );
  if (!generated.length) {
    return;
  }
  const result = await updateAuthProfileStoreWithLock({
    sharedStoreWrite: true,
    updater: (store) => {
      let changed = false;
      for (const [provider, ids] of generated) {
        const source = "config:" + JSON.stringify(ids);
        if (!store.order?.[provider] && store.orderSource?.[provider] !== source) {
          store.orderSource = { ...store.orderSource, [provider]: source };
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
}

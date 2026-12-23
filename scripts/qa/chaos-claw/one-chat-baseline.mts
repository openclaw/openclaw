import { BaselineGap } from "./healthy-c-owner.mts";
import { runStorageDriver } from "./storage-driver.ts";

runStorageDriver({ mode: "c-only" }).catch((e: unknown) => {
  console.error(
    "CC_ONE_CHAT_INCOMPLETE",
    e instanceof BaselineGap ? e.message : "setup-or-evidence",
  );
  process.exitCode = 2;
});

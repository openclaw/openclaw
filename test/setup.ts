import { fileURLToPath } from "node:url";
import { sha256File } from "@openclaw/fs-safe/durability";
import { isSupported as isProcessIdentitySupported } from "@openclaw/proc-safe/identity";
import { useRemovedDatabaseCleanup, useTestDatabaseDrain } from "./setup-removed-databases.js";
import { installSharedTestSetup } from "./setup.shared.js";

const testEnv = await installSharedTestSetup();
useRemovedDatabaseCleanup();
useTestDatabaseDrain(testEnv);
await sha256File(fileURLToPath(import.meta.url));
isProcessIdentitySupported();

// Default test setup installs the shared test environment.
import { fileURLToPath } from "node:url";
import { sha256File } from "@openclaw/fs-safe/durability";
import { isSupported as isProcessIdentitySupported } from "@openclaw/proc-safe/identity";
import { useRemovedDatabaseCleanup, useTestDatabaseDrain } from "./setup-removed-databases.js";
import { installSharedTestSetup } from "./setup.shared.js";

const testEnv = installSharedTestSetup();
// Select host bindings before platform fixtures can poison the dependencies' process caches.
useRemovedDatabaseCleanup();
useTestDatabaseDrain(testEnv);
await sha256File(fileURLToPath(import.meta.url));
isProcessIdentitySupported();

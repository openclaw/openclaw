// Default test setup installs the shared test environment.
import { fileURLToPath } from "node:url";
import { sha256File } from "@openclaw/fs-safe/durability";
import { isSupported as isProcessIdentitySupported } from "@openclaw/proc-safe/identity";
import { useRemovedDatabaseCleanup } from "./setup-removed-databases.js";
import { installSharedTestSetup } from "./setup.shared.js";

installSharedTestSetup();
// Select host bindings before platform fixtures can poison the dependencies' process caches.
useRemovedDatabaseCleanup();
await sha256File(fileURLToPath(import.meta.url));
isProcessIdentitySupported();

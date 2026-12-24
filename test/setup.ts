import { fileURLToPath } from "node:url";
import { sha256File } from "@openclaw/fs-safe/durability";
import { isSupported as isProcessIdentitySupported } from "@openclaw/proc-safe/identity";
import { installSharedTestSetup } from "./setup.shared.js";

await installSharedTestSetup();
await sha256File(fileURLToPath(import.meta.url));
isProcessIdentitySupported();

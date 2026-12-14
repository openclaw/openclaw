import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";

export const getChromeMcpModule = createLazyRuntimeModule(() => import("./chrome-mcp.js"));

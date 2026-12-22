declare module "@clawdbot/lobster/core" {
  import type { EmbeddedToolRuntime } from "./lobster-runner.js";
  import type { LobsterSchemaCompiler } from "./lobster-schema-compiler.js";

  export const runToolRequest: EmbeddedToolRuntime["runToolRequest"];
  export const resumeToolRequest: EmbeddedToolRuntime["resumeToolRequest"];
  export function withSchemaCompiler<T>(compiler: LobsterSchemaCompiler, callback: () => T): T;
}

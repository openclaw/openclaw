// Path-only source locator for legacy shared auth migration inspection.
import path from "node:path";
import { resolveEffectiveAgentDir } from "../agents/agent-scope-config.js";
import { resolveSharedMainAuthAgentDir } from "../agents/auth-profiles/shared-main-dir.js";
import { resolveLegacyInheritedAuthAgentId } from "../agents/legacy-inherited-auth-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizeAgentId } from "../routing/session-key.js";
import type { SharedAuthStoreMigrationDetection } from "./state-migrations.shared-auth-store.types.js";

/** Include every source Doctor may inspect so copied plans can enforce their snapshot boundary. */
export function resolveSharedAuthMigrationSources(
  config: OpenClawConfig | undefined,
  env: NodeJS.ProcessEnv,
): [
  Pick<SharedAuthStoreMigrationDetection, "sourcePath" | "ownerId">,
  ...Pick<SharedAuthStoreMigrationDetection, "sourcePath" | "ownerId">[],
] {
  const main = {
    sourcePath: path.join(resolveSharedMainAuthAgentDir(env), "openclaw-agent.sqlite"),
  };
  const ownerId = config && normalizeAgentId(resolveLegacyInheritedAuthAgentId(config));
  return !ownerId || ownerId === "main"
    ? [main]
    : [
        main,
        {
          ownerId,
          sourcePath: path.join(
            resolveEffectiveAgentDir(config, ownerId, { env }),
            "openclaw-agent.sqlite",
          ),
        },
      ];
}

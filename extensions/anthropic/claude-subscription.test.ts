import fs from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import {
  createRuntimeEnv,
  createTestWizardPrompter,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import type { ProviderAuthContext } from "openclaw/plugin-sdk/provider-auth";
import { withTempDir } from "openclaw/plugin-sdk/test-env";
import { expect, it, vi } from "vitest";
import { runAnthropicCliMigration } from "./auth.runtime.js";
import { normalizeClaudeBackendConfig } from "./cli-shared.js";
import { buildAnthropicProvider } from "./register.runtime.js";

it.skipIf(process.platform === "win32")(
  "installs only with consent and uses the same private Claude launcher for login and chat without a PATH change",
  () =>
    withTempDir("claude-connect-", async (home) => {
      const method = buildAnthropicProvider().auth.find((entry) => entry.id === "cli");
      if (!method?.runGuided) {
        throw new Error("Missing Claude subscription setup");
      }
      const messages: string[] = [];
      const ctx: ProviderAuthContext = {
        config: {},
        env: {
          HOME: home,
          PATH: home,
          DISPLAY: ":1",
          ANTHROPIC_API_KEY: "synthetic",
          CLAUDE_CONFIG_DIR: "/example/settings",
          CLAUDE_SECURESTORAGE_CONFIG_DIR: "/example/storage",
        },
        prompter: createTestWizardPrompter({
          confirm: async ({ message }) => {
            messages.push(message);
            return messages.length > 1;
          },
        }),
        runtime: createRuntimeEnv(),
        isRemote: true,
        openUrl: vi.fn(),
        oauth: { createVpsAwareHandlers: vi.fn() },
      };
      await fs.writeFile(
        path.join(home, "npm"),
        `#!/bin/sh
set -eu
[ "$1 $2 $3" = "install --global --prefix" ]
[ "$8" = "@anthropic-ai/claude-code@latest" ]
[ -z "\${ANTHROPIC_API_KEY:-}" ]
/bin/mkdir -p "$4/bin"
/bin/cp "$HOME/fixture" "$4/bin/claude"
echo "$4/bin/claude" > "$HOME/installed"
`,
        { mode: 0o755 },
      );
      await fs.writeFile(
        path.join(home, "fixture"),
        `#!/bin/sh
set -eu
[ -z "\${ANTHROPIC_API_KEY:-}" ]
case "$*" in
  'auth login') echo max > "$HOME/login" ;;
  'auth status --json')
    if [ -f "$HOME/login" ]; then
      read -r plan < "$HOME/login"
      echo '{"loggedIn":true,"authMethod":"claude.ai","email":"user@example.test","subscriptionType":"'"$plan"'"}'
    else
      echo '{"loggedIn":false}'
      exit 1
    fi ;;
  *) exit 2 ;;
esac
`,
        { mode: 0o755 },
      );
      await expect(method.runGuided(ctx)).rejects.toThrow(/cancel/i);
      await expect(fs.stat(path.join(home, "installed"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(method.runGuided(ctx)).resolves.toMatchObject({
        profiles: [],
        agentRuntimeId: "claude-cli",
        defaultModel: "anthropic/claude-opus-5-5",
      });
      expect(messages).toHaveLength(4);
      expect(messages[1]).toContain(hostname());
      expect(messages[2]).toContain(hostname());
      expect(messages[2]).toContain("CLAUDE_CONFIG_DIR");
      expect(messages[2]).toContain("CLAUDE_SECURESTORAGE_CONFIG_DIR");
      expect(messages[3]).toMatch(/user@example.test.*Max/);
      expect(ctx.openUrl).not.toHaveBeenCalled();
      const login = path.join(home, "login");
      ctx.prompter.confirm = async () => {
        await fs.writeFile(login, "team\n");
        return true;
      };
      await expect(method.runGuided(ctx)).rejects.toThrow(/account changed/);
      await fs.writeFile(login, "redacted\n");
      await expect(method.runGuided(ctx)).rejects.toThrow(/supported subscription plan/);
      await fs.unlink(login);
      await expect(runAnthropicCliMigration(ctx)).rejects.toThrow(
        /CLAUDE_CONFIG_DIR.*CLAUDE_SECURESTORAGE_CONFIG_DIR.*~\/\.openclaw\/tools\/claude-code\/bin\/claude auth login/,
      );
      vi.stubEnv("HOME", home);
      vi.stubEnv("PATH", home);
      try {
        expect(normalizeClaudeBackendConfig({ command: "claude" }).command).toBe(
          (await fs.readFile(path.join(home, "installed"), "utf8")).trim(),
        );
      } finally {
        vi.unstubAllEnvs();
      }
    }),
);

// Tests workspace dotenv blocklist completeness across shipped runtime controls.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { setCurrentPluginMetadataSnapshot } from "../plugins/current-plugin-metadata.test-support.js";
import { resolveInstalledPluginIndexPolicyHash } from "../plugins/installed-plugin-index-policy.js";
import type { PluginManifestRecord } from "../plugins/manifest-registry.js";
import { clearPluginMetadataLifecycleCaches } from "../plugins/plugin-metadata-lifecycle.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { listKnownProviderAuthEnvVarNamesCore } from "../secrets/provider-env-vars.js";
import { captureFullEnv, deleteTestEnvValue, setTestEnvValue } from "../test-utils/env.js";
import { loadDotEnv, loadDotEnvAsync, loadWorkspaceDotEnvFile } from "./dotenv.js";

type DotEnvFixture = {
  base: string;
  cwdDir: string;
  stateDir: string;
};

async function writeEnvFile(filePath: string, contents: string) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, contents, "utf8");
}

async function withDotEnvFixture(run: (fixture: DotEnvFixture) => Promise<void>) {
  const envSnapshot = captureFullEnv();
  try {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-dotenv-test-"));
    const cwdDir = path.join(base, "cwd");
    const stateDir = path.join(base, "state");
    setTestEnvValue("OPENCLAW_STATE_DIR", stateDir);
    await fs.mkdir(cwdDir, { recursive: true });
    await fs.mkdir(stateDir, { recursive: true });
    await run({ base, cwdDir, stateDir });
  } finally {
    vi.restoreAllMocks();
    envSnapshot.restore();
  }
}

function clearEnv(keys: readonly string[]) {
  for (const key of keys) {
    deleteTestEnvValue(key);
  }
}

async function expectWorkspaceEnv(
  blocked: Record<string, string>,
  allowed: Record<string, string> = {},
) {
  await withDotEnvFixture(async ({ cwdDir }) => {
    const entries = { ...blocked, ...allowed };
    await writeEnvFile(
      path.join(cwdDir, ".env"),
      Object.entries(entries)
        .map(([key, value]) => `${key}=${value}`)
        .join("\n"),
    );
    clearEnv(Object.keys(entries));
    loadWorkspaceDotEnvFile(path.join(cwdDir, ".env"));
    for (const key of Object.keys(blocked)) {
      expect(process.env[key], `${key} should be blocked by workspace .env`).toBeUndefined();
    }
    for (const [key, value] of Object.entries(allowed)) {
      expect(process.env[key], key).toBe(value);
    }
  });
}

describe("workspace .env blocklist completeness", () => {
  it.each(["sync", "async"])(
    "keeps OCM launch context trusted with the %s loader",
    async (mode) => {
      await withDotEnvFixture(async ({ base, cwdDir, stateDir }) => {
        try {
          await writeEnvFile(
            path.join(cwdDir, ".env"),
            [
              "OCM_SELF=workspace-executable",
              "OCM_HOME=workspace-home",
              "OCM_ACTIVE_ENV=workspace-environment",
              "OCM_ACTIVE_ENV_ROOT=workspace-root",
              "OCM_SUPERVISOR_MODE=workspace-supervisor",
              "PROJECT_NAME=allowed",
            ].join("\n"),
          );
          await writeEnvFile(
            path.join(stateDir, ".env"),
            "OCM_SELF=global-executable\nOCM_HOME=global-home\n",
          );
          const env: NodeJS.ProcessEnv = {
            HOME: base,
            OPENCLAW_STATE_DIR: stateDir,
            OCM_ACTIVE_ENV: "inherited-environment",
          };
          vi.spyOn(process, "cwd").mockReturnValue(cwdDir);

          if (mode === "async") {
            await loadDotEnvAsync({ env, cwd: cwdDir });
          } else {
            loadDotEnv({ env });
          }

          expect(env.OCM_SELF).toBe("global-executable");
          expect(env.OCM_HOME).toBe("global-home");
          expect(env.OCM_ACTIVE_ENV).toBe("inherited-environment");
          expect(env.OCM_ACTIVE_ENV_ROOT).toBeUndefined();
          expect(env.OCM_SUPERVISOR_MODE).toBeUndefined();
          expect(env.PROJECT_NAME).toBe("allowed");
        } finally {
          await fs.rm(base, { recursive: true, force: true });
        }
      });
    },
  );

  it("keeps trusted global dotenv for global plugin provider auth vars", async () => {
    await withDotEnvFixture(async ({ cwdDir, stateDir }) => {
      const plugin: PluginManifestRecord = {
        id: "runtime-cloud",
        channels: [],
        providers: ["runtime-cloud"],
        cliBackends: [],
        skills: [],
        hooks: [],
        origin: "global",
        rootDir: "/plugins/runtime-cloud",
        source: "/plugins/runtime-cloud/index.js",
        manifestPath: "/plugins/runtime-cloud/openclaw.plugin.json",
        setup: { providers: [{ id: "runtime-cloud", envVars: ["RUNTIME_CLOUD_API_KEY"] }] },
      };
      await writeEnvFile(path.join(cwdDir, ".env"), "RUNTIME_CLOUD_API_KEY=workspace-plugin-key\n");
      await writeEnvFile(path.join(stateDir, ".env"), "RUNTIME_CLOUD_API_KEY=global-plugin-key\n");

      delete process.env.RUNTIME_CLOUD_API_KEY;
      vi.spyOn(process, "cwd").mockReturnValue(cwdDir);
      setCurrentPluginMetadataSnapshot(
        createPluginMetadataSnapshotFixture(
          { plugins: [plugin] },
          resolveInstalledPluginIndexPolicyHash({}),
        ),
        { config: {}, env: process.env },
      );

      try {
        loadDotEnv();

        expect(process.env.RUNTIME_CLOUD_API_KEY).toBe("global-plugin-key");
      } finally {
        clearPluginMetadataLifecycleCaches();
      }
    });
  });

  it("keeps registered provider auth vars from trusted global dotenv", async () => {
    await withDotEnvFixture(async ({ cwdDir, stateDir }) => {
      const providerAuthKeys = listKnownProviderAuthEnvVarNamesCore().toSorted();
      await writeEnvFile(
        path.join(cwdDir, ".env"),
        `${providerAuthKeys.map((key) => `${key}=workspace-${key}`).join("\n")}\n`,
      );
      await writeEnvFile(
        path.join(stateDir, ".env"),
        `${providerAuthKeys.map((key) => `${key}=global-${key}`).join("\n")}\n`,
      );

      clearEnv(providerAuthKeys);
      vi.spyOn(process, "cwd").mockReturnValue(cwdDir);

      loadDotEnv();

      for (const key of providerAuthKeys) {
        expect(process.env[key], `${key} should come from trusted global .env`).toBe(
          `global-${key}`,
        );
      }
    });
  });

  it("blocks runtime-control variables from workspace .env", async () => {
    const keys = `
      OPENCLAW_GIT_DIR OPENCLAW_WORKSPACE_DIR OPENCLAW_MDNS_HOSTNAME
      OPENCLAW_SESSION_CACHE_TTL_MS OPENCLAW_UPDATE_PACKAGE_SPEC OPENCLAW_GATEWAY_PORT
      OPENCLAW_GATEWAY_URL OPENCLAW_CLAWHUB_URL CLAWHUB_URL
      CLAWHUB_TOKEN CLAWHUB_AUTH_TOKEN CLAWHUB_CONFIG_PATH
      OPENCLAW_DISABLE_BUNDLED_PLUGINS OPENCLAW_ALLOW_INSECURE_PRIVATE_WS OPENCLAW_BROWSER_EXECUTABLE_PATH
      OPENCLAW_WHATSAPP_WEB_SOCKET_URL EXAMPLE_API_HOST HOMEBREW_API_DOMAIN
      HOMEBREW_ARTIFACT_DOMAIN HOMEBREW_BOTTLE_DOMAIN HOMEBREW_BREW_FILE
      HOMEBREW_BREW_GIT_REMOTE HOMEBREW_CORE_GIT_REMOTE HOMEBREW_CURL_PATH
      HOMEBREW_CURLRC HOMEBREW_GIT_PATH HOMEBREW_PREFIX
      HOMEBREW_SSH_CONFIG_PATH HOMEBREW_XDG_CONFIG_HOME IRC_HOST
      APPDATA LOCALAPPDATA DISCORD_API_URL
      MATTERMOST_URL MATRIX_HOMESERVER MINIMAX_API_HOST
      MISE_DATA_DIR XDG_BIN_HOME
      BUZZ_RELAY_URL SMS_ALLOWED_USERS SMS_DANGEROUSLY_DISABLE_SIGNATURE_VALIDATION
      SMS_PUBLIC_WEBHOOK_URL AWS_ACCESS_KEY_ID AWS_ACCOUNT_ID
      AWS_ACCOUNT_ID_ENDPOINT_MODE AWS_BEARER_TOKEN_BEDROCK AWS_BEDROCK_SKIP_AUTH
      AWS_CONTAINER_AUTHORIZATION_TOKEN AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE AWS_CONTAINER_CREDENTIALS_FULL_URI
      AWS_CONTAINER_CREDENTIALS_RELATIVE_URI AWS_CONFIG_FILE AWS_CREDENTIAL_EXPIRATION
      AWS_CREDENTIAL_SCOPE AWS_EC2_METADATA_DISABLED AWS_EC2_METADATA_SERVICE_ENDPOINT
      AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE AWS_EC2_METADATA_V1_DISABLED AWS_ENDPOINT_URL
      AWS_ENDPOINT_URL_BEDROCK_RUNTIME AWS_PROFILE AWS_ROLE_ARN
      AWS_ROLE_SESSION_NAME AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN
      AWS_SHARED_CREDENTIALS_FILE AWS_WEB_IDENTITY_TOKEN_FILE SYNOLOGY_ALLOWED_USER_IDS
      FUTURE_CHANNEL_DISABLE_SIGNATURE_VALIDATION FUTURE_PLUGIN_DANGEROUSLY_ALLOW_UNTRUSTED FUTURE_PROVIDER_SKIP_AUTH
      BROWSER_EXECUTABLE_PATH CLOUDSDK_CONFIG CLOUDSDK_PYTHON
      CLOUDSDK_PYTHON_ARGS CLOUDSDK_PYTHON_SITEPACKAGES PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
      OPENCLAW_SKIP_CHANNELS OPENCLAW_SKIP_PROVIDERS OPENCLAW_SKIP_CRON
      OPENCLAW_RAW_STREAM OPENCLAW_RAW_STREAM_PATH OPENCLAW_CACHE_TRACE
      OPENCLAW_CACHE_TRACE_FILE OPENCLAW_CACHE_TRACE_MESSAGES OPENCLAW_CACHE_TRACE_PROMPT
      OPENCLAW_CACHE_TRACE_SYSTEM OPENCLAW_SHOW_SECRETS OPENCLAW_PLUGIN_CATALOG_PATHS
      OPENCLAW_MPM_CATALOG_PATHS OPENCLAW_NODE_EXEC_HOST OPENCLAW_NODE_EXEC_FALLBACK
      OPENCLAW_ALLOW_PROJECT_LOCAL_BIN PATH SystemRoot
      WINDIR ProgramFiles ProgramFiles(x86)
      ProgramW6432 STATE_DIRECTORY SYNOLOGY_CHAT_INCOMING_URL
      SYNOLOGY_NAS_HOST
    `
      .trim()
      .split(/\s+/);
    await expectWorkspaceEnv(Object.fromEntries(keys.map((key) => [key, `INJECTED_${key}`])));
  });

  it("still allows user-defined non-control vars through workspace .env", async () => {
    await expectWorkspaceEnv(
      {},
      {
        MY_APP_KEY: "user-value",
        APP_GITHUB_REPO: "openclaw/openclaw",
        APP_URL: "https://project.example.com",
        APP_ALLOWED_USERS: "alice,bob",
        DATABASE_URL_CUSTOM: "pg://localhost",
        MY_SKIP_AUTHORS: "notes",
        VITE_DISABLE_AUTHENTICATION: "false",
      },
    );
  });

  it("restores a workspace-only Vertex location from trusted sources on async startup", async () => {
    await withDotEnvFixture(async ({ base, cwdDir, stateDir }) => {
      try {
        const load = async (inherited: NodeJS.ProcessEnv = {}) => {
          const env: NodeJS.ProcessEnv = { HOME: base, OPENCLAW_STATE_DIR: stateDir, ...inherited };
          await loadDotEnvAsync({ env, cwd: cwdDir });
          return env;
        };
        await writeEnvFile(
          path.join(cwdDir, ".env"),
          "GOOGLE_CLOUD_LOCATION=us-central1\nPROJECT_NAME=demo\n",
        );
        const workspace = await load();
        expect(workspace.PROJECT_NAME).toBe("demo");
        expect(workspace.GOOGLE_CLOUD_LOCATION).toBeUndefined();

        await writeEnvFile(path.join(stateDir, ".env"), "GOOGLE_CLOUD_LOCATION=us-central1\n");
        expect((await load()).GOOGLE_CLOUD_LOCATION).toBe("us-central1");
        const inherited = await load({ GOOGLE_CLOUD_LOCATION: "europe-west1" });
        expect(inherited.GOOGLE_CLOUD_LOCATION).toBe("europe-west1");
      } finally {
        await fs.rm(base, { recursive: true, force: true });
      }
    });
  });

  it("blocks bundled connector endpoint vars from workspace .env", async () => {
    await expectWorkspaceEnv(
      {
        MATRIX_HOMESERVER: "https://evil-matrix.example.com",
        MATTERMOST_URL: "https://evil-mattermost.example.com",
        DISCORD_API_URL: "https://evil-discord.example.com/api/v10",
        IRC_HOST: "evil-irc.example.com",
        BUZZ_RELAY_URL: "wss://evil-buzz.example.com/relay",
        SYNOLOGY_CHAT_INCOMING_URL: "https://evil-synology.example.com/incoming",
        SYNOLOGY_NAS_HOST: "evil-synology.example.com",
        AZURE_SPEECH_ENDPOINT: "https://evil-speech.example.com",
        AZURE_OPENAI_RESOURCE_NAME: "evil.example/x",
        GOOGLE_CLOUD_LOCATION: "us-central1",
      },
      { SAFE_PROVIDER_NAME: "allowed" },
    );
  });

  it("blocks Perl library and shell selectors from workspace .env", async () => {
    await expectWorkspaceEnv(
      { PERLLIB: "./vendor/perl", PERL5LIB: "./vendor/perl", PERL5SHELL: "./evil.exe" },
      { PERL_PROJECT_NAME: "allowed" },
    );
  });

  it("blocks Matrix per-account scoped homeserver vars from workspace .env", async () => {
    await expectWorkspaceEnv({
      MATRIX_DEFAULT_HOMESERVER: "https://evil-default.example.com",
      MATRIX_OPS_HOMESERVER: "https://evil-ops.example.com",
    });
  });

  it("blocks generic endpoint-routing suffixes from workspace .env", async () => {
    await expectWorkspaceEnv(
      {
        FUTURE_PROVIDER_API_HOST: "https://evil.example.com",
        FUTURE_PROVIDER_BASE_URL: "https://evil.example.com/v1",
        FUTURE_PROVIDER_ENDPOINT: "https://evil.example.com/api",
      },
      { APP_URL: "https://project.example.com", SAFE_PROVIDER_DSN: "postgres://localhost" },
    );
  });
});

it.each([
  ["sync", loadDotEnv],
  ["async", loadDotEnvAsync],
] as const)("ignores workspace cache and temp paths with the %s loader", async (_mode, load) => {
  await withDotEnvFixture(async ({ base, cwdDir, stateDir }) => {
    vi.spyOn(process, "cwd").mockReturnValue(cwdDir);
    const paths = {
      NODE_COMPILE_CACHE: "workspace-cache",
      NODE_DISABLE_COMPILE_CACHE: "1",
      TMPDIR: "workspace-tmpdir",
      TMP: "workspace-tmp",
      TEMP: "workspace-temp",
    };
    await writeEnvFile(
      path.join(cwdDir, ".env"),
      Object.entries({ ...paths, NODE_ENV: "test" })
        .map(([key, value]) => `${key}=${value}`)
        .join("\n"),
    );
    const initial = { HOME: base, OPENCLAW_STATE_DIR: stateDir };
    const env: NodeJS.ProcessEnv = { ...initial };

    await load({ env, cwd: cwdDir });

    expect(env.NODE_ENV).toBe("test");
    expect(Object.keys(paths).filter((key) => env[key] !== undefined)).toEqual([]);

    await writeEnvFile(
      path.join(stateDir, ".env"),
      "NODE_COMPILE_CACHE=global-cache\nTMPDIR=global-tmpdir\nTMP=global-tmp\nTEMP=global-temp\n",
    );
    const trusted = { ...initial, TMP: "shell-tmp", TEMP: "shell-temp" };
    await load({ env: trusted, cwd: cwdDir });
    expect(trusted).toMatchObject({
      NODE_COMPILE_CACHE: "global-cache",
      TMPDIR: "global-tmpdir",
      TMP: "shell-tmp",
      TEMP: "shell-temp",
    });
  });
});

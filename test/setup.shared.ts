import "./vitest/vitest.bun-umask.ts";
import "./vitest/vitest.sqlite-preload.mts";
import { vi } from "vitest";
import { installProcessWarningFilter } from "../src/infra/warning-filter.js";
import {
  declarePostgresTestRoot,
  installPostgresTestRootGuard,
} from "./helpers/postgres-pool-roots.js";
import { withIsolatedTestHome } from "./test-env.js";

declarePostgresTestRoot();
installPostgresTestRootGuard();

const openAiCodexTokenRefreshTestHook = "__OPENCLAW_TEST_REFRESH_OPENAI_CODEX_TOKEN__";
type GlobalWithOpenAiCodexTokenRefreshTestHook = typeof globalThis & {
  [openAiCodexTokenRefreshTestHook]?: ((...args: unknown[]) => unknown) | undefined;
};

vi.mock("../src/llm/oauth.js", () => ({
  getOAuthApiKey: () => undefined,
  getOAuthProviders: () => [],
  loginOpenAICodex: vi.fn(),
  refreshOpenAICodexToken: vi.fn((...args: unknown[]) =>
    (globalThis as GlobalWithOpenAiCodexTokenRefreshTestHook)[openAiCodexTokenRefreshTestHook]?.(
      ...args,
    ),
  ),
}));

vi.mock("@mariozechner/clipboard", () => ({
  availableFormats: () => [],
  getText: async () => "",
  setText: async () => {},
  hasText: () => false,
  getImageBinary: async () => [],
  getImageBase64: async () => "",
  setImageBinary: async () => {},
  setImageBase64: async () => {},
  hasImage: () => false,
  getHtml: async () => "",
  setHtml: async () => {},
  hasHtml: () => false,
  getRtf: async () => "",
  setRtf: async () => {},
  hasRtf: () => false,
  clear: async () => {},
  watch: () => {},
  callThreadsafeFunction: () => {},
}));

process.env.VITEST = "true";
process.env.OPENCLAW_PROMPT_CACHE_ASSERT ??= "1";
process.env.OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR ??= "1";
(globalThis as Record<PropertyKey, unknown>)[Symbol.for("openclaw.codexInstalledAppServer")] = {
  selection: Promise.resolve(undefined),
};
const TEST_PROCESS_MAX_LISTENERS = 256;
if (process.getMaxListeners() > 0 && process.getMaxListeners() < TEST_PROCESS_MAX_LISTENERS) {
  process.setMaxListeners(TEST_PROCESS_MAX_LISTENERS);
}

type SharedTestSetupOptions = {
  loadProfileEnv?: boolean;
};

const SHARED_TEST_SETUP = Symbol.for("openclaw.sharedTestSetup");

type SharedTestSetupHandle = Awaited<ReturnType<typeof withIsolatedTestHome>>;

export async function installSharedTestSetup(
  options?: SharedTestSetupOptions,
): Promise<SharedTestSetupHandle> {
  const globalState = globalThis as typeof globalThis & {
    [SHARED_TEST_SETUP]?: SharedTestSetupHandle;
  };
  const existing = globalState[SHARED_TEST_SETUP];
  if (existing) {
    return existing;
  }

  const testEnv = await withIsolatedTestHome({
    loadProfileEnv: options?.loadProfileEnv,
  });
  installProcessWarningFilter();

  let cleaned = false;
  const onExit = () => handle.cleanup();
  const handle: SharedTestSetupHandle = {
    tempHome: testEnv.tempHome,
    cleanup: (cleanupOptions) => {
      if (cleaned) {
        return;
      }
      cleaned = true;
      process.removeListener("exit", onExit);
      try {
        testEnv.cleanup(cleanupOptions);
      } finally {
        delete globalState[SHARED_TEST_SETUP];
      }
    },
  };
  process.once("exit", onExit);
  globalState[SHARED_TEST_SETUP] = handle;
  return handle;
}

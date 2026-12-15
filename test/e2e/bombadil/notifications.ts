import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";
import { chromium } from "playwright";
import { prepareGatewayMatrixProcessOwner } from "../../../scripts/lib/code-mode-matrix-process-owner.js";
import {
  createFailedOAuthRefreshFence,
  createOAuthRefreshFence,
} from "../../../src/agents/auth-profiles/oauth-refresh-marker.js";
import { registerSealedRuntimeProcessEntrypoints } from "../../../src/infra/runtime-process-url.js";
import { createOpenClawTestInstance } from "../../helpers/openclaw-test-instance.js";

const gateway = await createOpenClawTestInstance({
  name: "bombadil-notifications",
  env: { OPENCLAW_TEST_MINIMAL_GATEWAY: undefined, VITEST: undefined, NODE_ENV: undefined },
  config: {
    gateway: { controlUi: { enabled: true, root: "dist/control-ui" } },
    agents: { defaults: { model: "openai/fixture" }, entries: { main: {} } },
    models: { catalogRefresh: { enabled: false } },
    plugins: { allow: [] },
  },
});
try {
  registerSealedRuntimeProcessEntrypoints(
    "serviceChildRelay",
    await prepareGatewayMatrixProcessOwner(process.cwd(), gateway.homeDir),
  );
  const profileId = "openai:studio";
  const pending = createOAuthRefreshFence({
    profileId,
    credential: {
      type: "oauth",
      provider: "openai",
      email: "studio@example.test",
      access: "synthetic-access",
      refresh: "synthetic-refresh",
      expires: 1,
    },
  });
  await gateway.state.writeAuthProfiles({
    version: 1,
    profiles: { [profileId]: createFailedOAuthRefreshFence(pending) },
  });
  await gateway.startGateway();
  const handoff = await gateway.cli(["dashboard", "--json", "--browser-only"]);
  if (handoff.code !== 0) {
    throw new Error(`Could not open the isolated Gateway dashboard: ${handoff.stderr}`);
  }
  const { browserUrl }: { browserUrl: string } = JSON.parse(handoff.stdout);
  const url = new URL(browserUrl);
  url.pathname = "/new";
  const trace = join(gateway.homeDir, "bombadil.bin");
  const start = performance.now();
  const result = spawnSync(
    "bombadil",
    [
      "browser",
      "test",
      "--headless",
      "--no-sandbox",
      "--width",
      "1360",
      "--height",
      "900",
      "--time-limit",
      "18s",
      "--exit-on-violation",
      "--output-path",
      trace,
      url.href,
      "test/e2e/bombadil/no-internal-ids.js",
    ],
    {
      env: { ...process.env, CHROME: chromium.executablePath() },
      encoding: "utf8",
      timeout: 60_000,
    },
  );
  console.log(`Bombadil exit ${result.status} in ${Math.round(performance.now() - start)} ms`);
  if (result.error || (result.status !== 0 && result.status !== 2)) {
    throw new Error(`Bombadil failed to run (exit ${result.status}, signal ${result.signal})`);
  }
  const states = execFileSync("bombadil", ["trace", "--json", trace], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const last: {
    index: number;
    metadata: {
      snapshots: {
        name: string;
        value: { reached: boolean; match: string | null; accountVisible: boolean };
      }[];
    };
  } = JSON.parse(states.trim().split("\n").at(-1) ?? "");
  const screen = last.metadata.snapshots.find((entry) => entry.name === "screen")?.value;
  console.log(
    `State ${last.index}: OpenAI sign-in notice visible in Notifications on /new: ${screen?.reached}`,
  );
  if (result.status !== 0 || screen?.match) {
    throw new Error(`noInternalId violated by ${JSON.stringify(screen?.match)}`);
  }
  if (!screen?.reached) {
    throw new Error("Bombadil did not reach the OpenAI sign-in notice");
  }
  if (!screen.accountVisible) {
    throw new Error("OpenAI sign-in notice did not identify studio@example.test");
  }
  console.log("Bombadil passed noInternalId");
} finally {
  await gateway.cleanup();
}

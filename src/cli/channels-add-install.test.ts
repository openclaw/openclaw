import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import { withTempHome } from "../config/home-env.test-harness.js";
import { ExitError } from "../runtime.js";
import { restoreMocksAndEnvs } from "../test-utils/mock-cleanup.js";
import { reserveTestPortListener } from "../test-utils/port-claims.js";
import * as clackPrompter from "../wizard/clack-prompter.js";
import { registerChannelsCli } from "./channels-cli.js";
import { applyCliProfileEnv } from "./profile.js";
import { createCliTtyMock } from "./test-runtime-capture.js";

vi.mock("../version.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../version.js")>()),
  VERSION: "2026.12.1",
}));

afterEach(restoreMocksAndEnvs);

async function expectInstallFailure(
  install: { npmSpec?: string; clawhubSpec?: string; localPath?: string },
  cause: string | string[],
  privateText?: string,
) {
  await withTempHome("openclaw-channels-add-", async (home) => {
    const configPath = path.join(home, "openclaw.json");
    const catalogPath = path.join(home, "catalog.json");
    const workspace = path.join(home, "workspace");
    if (install.localPath) {
      await fs.mkdir(path.join(workspace, ".git"), { recursive: true });
      await fs.mkdir(path.join(workspace, install.localPath), { recursive: true });
    }
    const config =
      JSON.stringify({ gateway: { mode: "local" }, agents: { defaults: { workspace } } }) + "\n";
    await fs.writeFile(configPath, config);
    await fs.writeFile(
      catalogPath,
      JSON.stringify([
        { openclaw: { channel: { id: "fixture-chat", label: "Fixture Chat" }, install } },
      ]),
    );
    vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
    vi.stubEnv("OPENCLAW_PLUGIN_CATALOG_PATHS", catalogPath);
    vi.stubEnv("CLAWHUB_CONFIG_PATH", path.join(home, "clawhub.json"));
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    const argv = [
      "node",
      "openclaw",
      "channels",
      "add",
      "--channel",
      "fixture-chat",
      "--name",
      "Example",
    ];
    const program = new Command().name("openclaw").enablePositionalOptions().exitOverride();
    await registerChannelsCli(program, argv);

    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    let exitCode: number;
    let stdoutText: string;
    try {
      exitCode = await program.parseAsync(argv).then(
        () => 0,
        (error: unknown) => {
          if (!(error instanceof ExitError)) {
            throw error;
          }
          return error.code;
        },
      );
      stdoutText = stdout.mock.calls.map(([chunk]) => String(chunk)).join("");
    } finally {
      stdout.mockRestore();
    }
    expect(await fs.readFile(configPath, "utf8")).toBe(config);
    expect(exitCode).toBe(1);
    expect(stderr).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('Could not install the plugin for channel "fixture-chat". '),
    );
    const stderrText = stderr.mock.calls.flat().join("\n");
    for (const expected of Array.isArray(cause) ? cause : [cause]) {
      expect(stderrText).toContain(expected);
      expect(stdoutText).not.toContain(expected);
    }
    expect(stderrText).toContain("Install the plugin manually");
    if (privateText) {
      for (const output of [stdoutText, stderrText]) {
        expect(output).not.toContain(privateText);
        expect(output).not.toContain("\x1b[31m");
      }
    }
  });
}

it("fails channel addition when the catalog has no usable install source", async () => {
  await expectInstallFailure(
    { npmSpec: "file:./not-a-registry-package" },
    "No usable install source.",
  );
});

async function withRegistry(handler: http.RequestListener, run: () => Promise<void>) {
  const registry = await reserveTestPortListener({
    offsets: [0],
    createListener: () => http.createServer(handler),
  });
  try {
    vi.stubEnv("OPENCLAW_CLAWHUB_URL", "http://127.0.0.1:" + registry.claim.port);
    await run();
  } finally {
    try {
      await registry.releaseListener();
    } finally {
      await registry.claim.release();
    }
  }
}

it("fails channel addition with the registry cause and leaves config unchanged", async () => {
  const fixtureToken = "synthetic-fixture-token-only-2026";
  let sentAuthorization: string | undefined;
  vi.stubEnv("CLAWHUB_TOKEN", fixtureToken);
  vi.stubEnv("CLAWHUB_AUTH_TOKEN", undefined);
  await withRegistry(
    (request, response) => {
      sentAuthorization = request.headers.authorization;
      response
        .writeHead(400)
        .end("\x1b[31mFixture registry denied the package.\x1b[0m " + fixtureToken);
    },
    () =>
      expectInstallFailure(
        { clawhubSpec: "clawhub:@fixture/fixture-chat" },
        "Fixture registry denied the package.",
        fixtureToken,
      ),
  );
  expect(sentAuthorization).toBe("Bearer " + fixtureToken);
});

it.each([false, true])(
  "offers the local fallback only at a terminal (TTY: %s)",
  async (interactive) => {
    const tty = createCliTtyMock();
    const prompter = clackPrompter.createClackPrompter();
    const confirm = vi.spyOn(prompter, "confirm").mockResolvedValue(false);
    vi.spyOn(clackPrompter, "createClackPrompter").mockReturnValue(prompter);
    let requests = 0;
    try {
      tty.set(interactive);
      await withRegistry(
        (_request, response) => {
          requests++;
          response.writeHead(404).end();
        },
        () =>
          expectInstallFailure(
            { clawhubSpec: "clawhub:@fixture/fixture-chat", localPath: "plugins/fixture-chat" },
            ["Package not found on ClawHub: @fixture/fixture-chat.", "plugins search --help"],
          ),
      );
    } finally {
      tty.restore();
    }
    expect(requests).toBe(1);
    expect(confirm).toHaveBeenCalledTimes(interactive ? 1 : 0);
    if (interactive) {
      expect(confirm).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining("Use local plugin path instead?"),
        }),
      );
    }
  },
);

it.each([
  { profile: "work", channel: undefined, retry: "<id> --use-env" },
  { profile: "default", channel: undefined, retry: "<id> --use-env" },
  { profile: "default", channel: "signal", retry: "signal --help" },
])("keeps $profile in the $retry setup hint", async ({ profile, channel, retry }) => {
  await withTempHome("openclaw-channels-profile-", async () => {
    const tty = createCliTtyMock();
    try {
      tty.set(false);
      vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
      vi.stubEnv("OPENCLAW_PROFILE", undefined);
      vi.stubEnv("OPENCLAW_CONFIG_PATH", undefined);
      applyCliProfileEnv({ profile: "work" });
      applyCliProfileEnv({ profile });
      const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
      const argv = ["node", "openclaw", "channels", "add", ...(channel ? [channel] : [])];
      const program = new Command().name("openclaw").enablePositionalOptions().exitOverride();
      await registerChannelsCli(program, argv);
      await expect(program.parseAsync(argv)).rejects.toMatchObject({ code: 1 });
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining(`openclaw --profile ${profile} channels add --channel ${retry}`),
      );
    } finally {
      tty.restore();
    }
  });
});

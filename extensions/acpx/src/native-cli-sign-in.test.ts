import fs from "node:fs";
import path from "node:path";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, vi } from "vitest";
import { runNativeCliSignIn } from "./native-cli-sign-in.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const SIGN_IN_URL = "https://accounts.google.com/o/oauth2/auth?client_id=fixture&state=s1";

afterEach(() => {
  vi.unstubAllEnvs();
});

// Behaves like `agy acp --login`: prints the link in two writes (split mid-URL), reads one
// pasted line, exits 0 only for the valid code. It also fails when a Gateway secret reaches it.
function fakeCli() {
  const dir = tempDirs.make("openclaw-acpx-cli-sign-in-");
  const pidFile = path.join(dir, "pid");
  const cli = path.join(dir, "agy");
  fs.writeFileSync(
    cli,
    `#!${process.execPath}
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
require("node:fs").writeFileSync(${JSON.stringify(pidFile)} + ".env", JSON.stringify(Object.keys(process.env)));
if (process.env.OPENCLAW_GATEWAY_TOKEN) { console.error("gateway secret leaked"); process.exit(3); }
const url = ${JSON.stringify(SIGN_IN_URL)};
process.stdout.write("Open this link in a browser to log in with Google:\\n\\n  " + url.slice(0, 50), () => {
  // The second half follows only after the first write is flushed to the parent.
  process.stdout.write(url.slice(50) + "\\n\\nThen paste the authorization code, or the full URL of the page you land on:\\n");
  if (process.argv.includes("--fake-times-out")) {
    console.error("login timed out waiting for the authorization code");
    process.exit(1);
  }
});
let input = "";
process.stdin.on("data", (chunk) => {
  input += chunk;
  if (!input.includes("\\n")) return;
  if (input.trim() === "good-code") process.exit(0);
  console.error('couldn\\'t log in: token exchange failed: oauth2: "invalid_grant"');
  process.exit(1);
});
process.stdin.on("end", () => process.exit(1));
`,
    { mode: 0o755 },
  );
  return { cli, pidFile };
}

function context(answer: () => Promise<string>, controller = new AbortController()) {
  return {
    openUrl: vi.fn(async () => {}),
    prompt: vi.fn(answer),
    signal: controller.signal,
    assertCurrent: vi.fn(),
  };
}

it.skipIf(process.platform === "win32")(
  "shows the CLI's sign-in link and sends the pasted code to the CLI",
  async () => {
    vi.stubEnv("OPENCLAW_GATEWAY_TOKEN", "secret-for-test");
    const { cli } = fakeCli();
    const ctx = context(async () => " good-code ");

    await runNativeCliSignIn({ command: [cli, "acp", "--login"], label: "Fixture", ctx });

    expect(ctx.openUrl).toHaveBeenCalledWith(SIGN_IN_URL);
    expect(ctx.prompt).toHaveBeenCalledOnce();
  },
);

it.skipIf(process.platform === "win32")(
  "reports a rejected code so sign-in can start again",
  async () => {
    const { cli } = fakeCli();
    const ctx = context(async () => "expired-code");

    await expect(
      runNativeCliSignIn({ command: [cli, "acp", "--login"], label: "Fixture", ctx }),
    ).rejects.toThrow(/Fixture sign-in did not finish: .*invalid_grant.*Start sign-in again/u);
  },
);

it.skipIf(process.platform === "win32")(
  "applies the agent environment allow and block lists to the sign-in",
  async () => {
    vi.stubEnv("HTTPS_PROXY", "http://proxy.invalid:3128");
    vi.stubEnv("CUSTOM_CA_FILE", "/etc/fixture-ca.pem");
    const envNames = async (policy: { allow?: string[]; block?: string[] }) => {
      const { cli, pidFile } = fakeCli();
      await runNativeCliSignIn({
        command: [cli, "acp", "--login"],
        agentProcessEnvAllow: policy.allow,
        agentProcessEnvBlock: policy.block,
        label: "Fixture",
        ctx: context(async () => "good-code"),
      });
      return JSON.parse(fs.readFileSync(`${pidFile}.env`, "utf8")) as string[];
    };

    expect(await envNames({})).toEqual(expect.arrayContaining(["HOME", "HTTPS_PROXY"]));
    expect(await envNames({})).not.toContain("CUSTOM_CA_FILE");
    expect(await envNames({ block: ["HTTPS_PROXY"] })).not.toContain("HTTPS_PROXY");
    const allowed = await envNames({ allow: ["CUSTOM_CA_FILE"] });
    expect(allowed).toEqual(expect.arrayContaining(["HOME", "CUSTOM_CA_FILE"]));
    expect(allowed).not.toContain("HTTPS_PROXY");
  },
);

it.skipIf(process.platform === "win32")("stops the CLI when the dialog closes", async () => {
  const { cli, pidFile } = fakeCli();
  const controller = new AbortController();
  // Like the setup dialog's prompt, closing the dialog aborts and rejects the pending question.
  const ctx = context(async () => {
    controller.abort(new Error("dialog closed"));
    throw controller.signal.reason;
  }, controller);

  await expect(
    runNativeCliSignIn({ command: [cli, "acp", "--login"], label: "Fixture", ctx }),
  ).rejects.toThrow("dialog closed");
  const pid = Number(fs.readFileSync(pidFile, "utf8"));
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
});

it.skipIf(process.platform === "win32")(
  "retires the code question when the login exits while the person is in the browser",
  async () => {
    // The fake login exits right after printing its link, like a CLI-side timeout.
    const { cli } = fakeCli();
    // Like the setup dialog's prompt: pending until answered or its signal aborts.
    const ctx = {
      ...context(async () => ""),
      prompt: vi.fn(async (_message: string, signal?: AbortSignal) => {
        const pending = Promise.withResolvers<string>();
        signal?.addEventListener("abort", () => pending.reject(signal.reason), { once: true });
        return await pending.promise;
      }),
    };

    await expect(
      runNativeCliSignIn({
        command: [cli, "acp", "--login", "--fake-times-out"],
        label: "Fixture",
        ctx,
      }),
    ).rejects.toThrow(/Fixture sign-in stopped: login timed out.*Start sign-in again/u);
  },
);

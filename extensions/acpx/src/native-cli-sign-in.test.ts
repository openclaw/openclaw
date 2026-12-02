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
if (process.env.OPENCLAW_GATEWAY_TOKEN) { console.error("gateway secret leaked"); process.exit(3); }
const url = ${JSON.stringify(SIGN_IN_URL)};
process.stdout.write("Open this link in a browser to log in with Google:\\n\\n  " + url.slice(0, 50), () => {
  // The second half follows only after the first write is flushed to the parent.
  process.stdout.write(url.slice(50) + "\\n\\nThen paste the authorization code, or the full URL of the page you land on:\\n");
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

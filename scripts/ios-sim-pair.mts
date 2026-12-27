#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { resolveTimeoutMs } from "../node-runtime-env.mjs";
import { resolveMobileBuildEnv } from "./lib/ios-mobilebuildmcp.mts";
import { resolveRepoRoot } from "./lib/repo-root.mjs";

const repoRoot = resolveRepoRoot(import.meta.url);
const { values } = parseArgs({
  options: {
    profile: { type: "string", default: "ios-sim" },
    app: {
      type: "string",
      default: path.join(
        repoRoot,
        "apps/ios/build/DerivedData/Build/Products/Debug-iphonesimulator/OpenClaw.app",
      ),
    },
  },
});
const mobileBuildEnv = resolveMobileBuildEnv();
const profile = values.profile;
const app = path.resolve(values.app);
let createdUdid: string | undefined;
let setupCode = "";

function fail(message: string): never {
  if (createdUdid) {
    spawnSync("xcrun", ["simctl", "delete", createdUdid]);
  }
  console.error(`ios:sim:pair: ${message}`);
  process.exit(1);
}

function stepError(text: string): string | undefined {
  try {
    const output: unknown = JSON.parse(text);
    if (
      output &&
      typeof output === "object" &&
      "error" in output &&
      typeof output.error === "string"
    ) {
      return output.error.trim().split("\n")[0];
    }
  } catch {
    return text.match(/^(?:❌ |Error: )(.+)$/m)?.[1];
  }
  return undefined;
}

function run(command: string, args: string[], step?: string): string {
  const result = spawnSync(command, args, {
    cwd: repoRoot,
    env: command === "mobilebuildmcp" ? mobileBuildEnv : undefined,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    let detail: string | undefined = result.stderr || result.stdout;
    if (step) {
      detail =
        command === "node"
          ? result.stderr?.trim().split("\n")[0]
          : stepError(result.stdout ?? "") || stepError(result.stderr ?? "");
    }
    const cause = result.error?.message || detail || `exit ${result.status ?? result.signal}`;
    const safeCause = setupCode ? cause.replaceAll(setupCode, "[redacted]") : cause;
    const prefix =
      mobileBuildEnv === process.env ? "" : 'TMPDIR="$(/usr/bin/getconf DARWIN_USER_TEMP_DIR)" ';
    const recovery =
      command === "mobilebuildmcp" && safeCause.startsWith("Daemon auto-start failed")
        ? `\nTry: ${prefix}mobilebuildmcp daemon start`
        : "";
    fail(
      `${command} ${args.slice(0, 2).join(" ")} failed${step ? ` at ${step}` : ""}: ${safeCause}${recovery}`,
    );
  }
  return result.stdout;
}

function openclaw(args: string[], step?: string): string {
  return run("node", ["openclaw.mjs", "--profile", profile, ...args], step).trim();
}

function gatewayListening(port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(
      { host: "127.0.0.1", port, signal: AbortSignal.timeout(timeoutMs) },
      () => {
        socket.end();
        resolve(true);
      },
    );
    socket.on("error", () => resolve(false));
  });
}

async function waitForGateway(port: number): Promise<boolean> {
  const deadline = performance.now() + resolveTimeoutMs("dev.ios.pairing.gateway", 30_000);
  for (
    let remaining = deadline - performance.now();
    remaining > 0;
    remaining = deadline - performance.now()
  ) {
    if (await gatewayListening(port, Math.max(1, Math.ceil(remaining)))) {
      return true;
    }
    await delay(Math.max(0, Math.min(1000, deadline - performance.now())));
  }
  return false;
}

function simulatorUdid(): string {
  const requested = process.env.IOS_SIM;
  if (!requested) {
    createdUdid = run("xcrun", [
      "simctl",
      "create",
      `openclaw-pair-${Date.now()}`,
      "iPhone 17",
    ]).trim();
    return createdUdid;
  }
  const listed = JSON.parse(run("xcrun", ["simctl", "list", "devices", "available", "--json"]));
  const devices = Object.values(listed.devices as Record<string, { udid: string; name: string }[]>);
  return (
    devices.flat().find((device) => device.udid === requested || device.name === requested)?.udid ??
    fail(`no available simulator named ${requested}.`)
  );
}

if (spawnSync("mobilebuildmcp", ["--version"]).status !== 0) {
  fail("mobilebuildmcp is not installed; see Setup in .agents/skills/ios-e2e/SKILL.md.");
}
if (!existsSync(app)) {
  fail(`no app at ${app}. Build it first (mobilebuildmcp simulator build) or pass --app.`);
}
const bundleId = run("/usr/libexec/PlistBuddy", [
  "-c",
  "Print :CFBundleIdentifier",
  path.join(app, "Info.plist"),
]).trim();
const port = Number(openclaw(["config", "get", "gateway.port"]).split("\n").at(-1));
if (!Number.isInteger(port) || port <= 0) {
  fail(`profile ${profile} has no gateway.port; see Setup in .agents/skills/ios-e2e/SKILL.md.`);
}
if (!(await waitForGateway(port))) {
  fail(
    `nothing listens on 127.0.0.1:${port}. Start the profile's Gateway first: ` +
      `node scripts/run-node.mjs --profile ${profile} gateway --bind loopback`,
  );
}
setupCode =
  openclaw(["qr", "--setup-code-only", "--url", `ws://127.0.0.1:${port}`], "setup code")
    .split("\n")
    .at(-1) ?? "";
if (!setupCode) {
  fail(`could not create a setup code for profile ${profile}.`);
}

const udid = simulatorUdid();
run("xcrun", ["simctl", "bootstatus", udid, "-b"]);
run("xcrun", ["simctl", "install", udid, app]);

type UIElement = {
  ref: string;
  role: string;
  label?: string;
  identifier?: string;
  actions: string[];
  frame: { y: number };
};

function readElements(output: string): UIElement[] {
  try {
    const elements: UIElement[] = JSON.parse(output).data.capture.elements;
    if (Array.isArray(elements)) {
      return elements;
    }
  } catch {
    return fail("Invalid MobileBuildMCP UI snapshot.");
  }
  return fail("Missing MobileBuildMCP UI elements.");
}

const ui = (args: string[], step: string) =>
  run("mobilebuildmcp", ["ui-automation", ...args, "--simulator-id", udid], step);
function ref(pattern: RegExp): string {
  const rows = ui(["snapshot-ui", "--style", "minimal"], pattern.source).split("\n");
  const row = rows.findLast((line) => pattern.test(line));
  return row?.split("|")[0]?.trim() || fail(`no element matches ${pattern} on screen.`);
}

function tapOnboardingButton(label: string) {
  const staged = label === "Connect";
  const anchor = staged ? "Use Manual Setup" : label;
  const readButton = () => {
    const output = ui(
      [
        "wait-for-ui",
        "--predicate",
        staged ? "enabled" : "exists",
        "--role",
        "button",
        "--label",
        anchor,
        "--output",
        "json",
        "--verbose",
        "--timeout-ms",
        String(resolveTimeoutMs("dev.ios.pairing.button", 25_000)),
      ],
      label,
    );
    const elements = readElements(output);
    const section = staged
      ? elements.findLastIndex((element) => element.label === "Setup Link")
      : -1;
    if (staged && section < 0) {
      fail("Connect: missing Setup Link section.");
    }
    return (
      elements.findLast(
        (element, index) => index > section && element.role === "button" && element.label === label,
      ) ?? fail(`No ${label} button in wait result.`)
    );
  };
  let button = readButton();
  if (!button.actions.includes("tap")) {
    const axe = process.env.MOBILEBUILDMCP_AXE_PATH || "axe";
    const help = spawnSync(axe, ["gesture", "--help"], { encoding: "utf8" });
    if (help.status !== 0 || !help.stdout.includes("--until-label")) {
      fail(
        `${label} is offscreen. Install AXe with gesture --until-label; see Setup in .agents/skills/ios-e2e/SKILL.md.`,
      );
    }
    const fromY = button.frame.y;
    console.error(`ios:sim:pair: revealing ${label} from y=${fromY} on the active display.`);
    run(axe, ["gesture", "scroll-up", "--until-label", anchor, "--udid", udid], label);
    button = readButton();
    if (!button.actions.includes("tap")) {
      fail(
        `${label} still has no tap action after scroll-until (y=${fromY} -> ${button.frame.y}).`,
      );
    }
    console.error(`ios:sim:pair: ${label} tappable at y=${button.frame.y}.`);
  }
  ui(["tap", "--element-ref", button.ref], label);
}

async function openChat() {
  const deadline = Date.now() + resolveTimeoutMs("dev.ios.pairing.chat", 25_000);
  let tapped = false;
  do {
    const output = ui(["snapshot-ui", "--output", "json", "--verbose"], "chat-message-input");
    const elements = readElements(output);
    if (elements.some((element) => element.role === "button" && element.label === "Go to Chat")) {
      if (!tapped) {
        tapOnboardingButton("Go to Chat");
        tapped = true;
      }
    } else if (
      elements.some(
        (element) =>
          element.identifier === "chat-message-input" && element.actions.includes("typeText"),
      )
    ) {
      return;
    }
    await delay(250);
  } while (Date.now() < deadline);
  fail("Timed out waiting for an editable chat-message-input after Connect.");
}

run("xcrun", [
  "simctl",
  "launch",
  "--terminate-running-process",
  udid,
  bundleId,
  "--openclaw-reset-onboarding",
  "-AppleLanguages",
  "(en)",
  "-AppleLocale",
  "en_US",
]);
tapOnboardingButton("Continue");
tapOnboardingButton("Connect Manually");
ui(
  ["type-text", "--element-ref", ref(/Enter setup code/), "--text", setupCode],
  "Enter setup code",
);
ui(["tap", "--element-ref", ref(/\|Apply\|/)], "Apply");
tapOnboardingButton("Connect");
await openChat();
createdUdid = undefined;
console.log(`ios:sim:pair: paired ${bundleId} with ${profile} on 127.0.0.1:${port}`);
console.log(udid);

#!/usr/bin/env node
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { isRecord } from "../packages/normalization-core/src/record-coerce.ts";
import {
  type ProbeFrame,
  type ProbeLog,
  type Rect,
  type ScreenLine,
  bodyCounts,
  composerGap,
  hiddenBelowComposer,
  firstEvent,
  firstFrame,
  isReaderWrite,
  lastFrameBefore,
  marks,
  motion,
  offsetMovedPt,
  offsetWriters,
  offsetWrites,
  parseProbeLog,
  percentile,
  prependShift,
  remounts,
  restingMotion,
  scrollPhases,
  transcriptText,
  window,
} from "./lib/ios-behavior-grade.mts";
import { resolveMobileBuildEnv } from "./lib/ios-mobilebuildmcp.mts";
import { resolveRepoRoot } from "./lib/repo-root.mjs";

const repoRoot = resolveRepoRoot(import.meta.url);
const { values } = parseArgs({
  options: {
    setup: { type: "boolean", default: false },
    profile: { type: "string", default: "ios-ux" },
    port: { type: "string", default: "19061" },
    "mock-url": { type: "string", default: "http://127.0.0.1:44180/v1" },
    cases: {
      type: "string",
      default: [
        "stream-turn",
        "stream-follow",
        "scrolled-up",
        "keyboard",
        "relaunch",
        "sidebar-open-still",
        "swipe-right-still",
        "disclosure-header-still",
        "prepend-no-jump",
        ...["up", "down"].flatMap((keyboard) =>
          ["short", "long"].flatMap((length) =>
            ["plain", "agent"].map((content) => `blank-${keyboard}-${length}-${content}`),
          ),
        ),
      ].join(","),
    },
    samples: { type: "string", default: "3" },
    out: { type: "string" },
    sessions: { type: "string" },
    app: {
      type: "string",
      default: path.join(
        repoRoot,
        "apps/ios/build/DerivedData/Build/Products/Debug-iphonesimulator/OpenClaw.app",
      ),
    },
  },
});
const profile = values.profile;
const END_MARKER = "UX-STREAM-END";
const MOCK_MODEL = "mock-openai/gpt-5.6-luna";
const SEED_PROMPT = process.env.IOS_BEHAVIOR_SEED_PROMPT ?? "UXSTREAM chunks=150 interval=0";
const REPLY_PROMPT = process.env.IOS_BEHAVIOR_REPLY_PROMPT ?? "UXSTREAM chunks=300 interval=20";
const AGENT_SEED_PROMPT =
  process.env.IOS_BEHAVIOR_AGENT_SEED_PROMPT ?? "UXAGENT steps=4 chunks=150 interval=0 label=SEED";
const AGENT_REPLY_PROMPT =
  process.env.IOS_BEHAVIOR_AGENT_REPLY_PROMPT ??
  "UXAGENT steps=4 chunks=300 interval=20 label=REPLY";
const AGENT_REPLY_LABEL = /\blabel=([A-Za-z]+)/.exec(AGENT_REPLY_PROMPT)?.[1];
const HISTORY_PROMPT =
  process.env.IOS_BEHAVIOR_HISTORY_PROMPT ?? "UXAGENT steps=8 chunks=40 interval=0 label=HISTORY";
const HISTORY_TURNS = Number(process.env.IOS_BEHAVIOR_HISTORY_TURNS ?? "40");
const replaySessions = values.sessions
  ?.split(",")
  .map((key) => key.trim())
  .filter(Boolean);
if (replaySessions?.length === 0) {
  console.error("ios:behavior: --sessions needs at least one chat.");
  process.exit(1);
}
let replayIndex = 0;

const owned: { simulator?: string; recorder?: ChildProcess } = {};

function deleteOwnedSimulator() {
  if (owned.simulator) {
    spawnSync("xcrun", ["simctl", "delete", owned.simulator]);
    owned.simulator = undefined;
  }
}

function fail(message: string): never {
  owned.recorder?.kill("SIGINT");
  deleteOwnedSimulator();
  console.error(`ios:behavior: ${message}`);
  process.exit(1);
}

function run(command: string, args: string[], options: { allowFailure?: boolean } = {}) {
  const result = spawnSync(command, args, {
    cwd: repoRoot,
    env: command === "mobilebuildmcp" ? mobileBuildEnv : undefined,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (!options.allowFailure && (result.error || result.status !== 0)) {
    fail(`${command} ${args.slice(0, 3).join(" ")} failed:\n${result.stderr || result.stdout}`);
  }
  return { ok: result.status === 0, stdout: result.stdout ?? "" };
}

const openclaw = (args: string[]) =>
  run("node", ["openclaw.mjs", "--profile", profile, ...args]).stdout.trim();

if (values.setup) {
  const dir = mkdtempSync(path.join(tmpdir(), "ios-behavior-"));
  try {
    const batch = path.join(dir, "config.json");
    writeFileSync(
      batch,
      JSON.stringify([
        { path: "gateway.mode", value: "local" },
        { path: "gateway.port", value: Number(values.port) },
        { path: "gateway.auth.mode", value: "token" },
        { path: "gateway.auth.token", value: randomBytes(24).toString("hex") },
        { path: "models.mode", value: "replace" },
        {
          path: "models.providers.mock-openai",
          value: {
            baseUrl: values["mock-url"],
            apiKey: "test",
            api: "openai-responses",
            request: { allowPrivateNetwork: true },
            models: [
              {
                id: "gpt-5.6-luna",
                name: "gpt-5.6-luna",
                api: "openai-responses",
                compat: { sendSessionIdHeader: true },
                reasoning: true,
                input: ["text", "image"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 128_000,
                maxTokens: 4096,
              },
            ],
          },
        },
        { path: "agents.defaults.model", value: { primary: MOCK_MODEL } },
        {
          path: "agents.defaults.models",
          value: { [MOCK_MODEL]: { params: { transport: "sse", openaiWsWarmup: false } } },
        },
      ]),
      { mode: 0o600 },
    );
    openclaw(["config", "set", "--batch-file", batch]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(`ios:behavior: profile ${profile} uses ${MOCK_MODEL} on port ${values.port}`);
  process.exit(0);
}

const mobileBuildEnv = resolveMobileBuildEnv();
if (!existsSync(values.app)) {
  fail(`no app at ${values.app}. Build it first (mobilebuildmcp simulator build) or pass --app.`);
}
const bundleId = run("/usr/libexec/PlistBuddy", [
  "-c",
  "Print :CFBundleIdentifier",
  path.join(values.app, "Info.plist"),
]).stdout.trim();
const samples = Number(values.samples);
const caseNames = values.cases.split(",").map((name) => name.trim());
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const outDir = path.resolve(values.out ?? path.join(repoRoot, ".artifacts/ios-behavior", stamp));
mkdirSync(outDir, { recursive: true });

let sim = process.env.IOS_SIM ?? "";
if (sim) {
  run("xcrun", ["simctl", "install", sim, values.app]);
} else {
  sim = run("xcrun", [
    "simctl",
    "create",
    `openclaw-behavior-${Date.now()}`,
    "iPhone 17",
  ]).stdout.trim();
  owned.simulator = sim;
  const paired = spawnSync(
    "node",
    [
      "--import",
      "./scripts/tsx.mjs",
      "scripts/ios-sim-pair.mts",
      "--profile",
      profile,
      "--app",
      values.app,
    ],
    { cwd: repoRoot, encoding: "utf8", env: { ...process.env, IOS_SIM: sim } },
  );
  if (paired.status !== 0) {
    fail(`pairing failed:\n${paired.stderr || paired.stdout}`);
  }
}

run("xcrun", ["simctl", "shutdown", sim], { allowFailure: true });
const keyboardPrefs = path.join(
  homedir(),
  "Library/Developer/CoreSimulator/Devices",
  sim,
  "data/Library/Preferences/com.apple.keyboard.preferences.plist",
);
for (const key of ["HardwareKeyboardLastSeen", "AutomaticMinimizationEnabled"]) {
  run("plutil", ["-replace", key, "-bool", "NO", keyboardPrefs]);
}
run("xcrun", ["simctl", "boot", sim]);
run("xcrun", ["simctl", "bootstatus", sim, "-b"]);
const launchDeadline = Date.now() + 90_000;
for (;;) {
  const launched = spawnSync("xcrun", ["simctl", "launch", sim, bundleId], { encoding: "utf8" });
  if (launched.status === 0) {
    break;
  }
  if (Date.now() > launchDeadline) {
    fail(`the app would not launch on the rebooted simulator:\n${launched.stderr}`);
  }
  await delay(2000);
}

const axe =
  process.env.MOBILEBUILDMCP_AXE_PATH ||
  path.join(run("brew", ["--prefix", "mobilebuildmcp"]).stdout.trim(), "libexec/bundled/axe");

const ui = (args: string[], options: { allowFailure?: boolean } = {}) =>
  run("mobilebuildmcp", ["ui-automation", ...args, "--simulator-id", sim], options);
function ref(pattern: RegExp): string {
  const rows = ui(["snapshot-ui", "--style", "minimal"]).stdout.split("\n");
  const row = rows.findLast((line) => pattern.test(line));
  return row?.split("|")[0]?.trim() || fail(`no element matches ${pattern} on screen.`);
}
const tap = (pattern: RegExp) => ui(["tap", "--element-ref", ref(pattern)]);

type AxNode = {
  AXLabel?: string;
  AXValue?: string;
  AXUniqueId?: string;
  frame?: { x: number; y: number; width: number; height: number };
  children?: AxNode[];
};
type AxMatch = AxNode & { frame: Rect };
function axMatches(match: (node: AxNode) => boolean) {
  const roots = JSON.parse(run(axe, ["describe-ui", "--udid", sim]).stdout) as AxNode[];
  const found: AxMatch[] = [];
  const walk = (node: AxNode) => {
    if (match(node) && node.frame) {
      found.push({ ...node, frame: node.frame });
    }
    node.children?.forEach(walk);
  };
  roots.forEach(walk);
  return found;
}
function axFrame(match: (node: AxNode) => boolean) {
  return axMatches(match).reduce<Rect | undefined>(
    (best, { frame }) => (!best || frame.height > best.height ? frame : best),
    undefined,
  );
}
function tapAt(x: number, y: number) {
  run(axe, ["tap", "-x", String(Math.round(x)), "-y", String(Math.round(y)), "--udid", sim]);
}
const keyboardShown = () => ui(["snapshot-ui", "--style", "minimal"]).stdout.includes("|space|");

async function enterText(text: string) {
  spawnSync("xcrun", ["simctl", "pbcopy", sim], { input: text });
  tap(/chat-message-input/);
  ui(["long-press", "--element-ref", ref(/chat-message-input/), "--duration", "900"]);
  await delay(800);
  const paste = axFrame((node) => node.AXLabel === "Paste") ?? fail("the edit menu has no Paste.");
  tapAt(paste.x + paste.width / 2, paste.y + paste.height / 2);
  await delay(500);
}

async function hideKeyboard() {
  const transcript = currentLayout().transcript ?? fail("no chat transcript on screen.");
  tapAt(transcript.x + transcript.width / 2, transcript.y + transcript.height * 0.85);
  await delay(1000);
}

async function waitForReply(totalMs: number) {
  const deadline = Date.now() + totalMs;
  while (Date.now() < deadline) {
    if (currentLayout().finished) {
      return;
    }
    await delay(250);
  }
  const screenshot = path.join(outDir, "timeout.png");
  run("xcrun", ["simctl", "io", sim, "screenshot", screenshot], { allowFailure: true });
  fail(`reply did not finish within ${totalMs} ms; screen: ${screenshot}`);
}

function launch(session: string) {
  const startedAt = Date.now();
  run("xcrun", [
    "simctl",
    "launch",
    "--terminate-running-process",
    sim,
    bundleId,
    "--openclaw-behavior-probe",
    "--openclaw-chat-session",
    session,
    "-AppleLanguages",
    "(en)",
    "-AppleLocale",
    "en_US",
  ]);
  ui([
    "wait-for-ui",
    "--predicate",
    "exists",
    "--identifier",
    "chat-message-input",
    "--timeout-ms",
    "25000",
  ]);
  return startedAt;
}

async function send(prompt: string) {
  await enterText(prompt);
  tap(/chat-send-message/);
}

async function readProbe(file: string): Promise<ProbeLog> {
  await delay(600);
  const container = run("xcrun", [
    "simctl",
    "get_app_container",
    sim,
    bundleId,
    "data",
  ]).stdout.trim();
  const text = readFileSync(path.join(container, "Library/Caches/behavior-probe.jsonl"), "utf8");
  writeFileSync(file, text);
  return parseProbeLog(text);
}

async function longChat(session: string, seedPrompt: string) {
  if (replaySessions) {
    replayIndex += 1;
    return replaySessions[replayIndex % replaySessions.length] ?? session;
  }
  await agentTurn(session, seedPrompt);
  return session;
}

function runAsync(command: string, args: string[]) {
  return new Promise<string>((resolve) => {
    const child = spawn(command, args, { cwd: repoRoot, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", (error) => fail(`${command} failed: ${error.message}`));
    child.on("close", (code) =>
      code === 0
        ? resolve(stdout)
        : fail(`${command} ${args.slice(0, 3).join(" ")} failed:\n${stderr || stdout}`),
    );
  });
}

const agentTurn = (session: string, message: string) =>
  runAsync("node", [
    "openclaw.mjs",
    "--profile",
    profile,
    "agent",
    "--agent",
    "main",
    "--session-key",
    `agent:main:${session}`,
    "--message",
    message,
    "--json",
  ]);

let historySeed: Promise<string> | undefined;
function seedHistory() {
  historySeed ??= (async () => {
    const key = `ux-history-${stamp}`.toLowerCase();
    console.log(`ios:behavior: seeding ${key} with ${HISTORY_TURNS} turns of "${HISTORY_PROMPT}"`);
    for (let turn = 1; turn <= HISTORY_TURNS; turn += 1) {
      await agentTurn(key, HISTORY_PROMPT);
    }
    console.log(`ios:behavior: seeded ${key}; reuse it with --sessions ${key}`);
    return key;
  })();
  return historySeed;
}

async function historyChat() {
  if (replaySessions) {
    replayIndex += 1;
    return replaySessions[replayIndex % replaySessions.length] ?? fail("no --sessions chat.");
  }
  return seedHistory();
}

const prepareHistory = async () => {
  if (!replaySessions) {
    await seedHistory();
  }
};

type ScreenSample = {
  png: string;
  screen: { width: number; height: number };
  transcript?: Rect;
  exclude: Rect[];
  plan?: string;
};
let screenCount = 0;
const screensDir = path.join(outDir, "screens");
mkdirSync(screensDir, { recursive: true });

const screenTextTool = path.join(outDir, "ios-screen-text");
const screenMotionTool = path.join(outDir, "ios-screen-motion");
for (const [tool, source] of [
  [screenTextTool, "ios-screen-text.swift"],
  [screenMotionTool, "ios-screen-motion.swift"],
] as const) {
  run("xcrun", ["swiftc", "-O", "-o", tool, path.join(repoRoot, "scripts", source)]);
}

type Layout = Omit<ScreenSample, "png"> & { finished: boolean };

function readLayout(roots: AxNode[]): Layout {
  let transcript: Rect | undefined;
  let composerTop = Infinity;
  const exclude: Rect[] = [];
  let plan: string | undefined;
  let idle = false;
  let hasEnd = false;
  const walk = (node: AxNode) => {
    const id = node.AXUniqueId ?? "";
    const text = node.AXLabel ?? "";
    idle ||= id === "chat-realtime-control";
    if (id === "chat-user-message-body" || id === "chat-assistant-run") {
      hasEnd = false;
    }
    hasEnd ||= text === END_MARKER;
    if (node.frame) {
      if (id === "chat-transcript" && (!transcript || node.frame.height > transcript.height)) {
        transcript = node.frame;
      }
      if (id === "chat-composer-surface" || id === "chat-message-input") {
        composerTop = Math.min(composerTop, node.frame.y);
      }
      if (id === "chat-activity-pill-progress" || text.startsWith("Plan, ")) {
        plan = text;
        exclude.push(node.frame);
      } else if (id.startsWith("chat-progress-card")) {
        exclude.push(node.frame);
      }
    }
    node.children?.forEach(walk);
  };
  roots.forEach(walk);
  const screen = roots[0]?.frame ?? { width: 0, height: 0 };
  if (transcript) {
    const bottom = Math.min(transcript.y + transcript.height, composerTop);
    transcript = { ...transcript, height: Math.max(0, bottom - transcript.y) };
  }
  return { screen, transcript, exclude, plan, finished: hasEnd && idle };
}

const MIN_SCREEN_SHOTS = 3;

async function watchScreen(
  label: string,
  duration: number | Promise<boolean>,
): Promise<ScreenSample[]> {
  let until = typeof duration === "number" ? Date.now() + duration : Infinity;
  const timed = async <T,>(work: Promise<T>) => {
    const start = Date.now();
    const value = await work;
    return { t: (start + Date.now()) / 2, value };
  };
  const layouts: { t: number; layout: Layout }[] = [];
  const shots: { t: number; png: string }[] = [];
  await Promise.all([
    typeof duration === "number"
      ? undefined
      : duration.finally(() => {
          until = Date.now();
        }),
    (async () => {
      do {
        const { t, value } = await timed(runAsync(axe, ["describe-ui", "--udid", sim]));
        layouts.push({ t, layout: readLayout(JSON.parse(value) as AxNode[]) });
      } while (Date.now() < until || shots.length < MIN_SCREEN_SHOTS);
    })(),
    (async () => {
      do {
        screenCount += 1;
        const png = path.join(screensDir, `${String(screenCount).padStart(4, "0")}-${label}.png`);
        const { t } = await timed(runAsync("xcrun", ["simctl", "io", sim, "screenshot", png]));
        shots.push({ t, png });
      } while (Date.now() < until || shots.length < MIN_SCREEN_SHOTS);
    })(),
  ]);
  return shots.map(({ t, png }) => {
    const { layout } = layouts.reduce((best, entry) =>
      Math.abs(entry.t - t) < Math.abs(best.t - t) ? entry : best,
    );
    const { screen, transcript, exclude, plan } = layout;
    return { png, screen, transcript, exclude, plan };
  });
}

type ScreenRead = { png: string; lines: number };

function readScreens(windows: ScreenSample[][]): ScreenRead[][] {
  const watched = windows.flat();
  const lines = new Map<string, ScreenLine[]>();
  for (let start = 0; start < watched.length; start += 50) {
    const batch = watched.slice(start, start + 50).map((entry) => entry.png);
    for (const record of run(screenTextTool, batch).stdout.trim().split("\n")) {
      if (record) {
        const parsed = JSON.parse(record) as { image: string; lines: ScreenLine[] };
        lines.set(parsed.image, parsed.lines);
      }
    }
  }
  return windows.map((shots) =>
    shots.map((entry) => ({
      png: entry.png,
      lines: entry.transcript
        ? transcriptText(lines.get(entry.png) ?? [], entry.screen, entry.transcript, entry.exclude)
            .length
        : -1,
    })),
  );
}

function screenGates(windows: ScreenRead[][], when: string): Result {
  const reads = windows.flat();
  const judged = reads.filter((entry) => entry.lines >= 0);
  const blank = judged.filter((entry) => entry.lines === 0);
  for (const entry of blank) {
    console.log(`ios:behavior: blank transcript on screen: ${entry.png}`);
  }
  for (const entry of reads.filter((read) => read.lines < 0)) {
    console.log(`ios:behavior: no transcript to judge: ${entry.png}`);
  }
  return {
    metrics: {
      screenSamples: judged.length,
      blankSamples: blank.length,
      unjudgedSamples: reads.length - judged.length,
      minTextLines: judged.length > 0 ? Math.min(...judged.map((entry) => entry.lines)) : undefined,
    },
    gates: {
      [`transcript on screen to judge ${when} (setup)`]:
        reads.length >= MIN_SCREEN_SHOTS && judged.length === reads.length,
      [`transcript text on screen ${when}`]: blank.length === 0,
    },
  };
}

type Metrics = Record<string, number | undefined>;
type DrawnWindow = {
  from: number;
  to: number;
  area: Rect;
  screenWidth: number;
  ignoreX?: [number, number];
};
type Result = {
  metrics: Metrics;
  gates: Record<string, boolean>;
  drawnMotion?: DrawnWindow[];
  writers?: Record<string, { writes: number; movedPt: number }>;
};
type Case = {
  kind: "guard" | "bad";
  prepare?: () => Promise<void>;
  run: (session: string, file: string) => Promise<Result>;
};

const isSetupGate = (gate: string) => gate.endsWith("(setup)");

function verdict(kind: Case["kind"], passes: Record<string, number>, sampleCount: number) {
  const entries = Object.entries(passes);
  if (entries.some(([gate, count]) => isSetupGate(gate) && count < sampleCount)) {
    return "setup failed";
  }
  const allPass = entries.every(([, count]) => count === sampleCount);
  if (kind === "guard") {
    return allPass ? "ok" : "regressed";
  }
  return allPass ? "bug fixed: make it a guard" : "ok (known bug)";
}

const sendTime = (log: ProbeLog) =>
  firstEvent(log.events, (event) => event.e === "mark" && event.k === "send") ??
  fail("the probe recorded no send; is this a DEBUG build with the probe?");

function streamCase(keyboardUp: boolean): Case {
  return {
    kind: "guard",
    async run(session, file) {
      launch(session);
      await enterText("UXSTREAM chunks=300 interval=40");
      if (!keyboardUp) {
        await hideKeyboard();
      }
      const keyboardAtSend = keyboardShown();
      tap(/chat-send-message/);
      await waitForReply(90_000);
      await delay(2000);
      const end = Date.now();
      const log = await readProbe(file);
      const sentAt = sendTime(log);
      const view = window(log, sentAt, end);
      const mountOf = (prefix: string) =>
        view.events.find((e) => e.e === "mount" && e.k?.startsWith(prefix) === true);
      const finalKey = mountOf("assistant/")?.k;
      const aliases = finalKey ? { [finalKey]: "live" } : {};
      const finalAt = mountOf("assistant/")?.t;
      const moved = motion(view.frames, { aliases });
      const userMount = mountOf("user/");
      const firstText = firstFrame(view.frames, (frame) => "live" in frame.f);
      const bodies = bodyCounts(view.events);
      const last = view.frames.findLast((frame) => "composer" in frame.f);
      const common: Metrics = {
        sendToBubbleMs: userMount && userMount.t - sentAt,
        sendToFirstTextMs: firstText && firstText - sentAt,
        teleports: moved.teleports,
        remounts: remounts(log.events, sentAt, end),
        liveBodies: bodies.live ?? 0,
        bubbleBodies: bodies.bubble ?? 0,
      };
      const setup = {
        [`keyboard ${keyboardUp ? "up" : "hidden"} at send (setup)`]: keyboardAtSend === keyboardUp,
      };
      if (keyboardUp) {
        const streaming = view.frames.filter(
          (frame) => firstText !== undefined && frame.t >= firstText && frame.t < (finalAt ?? end),
        );
        const followLag = percentile(
          streaming.map((frame) => hiddenBelowComposer(frame) ?? 0),
          0.95,
        );
        const hidden = hiddenBelowComposer(last);
        return {
          metrics: {
            ...common,
            backwardPt: moved.backwardPt,
            followLagP95Pt: followLag,
            hiddenAtEndPt: hidden,
          },
          gates: {
            ...setup,
            "reply followed while streaming (p95 ≤4 pt hidden)": (followLag ?? Infinity) <= 4,
            "end in view after it finishes (≤4 pt hidden)": (hidden ?? Infinity) <= 4,
            "no remounts": common.remounts === 0,
          },
        };
      }
      const pinned = motion(window(log, sentAt + 1000, end).frames, { aliases });
      const userKey = userMount?.k;
      const replyHidden = hiddenBelowComposer(last) ?? 0;
      const layout = currentLayout();
      const transcript = layout.transcript ?? fail("no transcript on screen after the reply.");
      const filled = firstFrame(
        view.frames,
        (frame) => (frame.f.live?.[1] ?? 0) > (frame.f.composer?.[0] ?? Infinity),
      );
      const stableBottom = (frame: ProbeFrame) => (frame.f.live?.[1] ?? 0) - 44;
      const early = view.frames.find(
        (frame) => frame.t >= sentAt + 1000 && stableBottom(frame) - transcript.y >= 120,
      );
      const jump = axFrame((node) => node.AXLabel === "Jump to latest reply");
      return {
        metrics: {
          ...common,
          pinnedTopPt: userKey ? last?.f[userKey]?.[0] : undefined,
          rowDriftPt: pinned.maxDriftPt,
          replyBelowFoldPt: replyHidden,
        },
        gates: {
          ...setup,
          "reply grew past the fold (setup)":
            replyHidden > 100 && filled !== undefined && early !== undefined,
          "no teleports": moved.teleports === 0,
          "no remounts": common.remounts === 0,
        },
        drawnMotion: [
          {
            from: early?.t ?? end,
            to: filled === undefined ? end : filled + 500,
            area: { ...transcript, height: early ? stableBottom(early) - transcript.y : 0 },
            screenWidth: layout.screen.width,
          },
          {
            from: filled ?? end,
            to: end,
            area: readableArea(layout),
            screenWidth: layout.screen.width,
            ignoreX: jump && [jump.x, jump.x + jump.width],
          },
        ],
      };
    },
  };
}

const JUMP_PT = 4;
const px = (value: number) => String(Math.round(value));

function currentLayout() {
  return readLayout(JSON.parse(run(axe, ["describe-ui", "--udid", sim]).stdout) as AxNode[]);
}

const SIDEBAR_SHOW = "RootTabs.Sidebar.Show";
function drawerOpen() {
  const nodes = axMatches(
    (node) => node.AXUniqueId === SIDEBAR_SHOW || node.AXUniqueId === "chat-transcript",
  );
  const transcript = nodes.find((node) => node.AXUniqueId === "chat-transcript");
  return !nodes.some((node) => node.AXUniqueId === SIDEBAR_SHOW) || (transcript?.frame.x ?? 0) > 40;
}

function rowsOnScreen(frame: ProbeFrame | undefined) {
  const bottom = frame?.f.composer?.[0] ?? Number.POSITIVE_INFINITY;
  return Object.entries(frame?.f ?? {}).filter(
    ([key, [top, rowBottom]]) => key !== "composer" && rowBottom > 0 && top < bottom,
  ).length;
}

function stillness(log: ProbeLog, from: number, to: number) {
  const moved = motion(window(log, from, to, { keepUserScroll: true }).frames);
  const writes = offsetWrites(log.events, from, to);
  return {
    driftPt: moved.maxDriftPt,
    teleports: moved.teleports,
    offsetMovedPt: offsetMovedPt(writes),
    userWrites: writes.filter(isReaderWrite).length,
    scrollPhases: scrollPhases(log.events, from, to),
  };
}

function readableArea(layout: Layout): Rect {
  const transcript = layout.transcript ?? fail("no transcript on screen.");
  const bottom = Math.min(
    transcript.y + transcript.height,
    ...layout.exclude.filter((rect) => rect.y > transcript.y).map((rect) => rect.y),
  );
  return { ...transcript, height: bottom - transcript.y };
}

async function openHistoryChat() {
  launch(await historyChat());
  await delay(3000);
  return currentLayout();
}

function drag(from: [number, number], to: [number, number], seconds: number) {
  run(axe, [
    "drag",
    "--start-x",
    px(from[0]),
    "--start-y",
    px(from[1]),
    "--end-x",
    px(to[0]),
    "--end-y",
    px(to[1]),
    "--duration",
    String(seconds),
    "--steps",
    px(seconds * 60),
    "--udid",
    sim,
  ]);
}

const DISCLOSURE_HEADER = /^(Worked|Ran |Called )/;
const isDisclosureHeader = (node: AxNode) =>
  DISCLOSURE_HEADER.test(node.AXLabel ?? "") &&
  (node.AXValue === "Collapsed" || node.AXValue === "Expanded");

function disclosureHeader(area: Rect) {
  const inView = axMatches(isDisclosureHeader).filter(({ frame }) => {
    const mid = frame.y + frame.height / 2;
    return mid > area.y + 120 && mid < area.y + area.height - 60;
  });
  return inView.findLast((node) => node.AXValue === "Collapsed") ?? inView.at(-1);
}

function headerNear(header: AxMatch) {
  return axMatches(
    (node) => isDisclosureHeader(node) && Math.abs((node.frame?.x ?? 0) - header.frame.x) <= 4,
  ).reduce<AxMatch | undefined>(
    (best, node) =>
      !best || Math.abs(node.frame.y - header.frame.y) < Math.abs(best.frame.y - header.frame.y)
        ? node
        : best,
    undefined,
  );
}

const cases: Record<string, Case> = {
  "stream-turn": streamCase(false),
  "stream-follow": streamCase(true),
  "scrolled-up": {
    kind: "guard",
    async run(session, file) {
      launch(session);
      await send("UXSTREAM chunks=150 interval=0");
      await waitForReply(60_000);
      await send("UXSTREAM chunks=2000 interval=40");
      await delay(2000);
      await hideKeyboard();
      const area =
        axFrame((node) => node.AXUniqueId === "chat-transcript") ?? fail("no transcript.");
      const x = String(Math.round(area.x + area.width / 2));
      run(axe, [
        "swipe",
        "--start-x",
        x,
        "--start-y",
        String(Math.round(area.y + area.height * 0.25)),
        "--end-x",
        x,
        "--end-y",
        String(Math.round(area.y + area.height * 0.75)),
        "--duration",
        "0.3",
        "--udid",
        sim,
      ]);
      await delay(1500);
      const holdFrom = Date.now();
      await delay(5000);
      const holdTo = Date.now();
      const log = await readProbe(file);
      const view = window(log, holdFrom, holdTo);
      const moved = motion(view.frames);
      const away = hiddenBelowComposer(lastFrameBefore(log.frames, holdFrom));
      const rebuilt = remounts(log.events, holdFrom, holdTo);
      return {
        metrics: {
          scrolledAwayPt: away,
          readingDriftPt: moved.maxDriftPt,
          teleports: moved.teleports,
          remounts: rebuilt,
        },
        gates: {
          "scrolled away from the end (setup)": (away ?? 0) > 100,
          "reading position holds (≤1 pt)": moved.maxDriftPt <= 1,
          "no remounts": rebuilt === 0,
        },
      };
    },
  },
  keyboard: {
    kind: "guard",
    async run(session, file) {
      launch(session);
      await send("UXSTREAM chunks=150 interval=0");
      await waitForReply(60_000);
      await hideKeyboard();
      const before = Date.now();
      tap(/chat-message-input/);
      await delay(1500);
      const opened = Date.now();
      await hideKeyboard();
      const after = Date.now();
      const log = await readProbe(file);
      const at = (t: number) => lastFrameBefore(log.frames, t);
      const gapBefore = composerGap(at(before));
      const gapOpen = composerGap(at(opened));
      const gapAfter = composerGap(at(after));
      const lift = (at(before)?.f.composer?.[0] ?? 0) - (at(opened)?.f.composer?.[0] ?? 0);
      const moved = motion(window(log, before, after).frames);
      const steady = (gap: number | undefined) =>
        gap !== undefined && gapBefore !== undefined && Math.abs(gap - gapBefore) <= 1;
      return {
        metrics: {
          keyboardLiftPt: Math.round(lift),
          gapBeforePt: gapBefore,
          gapOpenPt: gapOpen,
          gapAfterPt: gapAfter,
          teleports: moved.teleports,
        },
        gates: {
          "software keyboard shown (setup)": lift > 100,
          "gap steady with keyboard up (≤1 pt)": steady(gapOpen),
          "gap steady after dismiss (≤1 pt)": steady(gapAfter),
          "no teleports": moved.teleports === 0,
        },
      };
    },
  },
  relaunch: {
    kind: "guard",
    async run(session, file) {
      launch(session);
      await send("UXSTREAM chunks=150 interval=0");
      await waitForReply(60_000);
      const launches = [];
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const startedAt = launch(session);
        await delay(3000);
        const end = Date.now();
        const view = window(
          await readProbe(file.replace(/\.jsonl$/, `-${attempt}.jsonl`)),
          startedAt,
          end,
        );
        const rowsAt = firstFrame(view.frames, (frame) =>
          Object.keys(frame.f).some((key) => key.includes("/")),
        );
        const moved = motion(
          view.frames.filter((frame) => rowsAt !== undefined && frame.t >= rowsAt),
        );
        launches.push({
          composerMs: firstFrame(view.frames, (frame) => "composer" in frame.f),
          rowsMs: rowsAt && rowsAt - startedAt,
          startedAt,
          moved,
          hidden: hiddenBelowComposer(view.frames.at(-1)),
        });
      }
      const teleports = launches.reduce((sum, entry) => sum + entry.moved.teleports, 0);
      return {
        metrics: {
          launchToComposerMs: percentile(
            launches.flatMap((entry) =>
              entry.composerMs ? [entry.composerMs - entry.startedAt] : [],
            ),
            0.5,
          ),
          launchToRowsMs: percentile(
            launches.flatMap((entry) => (entry.rowsMs ? [entry.rowsMs] : [])),
            0.5,
          ),
          shiftAfterFirstRowsPt: Math.max(...launches.map((entry) => entry.moved.maxDriftPt)),
          teleports,
        },
        gates: {
          "opens at the end (≤4 pt hidden)": launches.every(
            (entry) => (entry.hidden ?? Infinity) <= 4,
          ),
        },
      };
    },
  },
  "sidebar-open-still": {
    kind: "guard",
    prepare: prepareHistory,
    async run(_session, file) {
      const layout = await openHistoryChat();
      const area = readableArea(layout);
      const y = area.y + area.height / 2;
      const routes: [string, () => void][] = [
        ["edge", () => drag([4, y], [layout.screen.width * 0.8, y + 40], 0.4)],
        ["swipe", () => drag([area.x + 40, y], [area.x + area.width * 0.75, y], 0.4)],
        [
          "button",
          () => {
            const show = axFrame((node) => node.AXUniqueId === SIDEBAR_SHOW);
            if (show) {
              tapAt(show.x + show.width / 2, show.y + show.height / 2);
            }
          },
        ],
      ];
      const rounds: {
        route: string;
        openFrom: number;
        closeFrom: number;
        end: number;
        opened: boolean;
        closed: boolean;
      }[] = [];
      for (const [route, open] of routes) {
        const openFrom = Date.now();
        open();
        await delay(1500);
        const opened = drawerOpen();
        const closeFrom = Date.now();
        if (route === "swipe") {
          drag([area.x + area.width - 16, y], [area.x + area.width * 0.25, y], 0.4);
        } else {
          tapAt(layout.screen.width - 16, y);
        }
        await delay(1500);
        const closed = !drawerOpen();
        rounds.push({ route, openFrom, closeFrom, end: Date.now(), opened, closed });
      }
      const log = await readProbe(file);
      const writers: NonNullable<Result["writers"]> = {};
      const result: Result = {
        metrics: {},
        gates: {
          "transcript rows on screen (setup)":
            rowsOnScreen(lastFrameBefore(log.frames, rounds[0]?.openFrom ?? 0)) >= 2,
        },
        writers,
      };
      for (const { route, openFrom, closeFrom, end, opened, closed } of rounds) {
        const open = stillness(log, openFrom, closeFrom);
        const close = stillness(log, closeFrom, end);
        if (route === "swipe") {
          const [release] = marks(
            window(log, closeFrom, end).events,
            "drawer-pan:close:ended:close",
          );
          result.gates["swipe: pan committed the close"] = release !== undefined;
          if (release !== undefined) {
            const counts = bodyCounts(window(log, release, release + 200).events);
            result.metrics.swipeCloseReleaseBubbleBodies = counts.bubble ?? 0;
          }
        }
        for (const [writer, entry] of Object.entries(
          offsetWriters(offsetWrites(log.events, openFrom, end)),
        )) {
          writers[`${route}: ${writer}`] = entry;
        }
        Object.assign(result.metrics, {
          [`${route}OpenDriftPt`]: open.driftPt,
          [`${route}OpenOffsetMovedPt`]: open.offsetMovedPt,
          [`${route}OpenUserWrites`]: open.userWrites,
          [`${route}OpenScrollPhases`]: open.scrollPhases,
          [`${route}CloseDriftPt`]: close.driftPt,
          [`${route}CloseOffsetMovedPt`]: close.offsetMovedPt,
          [`${route}Teleports`]: open.teleports + close.teleports,
        });
        Object.assign(result.gates, {
          [`${route}: sidebar opened (setup)`]: opened,
          [`${route}: sidebar closed (setup)`]: closed,
          [`${route}: rows hold still while the sidebar opens (≤1 pt)`]: open.driftPt <= 1,
          [`${route}: no offset writes while the sidebar opens (≤0.5 pt)`]:
            open.offsetMovedPt <= 0.5,
          [`${route}: the transcript's pan never scrolls it while the sidebar opens`]:
            open.userWrites === 0,
          [`${route}: rows hold still while the sidebar closes (≤1 pt)`]: close.driftPt <= 1,
          [`${route}: no offset writes while the sidebar closes (≤0.5 pt)`]:
            close.offsetMovedPt <= 0.5,
        });
      }
      return result;
    },
  },
  "swipe-right-still": {
    kind: "guard",
    prepare: prepareHistory,
    async run(_session, file) {
      const layout = await openHistoryChat();
      const area = readableArea(layout);
      const y = area.y + area.height / 2;
      const rounds: { shape: string; from: number; to: number; drawer: boolean }[] = [];
      for (const [shape, drift] of [
        ["down", 40],
        ["up", -40],
      ] as const) {
        const from = Date.now();
        drag([layout.screen.width * 0.2, y], [layout.screen.width * 0.85, y + drift], 0.4);
        await delay(2000);
        const to = Date.now();
        const drawer = drawerOpen();
        if (drawer) {
          tapAt(layout.screen.width - 16, y);
          await delay(1500);
        }
        rounds.push({ shape, from, to, drawer });
      }
      const log = await readProbe(file);
      const writers: NonNullable<Result["writers"]> = {};
      const result: Result = {
        metrics: {},
        gates: {
          "transcript rows on screen (setup)":
            rowsOnScreen(lastFrameBefore(log.frames, rounds[0]?.from ?? 0)) >= 2,
        },
        writers,
        drawnMotion: rounds.map(({ from, to }) => ({
          from,
          to,
          area,
          screenWidth: layout.screen.width,
        })),
      };
      for (const { shape, from, to, drawer } of rounds) {
        const still = stillness(log, from, to);
        for (const [writer, entry] of Object.entries(
          offsetWriters(offsetWrites(log.events, from, to)),
        )) {
          writers[`${shape}: ${writer}`] = entry;
        }
        Object.assign(result.metrics, {
          [`${shape}DrawerOpened`]: drawer ? 1 : 0,
          [`${shape}DriftPt`]: still.driftPt,
          [`${shape}OffsetMovedPt`]: still.offsetMovedPt,
          [`${shape}UserWrites`]: still.userWrites,
          [`${shape}ScrollPhases`]: still.scrollPhases,
          [`${shape}Teleports`]: still.teleports,
        });
        Object.assign(result.gates, {
          [`${shape}: swipe outside the edge does not open the drawer`]: !drawer,
          [`${shape}: rows hold still (≤1 pt)`]: still.driftPt <= 1,
          [`${shape}: no offset writes (≤0.5 pt)`]: still.offsetMovedPt <= 0.5,
          [`${shape}: the transcript's pan never scrolls it`]: still.userWrites === 0,
        });
      }
      return result;
    },
  },
  "disclosure-header-still": {
    kind: "guard",
    prepare: prepareHistory,
    async run(_session, file): Promise<Result> {
      const layout = await openHistoryChat();
      const area = readableArea(layout);
      let header = disclosureHeader(area);
      for (let attempt = 0; !header && attempt < 8; attempt += 1) {
        const top = area.y + area.height * 0.3;
        const x = area.x + area.width / 2;
        drag([x, top], [x, top + 200], 0.8);
        await delay(1500);
        header = disclosureHeader(area);
      }
      if (!header) {
        return { metrics: {}, gates: { "disclosure header in view (setup)": false } };
      }
      const tapped = header;
      const startedExpanded = tapped.AXValue === "Expanded";
      const midY = (rect: Rect) => rect.y + rect.height / 2;
      const firstFrom = Date.now();
      tapAt(tapped.frame.x + 24, midY(tapped.frame));
      await delay(1500);
      const afterFirst = headerNear(tapped);
      const secondFrom = Date.now();
      tapAt(tapped.frame.x + 24, midY((afterFirst ?? tapped).frame));
      await delay(1500);
      const afterSecond = headerNear(tapped);
      const end = Date.now();
      const [expanded, collapsed] = startedExpanded
        ? [afterSecond, afterFirst]
        : [afterFirst, afterSecond];
      const toggled =
        afterFirst !== undefined &&
        afterFirst.AXValue !== tapped.AXValue &&
        afterSecond?.AXValue === tapped.AXValue;
      const log = await readProbe(file);
      const atTap = lastFrameBefore(log.frames, firstFrom);
      const y = midY(tapped.frame);
      const rows = Object.entries(atTap?.f ?? {}).filter(([key]) => key !== "composer");
      const row = rows.find(([, [top, bottom]]) => top <= y && bottom >= y)?.[0];
      const bottomAt = (t: number) =>
        row === undefined ? undefined : lastFrameBefore(log.frames, t)?.f[row]?.[1];
      const firstTapRowChange =
        (bottomAt(secondFrom) ?? Number.NaN) - (bottomAt(firstFrom) ?? Number.NaN);
      const heldKeys = new Set(rows.filter(([, [top]]) => top <= y).map(([key]) => key));
      const held = motion(
        window(log, firstFrom, end, { keepUserScroll: true }).frames.map((frame) => ({
          t: frame.t,
          f: Object.fromEntries(
            Object.entries(frame.f).filter(([key]) => key === "composer" || heldKeys.has(key)),
          ),
        })),
      );
      const shift = (node: AxMatch | undefined) =>
        node ? Math.round(Math.abs(node.frame.y - tapped.frame.y) * 10) / 10 : undefined;
      const chevronRight = tapped.frame.x + tapped.frame.width;
      return {
        metrics: {
          startedExpanded: startedExpanded ? 1 : 0,
          expandShiftPt: shift(expanded),
          collapseShiftPt: shift(collapsed),
          firstTapRowChangePt: Number.isNaN(firstTapRowChange)
            ? undefined
            : Math.round(firstTapRowChange),
          heldRowDriftPt: held.maxDriftPt,
          teleports: held.teleports,
          offsetMovedPt: offsetMovedPt(offsetWrites(log.events, firstFrom, end)),
        },
        gates: {
          "disclosure header in view (setup)": true,
          "disclosure toggled both ways (setup)": toggled,
          "tapped header holds on expand (≤1 pt)": (shift(expanded) ?? Infinity) <= 1,
          "tapped header holds on collapse (≤1 pt)": (shift(collapsed) ?? Infinity) <= 1,
          "rows at and above the header hold still every frame (≤1 pt)": held.maxDriftPt <= 1,
        },
        writers: offsetWriters(offsetWrites(log.events, firstFrom, end)),
        drawnMotion: [
          {
            from: firstFrom,
            to: end,
            area: { ...area, height: tapped.frame.y + tapped.frame.height - area.y },
            screenWidth: layout.screen.width,
            ignoreX: [chevronRight - 44, chevronRight],
          },
        ],
      };
    },
  },
  "prepend-no-jump": {
    kind: "bad",
    prepare: prepareHistory,
    async run(_session, file) {
      const layout = await openHistoryChat();
      const area = readableArea(layout);
      const x = area.x + area.width / 2;
      const top = area.y + area.height * 0.25;
      const distance = Math.min(300, area.height * 0.6);
      const start = Date.now();
      const prependsSince = (log: ProbeLog) =>
        marks(log.events, "older-prepend").filter((t) => t >= start);
      let drags = 0;
      let pages = 0;
      while (drags < 90 && pages < 2) {
        drag([x, top], [x, top + distance], 1.2);
        drags += 1;
        await delay(1000);
        if (drags % 5 === 0) {
          pages = prependsSince(await readProbe(file)).length;
        }
      }
      await delay(2000);
      const end = Date.now();
      const log = await readProbe(file);
      const prepends = prependsSince(log);
      const shifts = prepends
        .map((t) => prependShift(log, t))
        .filter((shift): shift is number => shift !== undefined);
      const worst = shifts.length > 0 ? Math.max(...shifts.map(Math.abs)) : undefined;
      const resting = restingMotion(log, start, end);
      return {
        metrics: {
          pages: prepends.length,
          drags,
          worstPrependShiftPt: worst,
          largestRestingStepPt: resting.largestStepPt,
          teleports: resting.teleports,
        },
        gates: {
          "two older pages prepended (setup)": prepends.length >= 2,
          "every prepend measured (setup)": shifts.length === prepends.length,
          [`rows hold across each prepend (≤${JUMP_PT} pt beyond the reader's scroll)`]:
            (worst ?? Infinity) <= JUMP_PT,
          [`no row step >${JUMP_PT} pt while the reader is not scrolling`]:
            resting.largestStepPt <= JUMP_PT,
          "no teleports": resting.teleports === 0,
        },
        writers: offsetWriters(offsetWrites(log.events, start, end)),
      };
    },
  },
  ...blankMatrix(),
};

async function recordedReply(sessionKey: string, sentAt: number) {
  const output = await runAsync("node", [
    "openclaw.mjs",
    "--profile",
    profile,
    "gateway",
    "call",
    "chat.history",
    "--params",
    JSON.stringify({ sessionKey, limit: 1, maxChars: 500_000 }),
    "--json",
  ]);
  const history: unknown = JSON.parse(output);
  if (!isRecord(history) || !Array.isArray(history.messages)) {
    fail("chat.history did not return messages for the behavior case.");
  }
  const reply: unknown = history.messages.at(-1);
  return (
    isRecord(reply) &&
    reply.role === "assistant" &&
    typeof reply.timestamp === "number" &&
    reply.timestamp >= sentAt &&
    reply.stopReason === "stop" &&
    Array.isArray(reply.content) &&
    reply.content.some(
      (part) => isRecord(part) && typeof part.text === "string" && part.text.includes(END_MARKER),
    )
  );
}

async function waitForRecordedReply(chat: string, sentAt: number) {
  const until = sentAt + 90_000;
  for (;;) {
    const remaining = until - Date.now();
    if (remaining > 0) {
      await delay(Math.min(2000, remaining));
    }
    const finalRead = Date.now() >= until;
    const replied = await recordedReply(chat, sentAt);
    if (replied || finalRead) {
      return replied;
    }
  }
}

function blankMatrix(): Record<string, Case> {
  const matrix: Record<string, Case> = {};
  for (const keyboard of ["up", "down"] as const) {
    for (const length of ["short", "long"] as const) {
      for (const content of ["plain", "agent"] as const) {
        matrix[`blank-${keyboard}-${length}-${content}`] = {
          kind: "guard",
          async run(session) {
            const prompt = content === "agent" ? AGENT_REPLY_PROMPT : REPLY_PROMPT;
            const chat =
              length === "long"
                ? await longChat(session, content === "agent" ? AGENT_SEED_PROMPT : SEED_PROMPT)
                : session;
            launch(chat);
            await delay(2000);
            await enterText(prompt);
            if (keyboard === "down") {
              await hideKeyboard();
            }
            const keyboardAtSend = keyboardShown();
            const focused = await watchScreen("focus", 3000);
            const sentAt = Date.now();
            run(axe, ["tap", "--id", "chat-send-message", "--udid", sim]);
            const completion = waitForRecordedReply(chat, sentAt);
            const shots = await watchScreen("send", completion);
            const replied = await completion;
            const sent = [shots];
            if (replied) {
              sent.push(await watchScreen("done", 3000));
            }
            const judged = length === "short" ? sent : [focused, ...sent];
            const result = screenGates(readScreens(judged), "from focus to after the reply");
            result.gates[`keyboard ${keyboard} at send (setup)`] =
              keyboardAtSend === (keyboard === "up");
            result.gates["reply finished (setup)"] = replied;
            if (content === "agent" && AGENT_REPLY_LABEL) {
              result.gates["every agent tool step succeeded (setup)"] = sent
                .flat()
                .some(
                  (sample) =>
                    /\b(\d+) of \1 (?:steps done|completed)\b/.test(sample.plan ?? "") &&
                    sample.plan?.includes(AGENT_REPLY_LABEL),
                );
            }
            return result;
          },
        };
      }
    }
  }
  return matrix;
}

const selected = caseNames.map((name) => ({
  name,
  testCase: cases[name] ?? fail(`unknown case ${name}; known: ${Object.keys(cases).join(", ")}.`),
}));

type CaseSummary = {
  name: string;
  kind: Case["kind"];
  samples: Result[];
  passes: Record<string, number>;
  medians: Metrics;
  writers: Record<string, { writes: number; movedPt: number }>;
};
const summaries: CaseSummary[] = [];
try {
  for (const { name, testCase } of selected) {
    await testCase.prepare?.();
    const results: Result[] = [];
    for (let sample = 1; sample <= samples; sample += 1) {
      const session = `ux-${name}-${stamp}-${sample}`.toLowerCase();
      const file = path.join(outDir, `${name}-${sample}.jsonl`);
      const recording = path.join(outDir, `${name}-${sample}.mp4`);
      const video = spawn("xcrun", ["simctl", "io", sim, "recordVideo", "--force", recording], {
        stdio: ["ignore", "ignore", "pipe"],
      });
      owned.recorder = video;
      const videoStartedAt = await new Promise<number>((resolve) => {
        const stopped = () =>
          fail(`the recording of ${name} #${sample} stopped before it started.`);
        video.once("exit", stopped);
        video.stderr.setEncoding("utf8").on("data", (chunk: string) => {
          if (chunk.includes("Recording started")) {
            video.off("exit", stopped);
            resolve(Date.now());
          }
        });
      });
      const result = await testCase.run(session, file);
      const settled = screenGates(
        readScreens([await watchScreen(`${name}-end`, 1500)]),
        "at the end",
      );
      Object.assign(result.gates, settled.gates);
      result.metrics.endTextLines = settled.metrics.minTextLines;
      video.kill("SIGINT");
      if (video.exitCode === null) {
        await new Promise((resolve) => {
          video.once("exit", resolve);
        });
      }
      owned.recorder = undefined;
      if (result.drawnMotion) {
        const measured = result.drawnMotion.map(({ from, to, area, screenWidth, ignoreX }) => {
          const args = [area.x, area.y, area.width, area.height, screenWidth, ...(ignoreX ?? [])];
          return JSON.parse(
            run(screenMotionTool, [
              recording,
              ...[(from - videoStartedAt) / 1000, (to - videoStartedAt) / 1000].map(String),
              ...args.map((value) => String(Math.round(value))),
            ]).stdout,
          ) as { frames: number; strips: number; maxMovePt: number; unexplainedFrames: number };
        });
        console.log(`ios:behavior: ${name} #${sample} drawn windows ${JSON.stringify(measured)}`);
        result.metrics.drawnMovePt = Math.max(...measured.map((entry) => entry.maxMovePt));
        result.metrics.drawnUnexplainedFrames = measured.reduce(
          (sum, entry) => sum + entry.unexplainedFrames,
          0,
        );
        result.gates["recording covers each window with content (setup)"] = measured.every(
          (entry) => entry.frames >= 1 && entry.strips >= 2,
        );
        result.gates["drawn transcript holds still (≤1 pt)"] = result.metrics.drawnMovePt <= 1;
      }
      results.push(result);
      console.log(`ios:behavior: ${name} #${sample} ${JSON.stringify(result.metrics)}`);
      if (result.writers) {
        console.log(
          `ios:behavior: ${name} #${sample} offset writers ${JSON.stringify(result.writers)}`,
        );
      }
    }
    const passes: Record<string, number> = {};
    for (const gate of new Set(results.flatMap((result) => Object.keys(result.gates)))) {
      passes[gate] = results.filter((result) => result.gates[gate]).length;
    }
    const medians: Metrics = {};
    for (const metric of new Set(results.flatMap((result) => Object.keys(result.metrics)))) {
      const numbers = results
        .map((result) => result.metrics[metric])
        .filter((value): value is number => value !== undefined);
      medians[metric] = percentile(numbers, 0.5);
    }
    const writers: CaseSummary["writers"] = {};
    for (const [writer, entry] of results.flatMap((result) =>
      Object.entries(result.writers ?? {}),
    )) {
      const total = (writers[writer] ??= { writes: 0, movedPt: 0 });
      total.writes += entry.writes;
      total.movedPt = Math.round((total.movedPt + entry.movedPt) * 10) / 10;
    }
    summaries.push({ name, kind: testCase.kind, samples: results, passes, medians, writers });
  }
} finally {
  deleteOwnedSimulator();
}

const lines = [
  `# iOS behavior ${stamp}`,
  "",
  `${samples} samples per case. Gate column: samples that passed.`,
  "",
];
for (const summary of summaries) {
  const caseVerdict = verdict(summary.kind, summary.passes, samples);
  lines.push(
    `## ${summary.name} (${summary.kind}): ${caseVerdict}`,
    "",
    "| Gate | Result |",
    "| --- | --- |",
  );
  for (const [gate, count] of Object.entries(summary.passes)) {
    lines.push(`| ${gate} | ${count}/${samples}${count === samples ? "" : " FAIL"} |`);
  }
  lines.push("", "| Metric (median) | Value |", "| --- | --- |");
  for (const [metric, value] of Object.entries(summary.medians)) {
    lines.push(`| ${metric} | ${value ?? "n/a"} |`);
  }
  if (Object.keys(summary.writers).length > 0) {
    lines.push("", "| Offset writer (all samples) | Writes | Moved pt |", "| --- | --- | --- |");
    for (const [writer, entry] of Object.entries(summary.writers)) {
      lines.push(`| ${writer.replaceAll("|", "\\|")} | ${entry.writes} | ${entry.movedPt} |`);
    }
  }
  lines.push("");
}
writeFileSync(path.join(outDir, "summary.json"), JSON.stringify(summaries, null, 2));
writeFileSync(path.join(outDir, "summary.md"), lines.join("\n"));
console.log(lines.join("\n"));
console.log(`ios:behavior: probe logs and summary in ${outDir}`);
const failed = summaries.some(
  (summary) => !verdict(summary.kind, summary.passes, samples).startsWith("ok"),
);
process.exit(failed ? 1 : 0);

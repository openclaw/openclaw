// Prompt Snapshots tests cover prompt snapshots script behavior.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  materializeCodexDynamicToolSnapshot,
  materializeCodexPromptSnapshot,
  materializeCodexPromptSnapshotDelta,
} from "../../scripts/generate-prompt-snapshots.js";
import { deleteStalePromptSnapshotFiles } from "../../scripts/prompt-snapshot-files.js";
import { getPluginModuleLoaderStats } from "../../src/plugins/plugin-module-loader-cache.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "../../src/state/openclaw-state-db-contract.js";
import { resolveOpenClawStateSqlitePath } from "../../src/state/openclaw-state-db.paths.js";
import {
  restoreStateDirEnv,
  setStateDirEnv,
  snapshotStateDirEnv,
} from "../../src/test-helpers/state-dir-env.js";
import { createHappyPathPromptSnapshotFiles } from "../helpers/agents/happy-path-prompt-snapshots.js";
import {
  CODEX_PROMPT_SNAPSHOT_BASE_SCENARIO,
  CODEX_PROMPT_SNAPSHOT_FILES,
  CODEX_RUNTIME_HAPPY_PATH_PROMPT_SNAPSHOT_DIR,
  LOCAL_OLLAMA_PROMPT_SNAPSHOT_DIR,
} from "../helpers/agents/prompt-snapshot-paths.js";

function readCommittedSnapshot(fileName: string): string {
  return fs.readFileSync(path.join(CODEX_RUNTIME_HAPPY_PATH_PROMPT_SNAPSHOT_DIR, fileName), "utf8");
}

function renderedPromptSection(content: string, heading: string, nextHeading: string): string {
  const start = content.indexOf(heading);
  const end = content.indexOf(nextHeading, start + heading.length);
  if (start === -1 || end === -1) {
    throw new Error(`Missing rendered prompt section ${heading}`);
  }
  return content.slice(start, end);
}

// Codex app-server Telegram turn: the bytes measured on main when set, plus 5%, rounded up to
// 256 B. Growth within that margin passes; lower a ceiling when a change shrinks its surface.
const CODEX_APP_SERVER_PROMPT_BUDGET_BYTES = 12_544;
const CODEX_APP_SERVER_TOOLS_BUDGET_BYTES = 65_792;

let generated: Awaited<ReturnType<typeof createHappyPathPromptSnapshotFiles>>;
let pluginLoaderCallsBefore: number;
let pluginLoaderCallsAfter: number;
let poisonedStateRoot: string | undefined;
const stateDirEnv = snapshotStateDirEnv();

describe("happy path prompt snapshots", () => {
  beforeAll(async () => {
    poisonedStateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-prompt-snapshot-poison-"));
    const databasePath = resolveOpenClawStateSqlitePath({
      ...process.env,
      OPENCLAW_STATE_DIR: poisonedStateRoot,
    });
    fs.mkdirSync(path.dirname(databasePath), { recursive: true });
    const database = new DatabaseSync(databasePath);
    try {
      database.exec(`PRAGMA user_version = ${OPENCLAW_STATE_SCHEMA_VERSION + 1}`);
    } finally {
      database.close();
    }
    setStateDirEnv(poisonedStateRoot);

    // Optional media credentials must not widen or cold-load the pinned tool catalog.
    vi.stubEnv("OPENAI_API_KEY", "test-prompt-snapshot-openai");
    vi.stubEnv("ZAI_API_KEY", "test-prompt-snapshot-zai");
    pluginLoaderCallsBefore = getPluginModuleLoaderStats().calls;
    generated = await createHappyPathPromptSnapshotFiles();
    pluginLoaderCallsAfter = getPluginModuleLoaderStats().calls;
  }, 300_000);

  afterAll(() => {
    vi.unstubAllEnvs();
    restoreStateDirEnv(stateDirEnv);
    if (poisonedStateRoot) {
      fs.rmSync(poisonedStateRoot, { recursive: true, force: true });
    }
  });

  it("reconstructs complete Codex tool catalogs from readable full-tool overrides", async () => {
    const scenarios = [
      { name: "telegram-direct", replacements: [] },
      { name: "discord-group", replacements: ["message", "sessions_spawn"] },
    ];

    for (const { name, replacements } of scenarios) {
      const fileName = `codex-dynamic-tools.${name}.json`;
      const expected = generated.find((file) => path.basename(file.path) === fileName);
      expect(expected, `missing complete generated tool catalog for ${name}`).toBeDefined();

      const committed = JSON.parse(readCommittedSnapshot(fileName)) as
        | unknown[]
        | {
            base: string;
            replace: Record<string, { name: string; inputSchema?: unknown; tools?: unknown[] }>;
          };
      if (Array.isArray(committed)) {
        expect(replacements).toEqual([]);
      } else {
        expect(committed.base).toBe("codex-dynamic-tools.telegram-direct.json");
        expect(Object.keys(committed.replace)).toEqual(replacements);
        for (const [toolName, tool] of Object.entries(committed.replace)) {
          expect(tool.name).toBe(toolName);
          expect(tool.inputSchema !== undefined || Array.isArray(tool.tools)).toBe(true);
        }
      }

      const materialized = await materializeCodexDynamicToolSnapshot(name);
      expect(JSON.parse(materialized)).toEqual(JSON.parse(expected!.content));

      if (name === "telegram-direct") {
        const specs = JSON.parse(expected!.content) as Array<{
          type: "function" | "namespace";
          name: string;
          deferLoading?: boolean;
          tools?: Array<{ name: string; deferLoading?: boolean }>;
        }>;
        const directFunctions = specs.filter((spec) => spec.type === "function");
        const searchableNamespace = specs.find(
          (spec) => spec.type === "namespace" && spec.name === "openclaw",
        );
        expect(directFunctions).toEqual(
          expect.arrayContaining([expect.objectContaining({ name: "sessions_spawn" })]),
        );
        expect(directFunctions.find((spec) => spec.name === "sessions_spawn")).not.toHaveProperty(
          "deferLoading",
        );
        expect(searchableNamespace?.tools).toEqual(
          expect.arrayContaining(
            ["session_status", "web_fetch", "web_search"].map((toolName) =>
              expect.objectContaining({ name: toolName, deferLoading: true }),
            ),
          ),
        );
        expect(directFunctions.map((spec) => spec.name)).not.toEqual(
          expect.arrayContaining(["session_status", "web_fetch", "web_search"]),
        );
      }
    }
  });

  it("keeps the Codex app-server prompt and tool specs within budget", () => {
    const content = (fileName: string) => {
      const file = generated.find((candidate) => path.basename(candidate.path) === fileName);
      if (!file) {
        throw new Error(`missing generated ${fileName}`);
      }
      return file.content;
    };
    // Every model-bound layer is a fenced block after this heading; metadata fences are `json`.
    const snapshot = content(CODEX_PROMPT_SNAPSHOT_FILES["telegram-direct"]);
    const layersStart = snapshot.indexOf("## Reconstructed Model-Bound Prompt Layers");
    if (layersStart === -1) {
      throw new Error("Missing model-bound prompt layers");
    }
    const layers = snapshot.slice(layersStart);
    let promptBytes = 0;
    for (const { groups } of layers.matchAll(
      /^(?<fence>`{3,})(?<info>\w*)\n(?<body>[\s\S]*?)\n\k<fence>$/gmu,
    )) {
      if (groups?.info !== "json") {
        promptBytes += Buffer.byteLength(groups?.body ?? "", "utf8");
      }
    }
    expect.soft(promptBytes).toBeLessThanOrEqual(CODEX_APP_SERVER_PROMPT_BUDGET_BYTES);
    const tools = JSON.stringify(JSON.parse(content("codex-dynamic-tools.telegram-direct.json")));
    expect
      .soft(Buffer.byteLength(tools, "utf8"))
      .toBeLessThanOrEqual(CODEX_APP_SERVER_TOOLS_BUDGET_BYTES);
  });

  it("rejects invalid Codex dynamic-tool materialization scenarios", async () => {
    await expect(materializeCodexDynamicToolSnapshot("../outside")).rejects.toThrow(
      "Invalid Codex dynamic-tool snapshot scenario",
    );
  });

  it("rejects unknown and noncanonical Codex prompt deltas", async () => {
    await expect(materializeCodexPromptSnapshot("../outside")).rejects.toThrow(
      "Unknown Codex prompt snapshot scenario",
    );
    const scenario = "discord-group";
    const fileName = CODEX_PROMPT_SNAPSHOT_FILES[scenario];
    const base = readCommittedSnapshot(
      CODEX_PROMPT_SNAPSHOT_FILES[CODEX_PROMPT_SNAPSHOT_BASE_SCENARIO],
    );
    const delta = readCommittedSnapshot(`${fileName}.diff`);
    const corruptions = [
      `${delta}\ntrailing text\n`,
      delta.replace("\n", "\r\n"),
      `${delta}\n${delta}`,
      delta.replace(fileName, "wrong.md"),
      delta.replace(/sha256=[a-f0-9]{64}/u, `sha256=${"0".repeat(64)}`),
    ];
    for (const corrupt of corruptions) {
      expect(() => materializeCodexPromptSnapshotDelta({ scenario, base, delta: corrupt })).toThrow(
        /Codex prompt snapshot/u,
      );
    }
  });

  it("generates snapshots without jiti plugin-loader fallbacks", async () => {
    // Perf contract for the check-prompt-snapshots CI lane: scenario channel
    // plugins are preloaded through the ambient module graph. A jiti
    // plugin-loader call here means a scenario channel (or another plugin
    // surface) fell back to source re-transpilation, which re-evaluates the
    // core graph and stalls the lane by minutes.
    expect(generated.length).toBeGreaterThan(0);
    const stats = getPluginModuleLoaderStats();
    expect(
      pluginLoaderCallsAfter - pluginLoaderCallsBefore,
      `prompt snapshot generation hit the jiti plugin loader; targets: ${stats.topSourceTransformTargets
        .map((entry) => entry.target)
        .join(", ")}`,
    ).toBe(0);
  });

  it("deletes stale generated snapshot artifacts", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-prompt-snapshot-stale-"));
    try {
      const snapshotDir = path.join(root, CODEX_RUNTIME_HAPPY_PATH_PROMPT_SNAPSHOT_DIR);
      fs.mkdirSync(snapshotDir, { recursive: true });
      fs.mkdirSync(path.join(root, LOCAL_OLLAMA_PROMPT_SNAPSHOT_DIR), { recursive: true });
      const stalePaths = ["stale-snapshot.md", "stale-snapshot.md.patch"].map((fileName) =>
        path.join(CODEX_RUNTIME_HAPPY_PATH_PROMPT_SNAPSHOT_DIR, fileName),
      );
      stalePaths.push(path.join(LOCAL_OLLAMA_PROMPT_SNAPSHOT_DIR, "stale-snapshot.json"));
      const currentPath = path.join(
        CODEX_RUNTIME_HAPPY_PATH_PROMPT_SNAPSHOT_DIR,
        "current-snapshot.md.diff",
      );
      for (const stalePath of stalePaths) {
        fs.writeFileSync(path.join(root, stalePath), "stale\n");
      }
      fs.writeFileSync(path.join(root, currentPath), "current\n");

      const deleted = await deleteStalePromptSnapshotFiles(root, [{ path: currentPath }]);

      expect(deleted.toSorted()).toEqual(stalePaths.toSorted());
      for (const stalePath of stalePaths) {
        expect(fs.existsSync(path.join(root, stalePath))).toBe(false);
      }
      expect(fs.readFileSync(path.join(root, currentPath), "utf8")).toBe("current\n");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("renders every additional-context value with its native role before the current input", () => {
    const telegram = generated.find(
      (file) =>
        path.basename(file.path) ===
        CODEX_PROMPT_SNAPSHOT_FILES[CODEX_PROMPT_SNAPSHOT_BASE_SCENARIO],
    )!.content;
    const turnSection = renderedPromptSection(
      telegram,
      "## Turn Start Params",
      "## Reconstructed Model-Bound Prompt Layers",
    );
    const turn = JSON.parse(turnSection.match(/```json\n([\s\S]*?)\n```/u)![1]!) as {
      additionalContext: Record<string, { kind: "application" | "untrusted"; value: string }>;
    };
    expect(Object.keys(turn.additionalContext)).toEqual(
      expect.arrayContaining(["openclaw_current_sender", "openclaw_temporal_context"]),
    );
    let previous = telegram.indexOf("### Developer: Codex Collaboration Mode Instructions");
    const userInput = telegram.indexOf("### User: Turn Input Text");
    const contextTexts: string[] = [];
    // Canonical ASCII keys in Codex's BTreeMap order, independent of the renderer's sorter.
    const keyOrder = [
      "openclaw_active_computer",
      "openclaw_current_sender",
      "openclaw_source_delivery",
      "openclaw_temporal_context",
    ].filter((key) => Object.hasOwn(turn.additionalContext, key));
    expect(keyOrder).toHaveLength(Object.keys(turn.additionalContext).length);
    for (const key of keyOrder) {
      const entry = turn.additionalContext[key]!;
      const role = entry.kind === "application" ? "Developer" : "User";
      const tag = entry.kind === "application" ? key : `external_${key}`;
      const index = telegram.indexOf(`### ${role}: OpenClaw Additional Context (${key})`);
      expect(index).toBeGreaterThan(previous);
      expect(index).toBeLessThan(userInput);
      const text = `<${tag}>${entry.value}</${tag}>`;
      expect(telegram.slice(index, userInput)).toContain(text);
      contextTexts.push(text);
      previous = index;
    }
    const statsSection = renderedPromptSection(
      telegram,
      "### Rough Text Token Estimates",
      "### System: OpenClaw Base Instructions",
    );
    const stats = JSON.parse(statsSection.match(/```json\n([\s\S]*?)\n```/u)![1]!) as {
      additionalContext: { chars: number };
    };
    expect(stats.additionalContext.chars).toBe(contextTexts.join("\n\n").length);
  });

  it.each(["telegram-direct", "discord-group"])(
    "gives the %s chat a usable reply route",
    async (scenario) => {
      const snapshot = await materializeCodexPromptSnapshot(scenario);
      const section = renderedPromptSection(
        snapshot,
        "## Turn Start Params",
        "## Reconstructed Model-Bound Prompt Layers",
      );
      const turn = JSON.parse(section.match(/```json\n([\s\S]*?)\n```/u)![1]!) as {
        additionalContext: { openclaw_source_delivery: { value: string } };
      };
      const guidance = turn.additionalContext.openclaw_source_delivery.value;
      expect(guidance).toContain("You MUST use `message(action=send)`");
      expect(guidance).toContain("Omit `target` to send here");
    },
  );

  it("keeps workspace persona on the thread, outside collaboration and user-input history", async () => {
    for (const scenario of ["telegram-direct", "discord-group"]) {
      const snapshot = await materializeCodexPromptSnapshot(scenario);
      const turnSection = renderedPromptSection(
        snapshot,
        "## Turn Start Params",
        "## Reconstructed Model-Bound Prompt Layers",
      );
      const turn = JSON.parse(turnSection.match(/```json\n([\s\S]*?)\n```/u)![1]!) as {
        collaborationMode: { settings: { developer_instructions: string | null } };
      };
      expect(turn.collaborationMode.settings.developer_instructions).toBeNull();
      const parentLocal = renderedPromptSection(
        snapshot,
        "### Request Instructions: OpenClaw Parent-Local Context",
        "### Developer: Codex Permission Instructions",
      );
      expect(parentLocal).not.toContain("## OpenClaw Agent Soul");
      const shared = renderedPromptSection(
        snapshot,
        "### Developer: OpenClaw Runtime Instructions",
        "### Developer: Codex Collaboration Mode Instructions",
      );
      expect(shared).toContain("## OpenClaw Agent Soul");
      for (const name of ["SOUL.md", "IDENTITY.md", "USER.md"]) {
        expect(shared).toContain("<" + name + " contents will be here>");
      }
      expect(shared).toContain("<collaboration_mode>");
      expect(shared).toContain("silence is not an answer or approval");
      expect(shared).toContain("```text\n<thread_policy>\n");
      expect(shared).toContain("\n</thread_policy>\n```");
      const collaboration = renderedPromptSection(
        snapshot,
        "### Developer: Codex Collaboration Mode Instructions",
        "### User: Turn Input Text",
      );
      const input = renderedPromptSection(
        snapshot,
        "### User: Turn Input Text",
        "### Tools: Dynamic Tool Catalog",
      );
      for (const nativeHistory of [collaboration, input]) {
        expect(nativeHistory).not.toContain("<SOUL.md contents will be here>");
        expect(nativeHistory).not.toContain("<IDENTITY.md contents will be here>");
        expect(nativeHistory).not.toContain("<USER.md contents will be here>");
      }
      expect(collaboration).not.toContain("HEARTBEAT.md");
      expect(snapshot).not.toContain("Heartbeat = useful proactive progress");
      expect(snapshot).not.toContain("This is an OpenClaw heartbeat turn.");
      expect(snapshot).not.toContain("simulatedHeartbeatWorkspaceFile");
    }
  });
});

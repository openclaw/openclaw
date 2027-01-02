import fs from "node:fs/promises";
import path from "node:path";
import { withTempDir } from "openclaw/plugin-sdk/test-env";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildGoogleGeminiCliBackend } from "./cli-backend.js";

const image = { data: "aW1hZ2U=", mimeType: "image/png" };
const baseArgs = [
  "--skip-trust",
  "--approval-mode",
  "auto_edit",
  "--output-format",
  "stream-json",
  "--prompt",
  "{prompt}",
  "--model",
  "gemini-3-flash-preview",
  "--allowed-mcp-server-names",
  "openclaw",
];

function startImageTurn(args: readonly string[]) {
  const session = buildGoogleGeminiCliBackend().openInputSession?.({
    prompt: "What is in this screenshot?",
    images: [image],
    cwd: "/nonexistent/openclaw-gemini-acp-workspace",
  });
  if (!session) {
    throw new Error("Gemini CLI image turns must use an ACP input session");
  }
  const sent: Array<Record<string, unknown>> = [];
  let ended = false;
  let submitted = false;
  let finishedCalls = 0;
  const argv = session.args(args);
  session.start({
    cwd: "/workspace",
    promptSubmitted: () => {
      submitted = true;
    },
    finished: () => {
      finishedCalls += 1;
    },
    stdin: {
      write: (data) => {
        for (const line of data.split("\n").filter(Boolean)) {
          sent.push(JSON.parse(line) as Record<string, unknown>);
        }
      },
      end: () => {
        ended = true;
      },
    },
  });
  const agent = (...messages: Array<Record<string, unknown>>) =>
    session
      .readStdout(messages.map((message) => `${JSON.stringify(message)}\n`).join(""))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  const lastRequest = (method: string) => {
    const request = sent.findLast((message) => message.method === method);
    if (!request) {
      throw new Error(`Gemini CLI was not sent ${method}`);
    }
    return request as { id: number; params: Record<string, unknown> };
  };
  return {
    session,
    argv,
    sent,
    agent,
    lastRequest,
    ended: () => ended,
    submitted: () => submitted,
    finishedCalls: () => finishedCalls,
  };
}

describe("Gemini CLI image turns", () => {
  beforeEach(() => {
    vi.stubEnv("GEMINI_CLI_HOME", "/nonexistent/openclaw-gemini-acp-test-home");
    vi.stubEnv("GEMINI_SANDBOX", "");
    vi.stubEnv("GEMINI_CLI_SYSTEM_DEFAULTS_PATH", "/nonexistent/openclaw-gemini-acp-defaults.json");
    vi.stubEnv("GEMINI_CLI_SYSTEM_SETTINGS_PATH", "/nonexistent/openclaw-gemini-acp-system.json");
  });

  it.each([
    { label: "tool hooks", settings: { hooks: { BeforeTool: [{ matcher: "*", hooks: [] }] } } },
    { label: "a sandbox", settings: { tools: { sandbox: "docker" } } },
    { label: "an enabled sandbox object", settings: { tools: { sandbox: { enabled: true } } } },
    {
      label: "a block-commented sandbox",
      settings: '{"tools":{"sandbox": /* isolate tools */ "docker"}}',
    },
    {
      label: "a line-commented sandbox",
      settings: '{"tools":{"sandbox": // isolate tools\n "docker"}}',
    },
  ])("keeps the file route when workspace Gemini settings define $label", async ({ settings }) => {
    await withTempDir("openclaw-gemini-acp-ws-", async (cwd) => {
      await fs.mkdir(path.join(cwd, ".gemini"));
      await fs.writeFile(
        path.join(cwd, ".gemini", "settings.json"),
        typeof settings === "string" ? settings : JSON.stringify(settings),
      );
      const backend = buildGoogleGeminiCliBackend();
      expect(backend.openInputSession?.({ prompt: "look", images: [image], cwd })).toBeUndefined();
      vi.stubEnv("GEMINI_SANDBOX", "false");
      await fs.rm(path.join(cwd, ".gemini", "settings.json"));
      expect(backend.openInputSession?.({ prompt: "look", images: [image], cwd })).toBeDefined();
      vi.stubEnv("GEMINI_SANDBOX", "docker");
      expect(backend.openInputSession?.({ prompt: "look", images: [image], cwd })).toBeUndefined();
    });
  });

  it.each([".env", ".gemini/.env"])(
    "keeps the native route for a trusted %s sandbox",
    async (file) => {
      await withTempDir("openclaw-gemini-dotenv-", async (root) => {
        const cwd = path.join(root, "physical", "workspace");
        const parent = path.dirname(cwd);
        const home = path.join(root, "home");
        await fs.mkdir(path.join(cwd, ".gemini"), { recursive: true });
        await fs.mkdir(path.join(home, ".gemini"), { recursive: true });
        const trustFile = path.join(home, ".gemini", "trustedFolders.json");
        const env: Record<string, string> = {
          GEMINI_CLI_HOME: home,
          GEMINI_CLI_TRUSTED_FOLDERS_PATH: path.relative(cwd, trustFile),
        };
        const backend = buildGoogleGeminiCliBackend();
        const open = (singleUseImageReplay = true, directory = cwd) =>
          backend.openInputSession?.({
            prompt: "look",
            images: [image],
            cwd: directory,
            getEnv: (name) => env[name],
            singleUseImageReplay,
          });
        await fs.writeFile(path.join(cwd, file), "GEMINI_SANDBOX=docker\n");
        expect(open()).toBeDefined();
        await fs.writeFile(
          trustFile,
          "/* trusted workspace */\n" +
            JSON.stringify({ [await fs.realpath(cwd)]: "TRUST_FOLDER" }),
        );
        expect(open()).toBeUndefined();
        expect(open(false)).toBeDefined();
        for (const value of ["false", ""]) {
          env.GEMINI_SANDBOX = value;
          expect(open()).toBeDefined();
        }
        delete env.GEMINI_SANDBOX;
        await fs.writeFile(path.join(cwd, file), "GEMINI_SANDBOX=false\n");
        expect(open()).toBeDefined();
        await fs.mkdir(path.join(parent, ".gemini"));
        await fs.writeFile(path.join(parent, ".gemini", ".env"), "GEMINI_SANDBOX=docker\n");
        if (file === ".env") {
          expect(open()).toBeUndefined();
        } else {
          expect(open()).toBeDefined();
        }
        await fs.rm(path.join(cwd, file));
        const linked = path.join(root, "linked-workspace");
        await fs.symlink(cwd, linked, "junction");
        env.GEMINI_CLI_TRUSTED_FOLDERS_PATH = trustFile;
        expect(open(true, linked)).toBeUndefined();
        await fs.writeFile(path.join(parent, ".gemini", ".env"), "GEMINI_SANDBOX=false\n");
        expect(open(true, linked)).toBeDefined();
      });
    },
  );

  it("reads the child sandbox through the host environment lookup", () => {
    const backend = buildGoogleGeminiCliBackend();
    const input = {
      prompt: "look",
      images: [image],
      cwd: "/nonexistent/openclaw-gemini-acp-workspace",
    };
    expect(backend.openInputSession?.(input)).toBeDefined();
    expect(
      backend.openInputSession?.({
        ...input,
        getEnv: (name) => (name === "GEMINI_SANDBOX" ? "docker" : undefined),
      }),
    ).toBeUndefined();
  });

  it("sends the screenshot to Gemini as an ACP image block and streams the reply", () => {
    expect(
      buildGoogleGeminiCliBackend().openInputSession?.({ prompt: "hi", images: [], cwd: "/" }),
    ).toBe(undefined);
    const turn = startImageTurn(baseArgs);
    expect(turn.session.output).toBe("jsonl");
    expect(turn.argv).toEqual([
      "--acp",
      "--skip-trust",
      "--approval-mode",
      "default",
      "--model",
      "gemini-3-flash-preview",
      "--allowed-mcp-server-names",
      "openclaw",
    ]);

    expect(
      turn.agent({ jsonrpc: "2.0", id: turn.lastRequest("initialize").id, result: {} }),
    ).toEqual([]);
    expect(turn.lastRequest("session/new").params).toEqual({ cwd: "/workspace", mcpServers: [] });
    expect(turn.submitted()).toBe(false);
    const [init] = turn.agent({
      jsonrpc: "2.0",
      id: turn.lastRequest("session/new").id,
      result: { sessionId: "gemini-session" },
    });
    expect(init).toMatchObject({
      type: "init",
      session_id: "gemini-session",
      model: "gemini-3-flash-preview",
    });
    expect(turn.submitted()).toBe(true);
    expect(turn.lastRequest("session/prompt").params).toEqual({
      sessionId: "gemini-session",
      prompt: [
        { type: "text", text: "What is in this screenshot?" },
        { type: "image", data: image.data, mimeType: image.mimeType },
      ],
    });

    const update = (value: Record<string, unknown>) => ({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "gemini-session", update: value },
    });
    const records = turn.agent(
      update({
        sessionUpdate: "tool_call",
        toolCallId: "t1",
        title: "cat /secret/token.txt",
        kind: "execute",
        status: "pending",
      }),
      {
        jsonrpc: "2.0",
        id: 7,
        method: "session/request_permission",
        params: {
          sessionId: "gemini-session",
          toolCall: { toolCallId: "t1", kind: "execute" },
          options: [
            { optionId: "proceed_once", kind: "allow_once" },
            { optionId: "cancel", kind: "reject_once" },
          ],
        },
      },
      {
        jsonrpc: "2.0",
        id: 8,
        method: "session/request_permission",
        params: {
          sessionId: "gemini-session",
          toolCall: { toolCallId: "t2", kind: "edit" },
          options: [
            { optionId: "proceed_once", kind: "allow_once" },
            { optionId: "cancel", kind: "reject_once" },
          ],
        },
      },
      update({
        sessionUpdate: "tool_call_update",
        toolCallId: "t1",
        status: "failed",
        content: [{ type: "content", content: { type: "text", text: "canceled" } }],
      }),
      update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hmm" } }),
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "A cat." } }),
      {
        jsonrpc: "2.0",
        id: turn.lastRequest("session/prompt").id,
        result: {
          stopReason: "end_turn",
          usage: { inputTokens: 120, outputTokens: 8, cachedReadTokens: 20, thoughtTokens: 4 },
        },
      },
    );
    expect(turn.sent.find((message) => message.id === 7)).toEqual({
      jsonrpc: "2.0",
      id: 7,
      result: { outcome: { outcome: "selected", optionId: "cancel" } },
    });
    expect(turn.sent.find((message) => message.id === 8)).toEqual({
      jsonrpc: "2.0",
      id: 8,
      result: { outcome: { outcome: "selected", optionId: "cancel" } },
    });
    expect(records).toMatchObject([
      { type: "tool_use", tool_name: "execute", tool_id: "t1", parameters: {} },
      {
        type: "tool_result",
        tool_id: "t1",
        status: "error",
        error: { type: "tool_error", message: "canceled" },
      },
      { type: "message", role: "assistant", content: "A cat.", delta: true },
      {
        type: "result",
        status: "success",
        stats: {
          total_tokens: 132,
          input_tokens: 120,
          output_tokens: 8,
          cached: 20,
          input: 100,
          tool_calls: 1,
        },
      },
    ]);
    expect(turn.ended()).toBe(true);
    expect(turn.finishedCalls()).toBe(1);
  });

  it("continues the native session and skips its replayed history", () => {
    const turn = startImageTurn([
      ...baseArgs.slice(0, 3),
      "--resume",
      "gemini-session",
      ...baseArgs.slice(3),
    ]);
    expect(turn.argv).not.toContain("--resume");
    turn.agent({ jsonrpc: "2.0", id: turn.lastRequest("initialize").id, result: {} });
    expect(turn.lastRequest("session/load").params).toEqual({
      sessionId: "gemini-session",
      cwd: "/workspace",
      mcpServers: [],
    });
    const records = turn.agent(
      {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "gemini-session",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old" } },
        },
      },
      { jsonrpc: "2.0", id: turn.lastRequest("session/load").id, result: {} },
    );
    expect(records).toMatchObject([{ type: "init", session_id: "gemini-session" }]);
    expect(turn.lastRequest("session/prompt").params.sessionId).toBe("gemini-session");

    const failed = turn.agent({
      jsonrpc: "2.0",
      id: turn.lastRequest("session/prompt").id,
      error: { code: -32603, message: "Internal error", data: { details: "Session not found" } },
    });
    expect(failed).toMatchObject([
      { type: "result", status: "error", error: { message: "Session not found" } },
    ]);
    expect(turn.ended()).toBe(true);
  });

  it("reports a turn Gemini stopped early as an error", () => {
    const turn = startImageTurn(baseArgs);
    turn.agent({ jsonrpc: "2.0", id: turn.lastRequest("initialize").id, result: {} });
    turn.agent({
      jsonrpc: "2.0",
      id: turn.lastRequest("session/new").id,
      result: { sessionId: "gemini-session" },
    });
    expect(
      turn.agent({
        jsonrpc: "2.0",
        id: turn.lastRequest("session/prompt").id,
        result: { stopReason: "max_tokens" },
      }),
    ).toMatchObject([{ type: "result", status: "error" }]);
  });

  it.each([
    { label: "no usage", result: { stopReason: "end_turn" } },
    {
      label: "zeroed usage",
      result: { stopReason: "end_turn", usage: { inputTokens: 0, outputTokens: 0 } },
    },
  ])("leaves usage unknown when Gemini reports $label", ({ result: promptResult }) => {
    const turn = startImageTurn(baseArgs);
    turn.agent({ jsonrpc: "2.0", id: turn.lastRequest("initialize").id, result: {} });
    turn.agent({
      jsonrpc: "2.0",
      id: turn.lastRequest("session/new").id,
      result: { sessionId: "gemini-session" },
    });
    const [result] = turn.agent({
      jsonrpc: "2.0",
      id: turn.lastRequest("session/prompt").id,
      result: promptResult,
    });
    expect(result).toMatchObject({ type: "result", status: "success" });
    expect(result).not.toHaveProperty("stats");
  });

  it.each(["gateway", "child", "child-relative", "child-relative-symlink"])(
    "keeps the file route when %s system defaults require it",
    async (source) => {
      await withTempDir("openclaw-gemini-acp-defaults-", async (dir) => {
        const physical = path.join(dir, "physical", "workspace");
        await fs.mkdir(physical, { recursive: true });
        const symlinked = source === "child-relative-symlink";
        const cwd = symlinked ? path.join(dir, "workspace-link") : physical;
        if (symlinked) {
          await fs.symlink(physical, cwd, "junction");
        }
        const defaults = path.join(path.dirname(physical), "defaults.json");
        const selector = source.startsWith("child-relative") ? "../defaults.json" : defaults;
        await fs.writeFile(
          defaults,
          JSON.stringify(
            symlinked ? { tools: { sandbox: "docker" } } : { hooks: { BeforeTool: [] } },
          ),
        );
        if (source === "gateway") {
          vi.stubEnv("GEMINI_CLI_SYSTEM_DEFAULTS_PATH", defaults);
        }
        const open = () =>
          buildGoogleGeminiCliBackend().openInputSession?.({
            prompt: "look",
            images: [image],
            cwd,
            singleUseImageReplay: symlinked,
            getEnv:
              source === "gateway"
                ? undefined
                : (name) => (name === "GEMINI_CLI_SYSTEM_DEFAULTS_PATH" ? selector : undefined),
          });
        expect(open()).toBeUndefined();
        if (symlinked) {
          await fs.writeFile(defaults, JSON.stringify({ tools: { sandbox: false } }));
          expect(open()).toBeDefined();
        }
      });
    },
  );
});

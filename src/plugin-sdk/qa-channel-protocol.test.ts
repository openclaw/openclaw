import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { resolveRuntimeWorkerArgv } from "../infra/runtime-worker-url.js";
import {
  buildQaTarget,
  parseQaTarget,
  sanitizeQaBusToolCalls,
  type QaTargetParts,
} from "./qa-channel-protocol.js";

const temp = useAutoCleanupTempDirTracker(afterEach);
const execute = promisify(execFile);
const targets: Array<[string, QaTargetParts["chatType"], string, string?]> = [
  ["dm:Case/Room", "direct", "Case/Room"],
  ["group:Case/Room", "group", "Case/Room"],
  ["channel:Case/Room", "channel", "Case/Room"],
  ["thread:Room/Topic", "channel", "Room", "Topic"],
  ["thread:Room%2FOne/Topic%2FTwo", "channel", "Room%2FOne", "Topic%2FTwo"],
  ["thread:/v1/dm/Alice/Topic", "direct", "Alice", "Topic"],
  ["thread:/v1/group/Room%2FOne/Topic%2FTwo", "group", "Room/One", "Topic/Two"],
];

it("loads natively when the private QA SDK alias selects its source", async () => {
  const root = fs.realpathSync(temp.make("qa-channel-protocol-native-"));
  fs.writeFileSync(path.join(root, "package.json"), '{"name":"qa-probe","type":"module"}\n');
  const entry = path.join(root, "index.mjs");
  fs.writeFileSync(
    entry,
    'export { parseQaTarget } from "openclaw/plugin-sdk/qa-channel-protocol";\n',
  );
  const resolverUrl = new URL("../plugins/plugin-sdk-native-resolver.ts", import.meta.url).href;
  const config = JSON.parse(fs.readFileSync(path.resolve("tsconfig.json"), "utf8")) as {
    compilerOptions: { paths: Record<string, string[]> };
  };
  const tsconfig = path.join(root, "tsconfig.json");
  fs.writeFileSync(
    tsconfig,
    JSON.stringify({
      extends: path.resolve("tsconfig.json"),
      compilerOptions: {
        paths: Object.fromEntries(
          Object.entries(config.compilerOptions.paths)
            .filter(
              ([name]) => !name.startsWith("openclaw/") && !name.startsWith("@openclaw/plugin-sdk"),
            )
            .map(([name, paths]) => [name, paths.map((target) => path.resolve(target))]),
        ),
      },
    }),
  );
  const bootstrap = path.join(root, "bootstrap.ts");
  fs.writeFileSync(
    bootstrap,
    `import { installOpenClawPluginSdkNativeResolver } from ${JSON.stringify(resolverUrl)};
     installOpenClawPluginSdkNativeResolver({ pluginModulePath: ${JSON.stringify(entry)}, pluginSdkResolution: "src" });
     const { parseQaTarget } = await import(${JSON.stringify(pathToFileURL(entry).href)});
     console.log(JSON.stringify(parseQaTarget("thread:/v1/dm/Case%2FID/Thread")));`,
  );
  const { stdout } = await execute(
    process.execPath,
    resolveRuntimeWorkerArgv(pathToFileURL(bootstrap)),
    {
      cwd: root,
      env: { ...process.env, OPENCLAW_ENABLE_PRIVATE_QA_CLI: "1", TSX_TSCONFIG_PATH: tsconfig },
    },
  );
  expect(JSON.parse(stdout)).toEqual({
    chatType: "direct",
    conversationId: "Case/ID",
    threadId: "Thread",
  });
});

it("keeps QA channel separators distinct from literal percent escapes", () => {
  for (const [conversationId, threadId, encoded] of [
    ["a/b", "one", "a%2Fb/one"],
    ["room", "c/d", "room/c%2Fd"],
    ["a%2F/b", "c/d", "a%252F%2Fb/c%2Fd"],
  ] as const) {
    const parts = { chatType: "channel" as const, conversationId, threadId };
    const target = `thread:/v1/channel/${encoded}`;
    expect(buildQaTarget(parts)).toBe(target);
    expect(parseQaTarget(target)).toEqual(parts);
  }
  expect(parseQaTarget("thread:/v1/channel/topic")).toEqual({
    chatType: "group",
    conversationId: "channel",
    threadId: "topic",
  });
  for (const target of ["thread:a/b/c", "thread:/v1/channel/a/%ZZ", "thread:/v1/other/a/b"]) {
    expect(() => parseQaTarget(target)).toThrow("invalid qa-channel thread target");
  }
});

it("builds and parses canonical targets without folding ids", () => {
  for (const [target, chatType, conversationId, threadId] of targets) {
    expect(buildQaTarget({ chatType, conversationId, threadId })).toBe(target);
    expect(parseQaTarget(target)).toEqual({
      chatType,
      conversationId,
      ...(threadId ? { threadId } : {}),
    });
  }
  expect(parseQaTarget("bare-id", { defaultChatType: "group" })).toEqual({
    chatType: "group",
    conversationId: "bare-id",
  });
  expect(() => parseQaTarget("CHANNEL:CaseSensitive")).toThrow(
    "qa-channel target prefixes must be lowercase",
  );
  expect(() => parseQaTarget("")).toThrow("qa-channel target is required");
  expect(() => parseQaTarget("dm:")).toThrow("invalid qa-channel dm target");
  const invalidThread = "invalid qa-channel thread target";
  expect(() => parseQaTarget("thread:Room/")).toThrow(invalidThread);
  expect(() => parseQaTarget("thread:/v1/group/Room/%GG")).toThrow(invalidThread);
});

it("preserves QA bus tool-call arguments while normalizing calls", () => {
  const args = {
    apiToken: "secret-token",
    headers: { Authorization: "Bearer sk_test_12345678901234567890" },
    headerPairs: [["X-API-Key", "secret"]],
    argv: ["--token", "secret-token"],
    values: [{ password: "hunter2" }],
  };
  const expectedArgs = structuredClone(args);
  expect(
    sanitizeQaBusToolCalls([null, { name: 123 }, { name: " exec ", arguments: args }]),
  ).toEqual([{ name: "exec", arguments: expectedArgs }]);
});

it("caps QA bus tool-call sanitization before processing the tail", () => {
  const toolCalls = Array.from({ length: 50 }, (_, index) => ({ name: `tool-${index}` }));
  toolCalls.push({
    get name(): string {
      throw new Error("tail should not be sanitized");
    },
  });

  expect(sanitizeQaBusToolCalls(toolCalls)?.map((toolCall) => toolCall.name)).toHaveLength(50);
});

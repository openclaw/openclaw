import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, onTestFinished, vi } from "vitest";
import { createToolResultsFixture } from "../extensions/knowledge/test-api.js";
import {
  captureAgent,
  makeCall,
  user,
} from "../packages/agent-core/src/agent-loop.test-support.js";
import { createOpenClawReadTool } from "../src/agents/agent-tools.read.js";
import { MemoryScribeWork } from "../src/agents/knowledge-memory-scribe.js";
import { createReadTool, wrapReadSourceCapture } from "../src/agents/sessions/tools/read.js";
import { createPluginStateRuntimeStores } from "../src/plugin-state/plugin-state-store.js";

const register = createToolResultsFixture();
const progress = "knowledge_memory_import_progress";

async function openImport(name: "MEMORY.md" | "DREAMS.md", text: string) {
  const f = await register();
  const workspace = f.f.root;
  vi.stubEnv("OPENCLAW_STATE_DIR", f.f.stateDir);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const stores = createPluginStateRuntimeStores("knowledge", () => {});
  Object.assign(f.f.api.runtime.state, stores);
  const sources = [name === "DREAMS.md" ? "dreams" : "memory-md"] as const;
  const work = new MemoryScribeWork(sources);
  Object.assign(f.context, {
    workspaceDir: workspace,
    toolBindings: {
      knowledge_scribe: { kind: "memory", sources },
      knowledge_memory_import_progress: work.observe,
    },
  });
  await writeFile(path.join(workspace, name), text);
  const file = { path: name, sha256: createHash("sha256").update(text).digest("hex") };
  return { f, workspace, work, file, stores };
}

it("keeps a completion authored alongside the last page pending until a later response uses its receipt", async () => {
  const { f, workspace, work, file } = await openImport(
    "MEMORY.md",
    "Routine check.\nRoutine check finished.\n",
  );
  await f.tool(progress, { operation: "check" });
  const read = wrapReadSourceCapture(
    createOpenClawReadTool(createReadTool(workspace), { cwd: workspace }),
    workspace,
    (readPage) => work.observe({ completed: [], readPage }),
  );
  await read.execute("opening", { path: file.path, limit: 1 });
  const complete = {
    operation: "complete",
    file,
    result: { noDurableFacts: "Only routine checks." },
  };
  const tool = expectDefined(
    f.registeredTools().find((t) => t.name === progress),
    "Memory import tool",
  );
  const { agent, requests } = captureAgent([read, tool], { toolExecution: "sequential" }, [
    [
      { ...makeCall("read", "last-page"), arguments: { path: file.path, offset: 2 } },
      { ...makeCall(progress, "prewritten"), arguments: complete },
    ],
    [{ type: "text", text: "Done" }],
  ]);
  await agent.prompt(user());
  expect(await f.tool(progress, { operation: "check" })).toMatchObject({ completed: [] });
  const page = requests[1]?.find((m) => m.role === "toolResult" && m.toolCallId === "last-page");
  const text =
    page?.role === "toolResult" ? page.content.find((c) => c.type === "text")?.text : undefined;
  expect(text).toContain("Routine check finished.");
  const readReceipt = expectDefined(
    text?.match(/"readReceipt":"([^"]+)"/)?.[1],
    "EOF read receipt",
  );
  expect(await f.tool(progress, { ...complete, readReceipt: file.sha256 })).toMatchObject({
    completed: [],
  });
  expect(await f.tool(progress, { ...complete, readReceipt })).toMatchObject({
    completed: [file.path],
  });
});

it("skips an unchanged hash-only Dreaming diary checkpoint and reopens it when its contents change", async () => {
  const { f, workspace, file, stores } = await openImport(
    "DREAMS.md",
    "A previously imported diary entry.",
  );
  const key = JSON.stringify([f.f.manifest.vaultId, "main", "private", file.path]);
  await stores
    .openKeyedStoreV2<string>(
      { namespace: "memory-import-progress", retention: "retained" },
      { assertCurrent() {} },
    )
    .register(key, file.sha256);
  const check = () => f.tool(progress, { operation: "check" });
  expect(await check()).toMatchObject({ completed: [file.path] });
  await writeFile(path.join(workspace, file.path), "A second diary entry.");
  expect(await check()).toMatchObject({ completed: [] });
});

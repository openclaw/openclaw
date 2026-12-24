import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/io.js";
import {
  activateMcpLoopbackClientGrantCapture,
  MCP_WORKSPACE_BINDING_ARGUMENT,
  mintMcpLoopbackClientGrant,
  resolveMcpLoopbackClientGrant,
} from "./mcp-grant-store.js";
import * as mcp from "./mcp-http-request.test-support.js";
import { closeMcpLoopbackServer, ensureMcpLoopbackServer } from "./mcp-http.js";

const admissions: Array<ReturnType<typeof mcp.prepareAdmission>> = [];
const roots: string[] = [];

afterEach(async () => {
  await closeMcpLoopbackServer();
  admissions.splice(0).forEach((admission) => admission.close());
  clearRuntimeConfigSnapshot();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

it("routes interleaved real MCP writes to their admitted child workspaces", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-child-workspace-"));
  roots.push(root);
  const [parent, first, second] = ["parent", "first", "second"].map((name) =>
    path.join(root, name),
  );
  await Promise.all([parent!, first!, second!].map((directory) => fs.mkdir(directory)));
  const cfg = {
    agents: { defaults: { workspace: parent, skipBootstrap: true } },
    tools: { allow: ["write"], fs: { workspaceOnly: true } },
    plugins: { enabled: false },
  };
  setRuntimeConfigSnapshot(cfg);
  await ensureMcpLoopbackServer();
  const runtime = mcp.runtime();
  const admission = mcp.prepareAdmission("mcp-child-workspace", "mcp-child-workspace", { cfg });
  admissions.push(admission);
  const grant = mintMcpLoopbackClientGrant({
    context: {
      sessionKey: "agent:main:mcp-child-workspace",
      senderIsOwner: true,
      workspaceDir: parent,
      cwd: parent,
      toolsAllow: ["write"],
    },
    runtimeOwnerToken: runtime.ownerToken,
    admittedRunContext: await admission.admit("gateway", "gateway-mcp-child-workspace"),
    toolPolicyConfig: cfg,
  });
  const credentials = {
    token: grant.token,
    runtimeOwnerToken: runtime.ownerToken,
    captureKey: "child-capture",
  };
  const capture = activateMcpLoopbackClientGrantCapture(credentials);
  if (!capture) {
    throw new Error("Missing test capture");
  }
  let firstCurrent = true;
  const childA = capture.prepareWorkspaceBinding()({
    workspaceDir: first!,
    cwd: first!,
    isCurrent: () => firstCurrent,
  });
  const childB = capture.prepareWorkspaceBinding()({
    workspaceDir: second!,
    cwd: second!,
    isCurrent: () => true,
  });
  const parentGrant = resolveMcpLoopbackClientGrant(credentials)!;
  const firstGrant = parentGrant.resolveWorkspace(childA.binding)!;
  const write = (content: string, binding?: string) =>
    mcp.toolCall("write", {
      path: "result.txt",
      content,
      ...(binding ? { [MCP_WORKSPACE_BINDING_ARGUMENT]: binding } : {}),
    });
  for (const [content, binding] of [
    ["first", childA.binding],
    ["parent", undefined],
    ["second", childB.binding],
    ["first-again", childA.binding],
  ] as const) {
    expect(
      await mcp.json(await mcp.request(runtime, write(content, binding), credentials)),
    ).toMatchObject({ result: { isError: false } });
  }
  expect(
    await Promise.all(
      [parent!, first!, second!].map((directory) =>
        fs.readFile(path.join(directory, "result.txt"), "utf8"),
      ),
    ),
  ).toEqual(["parent", "first-again", "second"]);
  expect((await mcp.request(runtime, write("forged", "not-admitted"), credentials)).status).toBe(
    401,
  );
  expect(
    (
      await mcp.request(
        runtime,
        [write("mixed-parent"), write("mixed-child", childA.binding)],
        credentials,
      )
    ).status,
  ).toBe(401);
  firstCurrent = false;
  expect(firstGrant.isCurrent()).toBe(false);
  firstCurrent = true;
  expect((await mcp.request(runtime, write("revoked", childA.binding), credentials)).status).toBe(
    401,
  );
  expect(
    await mcp.json(await mcp.request(runtime, write("second-alive", childB.binding), credentials)),
  ).toMatchObject({ result: { isError: false } });
  expect(await fs.readFile(path.join(first!, "result.txt"), "utf8")).toBe("first-again");
  admission.close();
  expect((await mcp.request(runtime, write("closed", childB.binding), credentials)).status).toBe(
    401,
  );
});

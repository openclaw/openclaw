import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { ANTIGRAVITY_FULL_PROJECTS } from "../../infra/antigravity-full-layout.js";
import { createCoreCodingTools } from "../core-coding-tools.js";
import { withTempDir } from "../sandbox/fs-bridge.test-helpers.js";
import { getTextContent } from "../test-helpers/agent-tools-fs-helpers.js";
import { createAntigravityFullFileBridge } from "./antigravity-full-files.js";

it.skipIf(process.platform !== "linux")(
  "routes read, listing, edit and patch to the isolated file client",
  () =>
    withTempDir("openclaw-agy-full-files-", async (temp) => {
      const root = ANTIGRAVITY_FULL_PROJECTS + "/demo";
      const executable = path.join(temp, "fixture-client.cjs");
      const fixture = path.join(temp, "witness.txt");
      await fs.writeFile(fixture, "initial\n");
      await fs.writeFile(
        executable,
        [
          "#!" + process.execPath,
          'const fs = require("node:fs");',
          "const [mode, op, target] = process.argv.slice(2);",
          "const root = " + JSON.stringify(root) + ";",
          "const file = " + JSON.stringify(fixture) + ";",
          'const guard = file + ".active";',
          'fs.closeSync(fs.openSync(guard, "wx"));',
          'process.on("exit", () => fs.unlinkSync(guard));',
          "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);",
          'if (mode !== "--filesystem" || ![root, root + "/witness.txt"].includes(target)) process.exit(125);',
          'if (op === "stat") process.stdout.write(JSON.stringify(target === root ? ["directory", 0, 1] : ["file", fs.statSync(file).size, 1]));',
          'else if (op === "list") process.stdout.write(JSON.stringify([["witness.txt", "file"]]));',
          'else if (op === "read") process.stdout.write(fs.readFileSync(file));',
          'else if (op === "write") fs.writeFileSync(file, fs.readFileSync(0));',
          'else if (op !== "canonical-parent") process.exit(125);',
        ].join("\n"),
        { mode: 0o700 },
      );
      const runner = { executable, profile: "full" as const };
      const bridge = createAntigravityFullFileBridge(runner, root, () => {});
      await expect(
        Promise.all([bridge.stat({ filePath: "witness.txt" }), bridge.stat({ filePath: "." })]),
      ).resolves.toMatchObject([{ type: "file" }, { type: "directory" }]);
      const tools = createCoreCodingTools({
        codingRoot: root,
        containmentRoot: root,
        includeBaseCodingTools: true,
        shellTools: "full",
        readOnly: false,
        workspaceOnly: false,
        applyPatchEnabled: true,
        applyPatchWorkspaceOnly: true,
        execDefaults: { isolatedLocalRunner: runner },
        processDefaults: {},
        isolatedFileWorkspace: { root, bridge },
      });
      const run = (name: string, args: Record<string, unknown>) => {
        const tool = tools.find((candidate) => candidate.name === name);
        if (!tool) {
          throw new Error("Missing " + name);
        }
        return tool.execute(name, args);
      };
      expect(getTextContent(await run("ls", { path: "." }))).toContain("witness.txt");
      expect(getTextContent(await run("read", { path: "/projects/demo/witness.txt" }))).toContain(
        "initial",
      );
      await run("edit", {
        path: "witness.txt",
        edits: [{ oldText: "initial", newText: "edited" }],
      });
      await run("apply_patch", {
        input:
          "*** Begin Patch\n*** Update File: witness.txt\n@@\n-edited\n+patched\n*** End Patch",
      });
      expect(await fs.readFile(fixture, "utf8")).toBe("patched\n");
      await expect(
        run("apply_patch", {
          input:
            "*** Begin Patch\n*** Add File: /projects/other/refused.txt\n+not allowed\n*** End Patch",
        }),
      ).rejects.toThrow("Path escapes sandbox root");
      await expect(run("read", { path: fixture })).rejects.toThrow(
        "outside the Antigravity Full projects export",
      );
    }),
);

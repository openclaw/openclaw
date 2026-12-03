import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { ANTIGRAVITY_FULL_PROJECTS } from "../../infra/antigravity-full-layout.js";
import { createCoreCodingTools } from "../core-coding-tools.js";
import { withTempDir } from "../sandbox/fs-bridge.test-helpers.js";
import { getTextContent } from "../test-helpers/agent-tools-fs-helpers.js";
import { createAntigravityIsolatedFileBridge } from "./antigravity-isolated-files.js";

it.skipIf(process.platform !== "linux").each(["full", "guarded"] as const)(
  "routes %s file reads and edits to the isolated client without host I/O",
  (profile) =>
    withTempDir("openclaw-agy-isolated-files-", async (temp) => {
      const full = profile === "full";
      const root = full ? ANTIGRAVITY_FULL_PROJECTS + "/demo" : path.join(temp, "workspace");
      if (!full) {
        await fs.mkdir(root);
      }
      const executable = path.join(temp, "fixture-client.cjs");
      const fixture = path.join(temp, "witness.txt");
      await fs.writeFile(fixture, "initial\n");
      await fs.writeFile(
        executable,
        [
          "#!" + process.execPath,
          'const fs = require("node:fs");',
          "const [mode, ...args] = process.argv.slice(2);",
          "const root = " + JSON.stringify(root) + ";",
          "const full = " + JSON.stringify(full) + ";",
          'if (full ? mode !== "--filesystem" : !["--workspace-files", "--workspace-read-only"].includes(mode) || args.shift() !== root) process.exit(125);',
          "const [op, target] = args;",
          "const file = " + JSON.stringify(fixture) + ";",
          'const guard = file + ".active";',
          'fs.closeSync(fs.openSync(guard, "wx"));',
          'process.on("exit", () => fs.unlinkSync(guard));',
          "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);",
          'if (![root, root + "/witness.txt"].includes(target)) process.exit(125);',
          'if (op === "stat") process.stdout.write(JSON.stringify(target === root ? ["directory", 0, 1] : ["file", fs.statSync(file).size, 1]));',
          'else if (op === "list") process.stdout.write(JSON.stringify([["witness.txt", "file"]]));',
          'else if (op === "read") process.stdout.write(fs.readFileSync(file));',
          'else if (op === "write") fs.writeFileSync(file, fs.readFileSync(0));',
          'else if (op !== "canonical-parent") process.exit(125);',
        ].join("\n"),
        { mode: 0o700 },
      );
      const runner = { executable, profile };
      const bridge = createAntigravityIsolatedFileBridge(runner, root, () => {});
      await expect(
        Promise.all([bridge.stat({ filePath: "witness.txt" }), bridge.stat({ filePath: "." })]),
      ).resolves.toMatchObject([{ type: "file" }, { type: "directory" }]);
      const tools = createCoreCodingTools({
        codingRoot: root,
        containmentRoot: root,
        includeBaseCodingTools: true,
        shellTools: "full",
        readOnly: false,
        workspaceOnly: !full,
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
      expect(
        getTextContent(
          await run("read", { path: full ? "/projects/demo/witness.txt" : "witness.txt" }),
        ),
      ).toContain("initial");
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
      ).rejects.toThrow(
        full ? "Path escapes sandbox root" : "outside the Antigravity session workspace",
      );
      await expect(run("read", { path: fixture })).rejects.toThrow(
        full
          ? "outside the Antigravity Full projects export"
          : "outside the Antigravity session workspace",
      );
      if (!full) {
        const readonly = createAntigravityIsolatedFileBridge(
          runner,
          root,
          () => {},
          undefined,
          true,
        );
        await expect(readonly.readFile({ filePath: "witness.txt" })).resolves.toEqual(
          Buffer.from("patched\n"),
        );
        await expect(readonly.writeFile({ filePath: "witness.txt", data: "bad" })).rejects.toThrow(
          "read only",
        );
        await expect(fs.readFile(path.join(root, "witness.txt"))).rejects.toMatchObject({
          code: "ENOENT",
        });
        expect(await fs.readFile(fixture, "utf8")).toBe("patched\n");
      }
    }),
);

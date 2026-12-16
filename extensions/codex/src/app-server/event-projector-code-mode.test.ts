import { describe, expect, it, vi } from "vitest";
import {
  isCodeModeViewImageInspectionExec,
  readCodeModeNativeCall,
} from "./event-projector-code-mode.js";

vi.mock("node:vm", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:vm")>();
  return {
    ...actual,
    compileFunction() {
      throw new EvalError("Host string compilation is disabled");
    },
  };
});

describe("Code Mode native call syntax", () => {
  it("projects literal commands without host string compilation", () => {
    expect(
      readCodeModeNativeCall(
        'const args = {cmd: "printf hello", workdir: "/workspace"}; text(await tools.exec_command(args));',
      ),
    ).toEqual({ name: "bash", arguments: { command: "printf hello", cwd: "/workspace" } });
    const input = "*** Begin Patch\n*** Delete File: fixture.txt\n*** End Patch";
    expect(
      readCodeModeNativeCall(`text(await tools.apply_patch(${JSON.stringify(input)}));`),
    ).toEqual({
      name: "apply_patch",
      arguments: { input },
    });
  });

  it.each(["await", "yield", "eval", "arguments"])(
    "rejects the invalid strict-mode binding %s",
    (binding) => {
      expect(
        readCodeModeNativeCall(
          `const ${binding} = {cmd: "printf hello"}; text(await tools.exec_command(${binding}));`,
        ),
      ).toBeUndefined();
    },
  );

  it.each([
    'const r = await tools.openclaw_direct__view_image({ path: "/workspace/crop.png" });',
    'await tools.openclaw_direct.view_image({ path: "/workspace/crop.png" });',
    'await tools.openclaw__view_image({ path: "/workspace/crop.png" });',
    'await tools.openclaw.view_image({ path: "/workspace/crop.png" });',
    'await tools.view_image({ path: "/workspace/crop.png" });',
    'await tools["openclaw_direct__view_image"]({ path: "/workspace/crop.png" });',
    'await tools.exec_command({ cmd: "python3 crop.py" }); await tools.openclaw_direct__view_image({ path: "crop.png" });',
    'const meta = { tools: "crop.png" }; await tools.openclaw_direct__view_image({ path: meta.tools });',
  ])("identifies view_image-only Code Mode exec snippet: %s", (source) => {
    expect(isCodeModeViewImageInspectionExec(source)).toBe(true);
  });

  it.each([
    'await tools.openclaw_direct__browser({ action: "screenshot" });',
    'await tools.openclaw_direct__view_image({ path: "a.png" }); await tools.openclaw_direct__browser({ action: "screenshot" });',
    'await tools.openclaw_direct__view_image({ path: "a.png" }); await tools.image_generate({ prompt: "diagram" });',
    'await tools.openclaw_direct__view_image({ path: "a.png" }); await tools.computer({ action: "screenshot" });',
    'await tools.openclaw_direct__view_image({ path: "a.png" }); await tools.custom_plugin.render({});',
    '// tools.openclaw_direct__view_image\nawait tools.computer({ action: "screenshot" });',
    'const label = "openclaw_direct__view_image"; text(label);',
    'const { openclaw_direct__browser: run } = tools; await tools.openclaw_direct__view_image({ path: "a.png" }); await run({});',
    'const fn = tools.openclaw_direct__browser; await tools.openclaw_direct__view_image({ path: "a.png" }); await fn({});',
    'await tools[toolName]({ path: "a.png" });',
    "not valid javascript {{{",
  ])("does not classify non-view_image or mixed Code Mode exec snippet: %s", (source) => {
    expect(isCodeModeViewImageInspectionExec(source)).toBe(false);
  });
});

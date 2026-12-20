import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveGatewayScopedTools } from "./tool-resolution.js";

export function registerGatewayToolFinalEffectTests() {
  describe("Gateway-built tool final effects", () => {
    const tempDirs = useAutoCleanupTempDirTracker(afterEach);
    afterEach(() => {
      clearRuntimeConfigSnapshot();
      vi.unstubAllEnvs();
    });

    it("reads workspace media through Gateway-built tools but denies an outside default-root image", async () => {
      const stateDir = tempDirs.make("openclaw-gateway-effects-");
      const workspaceDir = path.join(stateDir, "task");
      await fs.mkdir(workspaceDir);
      vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
      vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(stateDir, "openclaw.json"));
      const cfg: OpenClawConfig = {
        agents: { defaults: { model: "openai/gpt-5.5" } },
        tools: { allow: ["view_image"], fs: { workspaceOnly: true } },
      };
      setRuntimeConfigSnapshot(cfg);
      const image = (
        await resolveGatewayScopedTools({
          cfg,
          sessionKey: "agent:main:effects",
          senderIsOwner: true,
          workspaceDir,
          agentDir: path.join(stateDir, "agent"),
          modelHasVision: true,
          surface: "loopback",
        })
      ).tools.find((tool) => tool.name === "view_image");
      assert(image);
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/BsAAAAASUVORK5CYII=",
        "base64",
      );
      const inside = path.join(workspaceDir, "inside.png");
      const outside = path.join(stateDir, "canvas", "outside.png");
      await fs.mkdir(path.dirname(outside));
      await Promise.all([inside, outside].map((file) => fs.writeFile(file, png)));
      const result = await image.execute("inside", { path: inside });
      expect(result.content).toContainEqual(
        expect.objectContaining({
          type: "image",
          mimeType: "image/png",
          data: png.toString("base64"),
        }),
      );
      await expect(image.execute("outside", { path: outside })).rejects.toThrow(
        /not under an allowed directory/i,
      );
    });
  });
}

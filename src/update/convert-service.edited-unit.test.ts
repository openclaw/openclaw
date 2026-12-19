import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { native } from "../daemon/service-definition-backup.mocks.test-support.js";
import { fixture } from "../daemon/service-definition-backup.test-support.js";
import * as service from "../daemon/service.js";
import { createMockGatewayService } from "../daemon/service.test-helpers.js";
import { readSystemdDefinitionMutationCapability } from "../daemon/systemd-definition-mutation.js";
import { stageSystemdService } from "../daemon/systemd-install.js";
import { buildSystemdUnit } from "../daemon/systemd-unit.js";
import { stageReleaseService } from "./convert-service.js";

it.skipIf(!process.geteuid)(
  "skips the refresh and leaves a foreign-owned systemd definition unchanged",
  async () => {
    const f = await fixture("linux");
    const runningRoot = path.join(f.env.HOME!, "lib/node_modules/openclaw");
    const entry = path.join(runningRoot, "dist/index.js");
    await fs.mkdir(path.dirname(entry), { recursive: true });
    await fs.writeFile(entry, "");
    await fs.writeFile(
      path.join(runningRoot, "package.json"),
      JSON.stringify({ name: "openclaw", version: "2026.12.12" }),
    );
    f.command.programArguments = ["/usr/bin/node", entry, "gateway"];
    const original = buildSystemdUnit(f.command);
    await fs.writeFile(f.sourcePath, original);
    vi.spyOn(process, "geteuid").mockReturnValue(process.geteuid!() + 1);
    vi.spyOn(service, "resolveGatewayService").mockReturnValue(
      createMockGatewayService({
        readCommand: native.command,
        readDefinitionMutationCapability: ({ env }) =>
          readSystemdDefinitionMutationCapability(env ?? f.env),
        stage: async (args) => {
          await stageSystemdService(args);
        },
      }),
    );
    const warn = vi.fn();
    const launcher = path.join(f.env.OPENCLAW_STATE_DIR!, "git-install/openclaw-launcher.mjs");
    await stageReleaseService({ runningRoot, launcher, env: f.env, warn });
    expect(await fs.readFile(f.sourcePath, "utf8")).toBe(original);
    expect(warn).toHaveBeenCalledWith(
      "Sealed service definition left unchanged; it starts the new release.",
    );
  },
);

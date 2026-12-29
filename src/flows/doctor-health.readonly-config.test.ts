import "./doctor-health.test-support.js";
import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { stripAnsi } from "../../packages/terminal-core/src/ansi.js";
import { readWorkspaceStateSnapshot } from "../agents/workspace-state-store.js";
import * as configFlow from "../commands/doctor-config-flow.js";
import { setDoctorStdinTty } from "../commands/doctor.e2e-harness.test-helpers.js";
import { loadGatewayStartupConfigSnapshot } from "../gateway/server-startup-config-helpers.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  runInitialConfigWriteHealth,
  runWriteConfigHealth,
} from "./doctor-health-contribution-runners.config.js";
import { useDoctorHealthFixture } from "./doctor-health.fixture.test-support.js";
import { runDoctorHealthFlow } from "./doctor-health.js";

const { createDoctorRuntime, mocks, withDoctorState } =
  await import("./doctor-health.test-support.js");
const { note } = await import("@clack/prompts");

const actualConfigFlow = await vi.importActual<typeof configFlow>(
  "../commands/doctor-config-flow.js",
);

useDoctorHealthFixture();

it.each([
  { mode: "local", enabled: false, noteCount: 1 },
  { mode: "local", enabled: true, noteCount: 0 },
  { mode: "local", enabled: undefined, noteCount: 0 },
  { mode: "remote", enabled: false, noteCount: 0 },
] as const)(
  "reports scheduler config in read-only diagnosis ($mode, cron.enabled=$enabled)",
  async ({ mode, enabled, noteCount }) => {
    const wasTty = process.stdin.isTTY;
    setDoctorStdinTty(true);
    try {
      await withDoctorState(async (state) => {
        await state.writeConfig({
          gateway: { mode },
          ...(enabled === undefined ? {} : { cron: { enabled } }),
        });
        const runtime = createDoctorRuntime();
        vi.mocked(note).mockClear();
        mocks.confirm.mockResolvedValueOnce(false);
        mocks.lint.mockResolvedValueOnce(1);

        await runDoctorHealthFlow(runtime, {});

        expect(mocks.confirm).toHaveBeenCalledWith(
          expect.objectContaining({
            message: expect.stringContaining("Pause the managed Gateway"),
          }),
        );
        expect(runtime.log).toHaveBeenCalledWith(
          "Doctor repairs skipped. Continuing read-only diagnosis.",
        );
        expect(mocks.lint).toHaveBeenCalledOnce();
        expect(mocks.runContributions).not.toHaveBeenCalled();
        expect(runtime.exit).toHaveBeenCalledWith(1);
        const schedulerNotes = vi
          .mocked(note)
          .mock.calls.filter(([, title]) => stripAnsi(title ?? "") === "Automation scheduler");
        expect(schedulerNotes).toHaveLength(noteCount);
        if (noteCount > 0) {
          expect(schedulerNotes[0]?.[0]).toContain("cron.enabled: false");
        }
      });
    } finally {
      setDoctorStdinTty(wasTty);
    }
  },
);

it.each([false, true])(
  "repairs state while leaving config edits external (invalid=%s)",
  async (invalid) => {
    await withOpenClawTestState(
      {
        scenario: "minimal",
        env: { OPENCLAW_CONFIG_READONLY: "1", OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" },
      },
      async (state) => {
        mocks.emulateNativeInstall = false;
        fs.writeFileSync(state.path("package.json"), '{"name":"openclaw"}');
        mocks.packageRoot.mockReturnValue(state.root);
        await state.writeConfig({
          agents: { ownership: "explicit", entries: { main: { workspace: state.workspaceDir } } },
          gateway: { mode: "local", auth: { mode: "none" } },
          plugins: { enabled: false },
          tools: { exec: { safeBins: ["synthetic-filter"] } },
          ...(invalid ? { session: { maintenance: { rotateBytes: 1000000 } } } : {}),
        });
        const original = fs.readFileSync(state.configPath);
        fs.chmodSync(state.configPath, 0o444);
        fs.mkdirSync(state.workspaceDir, { recursive: true });
        fs.writeFileSync(
          path.join(state.workspaceDir, "openclaw-workspace-state.json"),
          JSON.stringify({ version: 1, setupCompletedAt: "2026-07-15T00:00:00.000Z" }),
        );
        const configSpy = vi
          .spyOn(configFlow, "loadAndMaybeMigrateDoctorConfig")
          .mockImplementation(actualConfigFlow.loadAndMaybeMigrateDoctorConfig);
        mocks.runContributions.mockImplementation(async (ctx) => {
          await runInitialConfigWriteHealth(ctx);
          await runWriteConfigHealth(ctx);
        });
        const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
        try {
          await runDoctorHealthFlow(runtime, { repair: true, nonInteractive: true });
          expect(fs.readFileSync(state.configPath)).toEqual(original);
          expect(fs.existsSync(`${state.configPath}.bak`)).toBe(false);
          expect(runtime.log.mock.calls.flat().join("\n")).toMatch(
            /"synthetic-filter": \{\s*"maxPositional": 0\s*\}/u,
          );
          expect(
            (await readWorkspaceStateSnapshot(state.workspaceDir)).setup.setupCompletedAt,
          ).toBe("2026-07-15T00:00:00.000Z");
          if (invalid) {
            expect(runtime.exit).toHaveBeenCalledWith(1);
            expect(runtime.log.mock.calls.flat().join("\n")).toContain('"rotateBytes": null');
          } else {
            expect(runtime.exit).not.toHaveBeenCalledWith(1);
          }
          const startup = loadGatewayStartupConfigSnapshot({
            minimalTestGateway: false,
            ambientEnvTriggers: "suppress",
            log: { info: vi.fn(), warn: vi.fn() },
          });
          if (invalid) {
            await expect(startup).rejects.toThrow(/read-only config|Invalid config/);
          } else {
            await expect(startup).resolves.toMatchObject({ snapshot: { valid: true } });
          }
        } finally {
          configSpy.mockRestore();
          fs.chmodSync(state.configPath, 0o600);
        }
      },
    );
  },
);

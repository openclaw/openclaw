import { afterEach, expect, it } from "vitest";
import { readConfigFileSnapshot } from "../config/io.js";
import { writeOpenClawConfig } from "../config/test-helpers.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import { withEnvAsync } from "../test-utils/env.js";
import {
  commitAutomaticHeartbeatRepair,
  prepareAutomaticHeartbeatRepair,
} from "./doctor-automatic-heartbeat-repair.js";
import { withDoctorConfigMaintenance } from "./doctor-config-flow.test-support.js";
import { withDoctorConfigPreflightHome } from "./doctor-config-preflight.test-support.js";

afterEach(() => closeOpenClawStateDatabaseForTest());

it.each([false, true])(
  "reports the Automations move only when heartbeat settings convert (heartbeat: %s)",
  (heartbeat) =>
    withDoctorConfigPreflightHome((home) =>
      withEnvAsync(
        {
          OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
          OPENCLAW_UPDATE_IN_PROGRESS: "1",
          OPENCLAW_UPDATE_PARENT_SUPPORTS_DOCTOR_CONFIG_WRITE: "1",
        },
        async () => {
          await writeOpenClawConfig(home, {
            agents: {
              ownership: "explicit",
              entries: { main: {} },
              ...(heartbeat
                ? { defaults: { heartbeat: { every: "30m", target: "none", prompt: "Check in." } } }
                : {}),
            },
            gateway: { mode: "local", controlUi: { experimental: { claws: true } } },
            plugins: { enabled: false },
          });
          const admission = await prepareAutomaticHeartbeatRepair({ nonInteractive: true });
          expect(admission).toBeDefined();
          const changes = await withDoctorConfigMaintenance(async () =>
            commitAutomaticHeartbeatRepair(admission!, await readConfigFileSnapshot()),
          );
          expect(changes).toContain(
            "Moved gateway.controlUi.experimental.claws to gateway.controlUi.experimental.templates.",
          );
          expect(changes.some((change) => change.includes("Automations"))).toBe(heartbeat);
          const saved = await readConfigFileSnapshot();
          expect(saved.sourceConfig.gateway?.controlUi?.experimental).toEqual({ templates: true });
          expect(saved.sourceConfig.agents?.defaults?.heartbeat).toBeUndefined();
        },
      ),
    ),
);

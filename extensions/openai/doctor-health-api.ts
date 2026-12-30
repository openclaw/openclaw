import type { HealthCheck } from "openclaw/plugin-sdk/health";
import { OPENAI_DAYBREAK_MODEL_IDS } from "./model-route-contract.js";

function isDeprecatedDaybreakRef(value: string): boolean {
  const ref = value.trim().split("@")[0];
  const modelId = ref?.startsWith("openai/") ? ref.slice("openai/".length) : ref;
  return OPENAI_DAYBREAK_MODEL_IDS.some((id) => id === modelId);
}

export const daybreakAliasHealthCheck: HealthCheck = {
  id: "openai/daybreak-alias-retirement",
  kind: "plugin",
  source: "openai",
  description: "Find deprecated Daybreak aliases without choosing replacement models.",
  async detect({ cfg, env }) {
    const { inspectDoctorModelReferences } =
      await import("openclaw/plugin-sdk/doctor-repair-runtime");
    const inventory = await inspectDoctorModelReferences({
      cfg,
      env,
      matches: isDeprecatedDaybreakRef,
    });
    const paths = inventory.references.map((reference) => reference.path);

    return [
      ...inventory.warnings.map((message) => ({
        checkId: "openai/daybreak-alias-retirement",
        severity: "warning" as const,
        source: "openai",
        message,
      })),
      ...(paths.length
        ? [
            {
              checkId: "openai/daybreak-alias-retirement",
              severity: "warning" as const,
              source: "openai",
              message: `Daybreak Blue/Red aliases are deprecated (${paths.join(", ")}). No automatic replacement was made. Check which specific model ID and Access program your account supports. Run openclaw doctor --fix --replace-model with a JSON mapping containing from, to and accessProgram. See https://docs.openclaw.ai/cli/doctor/running#daybreak-alias-migration for an example.`,
            },
          ]
        : []),
    ];
  },
};

export const speechMigrationCheck: HealthCheck = {
  id: "openai/speech-model-migration",
  kind: "plugin",
  source: "openai",
  description: "Migrate hosted OpenAI Speech API models to Realtime Mini.",
  async detect({ cfg }) {
    const { migrateOpenAISpeech } = await import("./doctor-speech.js");
    const plan = migrateOpenAISpeech(cfg);
    return plan.changes.map((message) => ({
      checkId: "openai/speech-model-migration",
      severity: "warning" as const,
      source: "openai",
      message,
      fixHint: "Review the voice and billing, then run openclaw doctor --fix.",
    }));
  },
  async repair({ cfg, env, dryRun }) {
    if ((env ?? process.env).OPENCLAW_UPDATE_IN_PROGRESS === "1") {
      return {
        status: "skipped",
        changes: [],
        reason: "Run openclaw doctor --fix separately after updating.",
      };
    }
    const { migrateOpenAISpeech } = await import("./doctor-speech.js");
    const plan = migrateOpenAISpeech(cfg);
    return { changes: plan.changes, ...(!dryRun && { config: plan.config }) };
  },
};

export const speechEncoderCheck: HealthCheck = {
  id: "openai/realtime-speech-encoders",
  kind: "plugin",
  source: "openai",
  description: "Check local audio encoders for OpenAI Realtime speech.",
  async detect({ cfg, mode }) {
    if (mode === "lint") {
      return [];
    }
    const { usesHostedRealtimeSpeech } = await import("./doctor-speech.js");
    if (!usesHostedRealtimeSpeech(cfg)) {
      return [];
    }
    const { resolveFfmpegBin } = await import("openclaw/plugin-sdk/media-ffmpeg");
    const { runCommandBuffered } = await import("openclaw/plugin-sdk/process-runtime");
    let encoders = "";
    try {
      const result = await runCommandBuffered([resolveFfmpegBin(), "-hide_banner", "-encoders"], {
        timeoutMs: cfg.tts?.timeoutMs ?? 10000,
        maxOutputBytes: { stdout: 256 * 1024, stderr: 4096 },
      });
      if (result.code === 0) {
        encoders = result.stdout.toString("utf8");
      }
    } catch {
      encoders = "";
    }
    const available = new Set(encoders.split(/\s+/u));
    const missing = ["libopus", "libmp3lame"].filter((name) => !available.has(name));
    return missing.length
      ? [
          {
            checkId: "openai/realtime-speech-encoders",
            severity: "warning",
            source: "openai",
            message: `Could not verify FFmpeg encoders for OpenAI Realtime speech: ${missing.join(", ")}. Install FFmpeg with libopus for voice notes and libmp3lame for MP3 files in the Gateway environment. For Docker, check inside the container.`,
          },
        ]
      : [];
  },
};

export function registerOpenAIDoctorChecks(host: {
  getHealthCheck: (id: string) => HealthCheck | undefined;
  registerHealthCheck: (check: HealthCheck) => void;
}): void {
  for (const check of [daybreakAliasHealthCheck, speechMigrationCheck, speechEncoderCheck]) {
    if (host.getHealthCheck(check.id) !== check) {
      host.registerHealthCheck(check);
    }
  }
}

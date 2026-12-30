import type { HealthCheck, HealthCheckContext } from "openclaw/plugin-sdk/health";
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

async function encoderWarning({ cfg, env }: HealthCheckContext) {
  const { requiredSpeechEncoders } = await import("./doctor-speech.js");
  const required = requiredSpeechEncoders(cfg, env);
  if (!required.length) {
    return;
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
  const missing = required.filter((name) => !available.has(name));
  if (missing.length) {
    return `Could not verify FFmpeg encoders for OpenAI Realtime speech: ${missing.join(", ")}. Install FFmpeg with these encoders in the Gateway environment, then run openclaw doctor --fix. For Docker, check inside the container.`;
  }
  return undefined;
}

export const speechMigrationCheck: HealthCheck = {
  id: "openai/speech-model-migration",
  kind: "plugin",
  source: "openai",
  description: "Migrate hosted OpenAI Speech API models to Realtime Mini.",
  async detect({ cfg, env }) {
    const { migrateOpenAISpeech } = await import("./doctor-speech.js");
    const plan = migrateOpenAISpeech(cfg, env);
    return (plan.warnings ?? plan.changes).map((message) => ({
      checkId: "openai/speech-model-migration",
      severity: "warning" as const,
      source: "openai",
      message,
      fixHint: plan.warnings
        ? undefined
        : "Update OpenClaw or run openclaw doctor --fix to migrate.",
    }));
  },
  async repair(ctx) {
    const { migrateOpenAISpeech } = await import("./doctor-speech.js");
    const plan = migrateOpenAISpeech(ctx.cfg, ctx.env);
    if (!plan.changes.length) {
      return { status: "skipped", changes: [], reason: plan.warnings?.join(" ") };
    }
    const warning = await encoderWarning({ ...ctx, cfg: plan.config });
    if (warning) {
      return { status: "skipped", changes: [], reason: `Speech settings unchanged. ${warning}` };
    }
    return { changes: plan.changes, ...(!ctx.dryRun && { config: plan.config }) };
  },
};

export const speechEncoderCheck: HealthCheck = {
  id: "openai/realtime-speech-encoders",
  kind: "plugin",
  source: "openai",
  description: "Check local audio encoders for OpenAI Realtime speech.",
  async detect(ctx) {
    if (ctx.mode === "lint") {
      return [];
    }
    const message = await encoderWarning(ctx);
    return message
      ? [
          {
            checkId: "openai/realtime-speech-encoders",
            severity: "warning",
            source: "openai",
            message,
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

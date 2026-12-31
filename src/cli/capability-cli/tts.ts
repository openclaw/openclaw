import { Option, type Command } from "commander";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { normalizeSpeechProviderId } from "../../tts/provider-registry-core.js";
import { throwExpectedCliError } from "../expected-cli-error.js";
import { applyParentDefaultHelpAction } from "../program/parent-default-help.js";
import { formatEnvelopeForText, providerSummaryText } from "./output.js";
import { runCapabilityCommand } from "./providers-command.js";

function registerTransportTtsCommand<T>(
  command: Command,
  defaultTransport: "local" | "gateway",
  run: (opts: Record<string, unknown>, transport: "local" | "gateway") => Promise<T>,
  formatText?: (value: T) => string,
): void {
  command
    .option("--local", "Force local execution", false)
    .option("--gateway", "Force gateway execution", false)
    .option("--json", "Output JSON", false)
    .action((opts) =>
      runCapabilityCommand(opts.json, formatText, async () => {
        const { resolveTransport } = await import("./shared.js");
        const transport = resolveTransport({
          local: Boolean(opts.local),
          gateway: Boolean(opts.gateway),
          defaultTransport,
        });
        return run(opts, transport);
      }),
    );
}

export function registerTtsCapabilityCommands(capability: Command): void {
  const tts = capability.command("tts").description("Text to speech");
  applyParentDefaultHelpAction(tts.helpCommand(true));

  registerTransportTtsCommand(
    tts
      .command("convert")
      .description("Convert text to speech")
      .requiredOption("--text <text>", "Input text")
      .option("--channel <id>", "Channel hint")
      .option("--voice <id>", "Voice hint")
      .option("--provider <id>", "Speech provider id")
      .option("--model <provider/model>", "Model override")
      .option("--output <path>", "Output path"),
    "local",
    async (opts, transport) => {
      const { resolveModelRefOverride } = await import("../../shared/model-ref-override.js");
      const { runTtsConvert } = await import("./tts-runtime.js");
      const modelRef = resolveModelRefOverride(opts.model as string | undefined);
      if (opts.model && !modelRef.provider) {
        throwExpectedCliError("TTS model overrides must use the form <provider/model>.");
      }
      const providerInput = typeof opts.provider === "string" ? opts.provider.trim() : "";
      const modelProvider = normalizeSpeechProviderId(modelRef.provider);
      const provider = providerInput ? normalizeSpeechProviderId(providerInput) : modelProvider;
      if (provider && modelProvider && provider !== modelProvider) {
        throwExpectedCliError("TTS --provider must match the provider in --model.");
      }
      return await runTtsConvert({
        text: String(opts.text),
        channel: opts.channel as string | undefined,
        provider,
        modelId: modelProvider ? modelRef.model : undefined,
        voiceId: opts.voice as string | undefined,
        output: opts.output as string | undefined,
        transport,
      });
    },
    formatEnvelopeForText,
  );

  tts
    .command("voices")
    .description("List voices for a TTS provider")
    .option("--provider <id>", "Speech provider id")
    .option("--json", "Output JSON", false)
    .action((opts) =>
      runCapabilityCommand(opts.json, providerSummaryText, async () => {
        const { runTtsVoices } = await import("./tts-runtime.js");
        return runTtsVoices(opts.provider as string | undefined);
      }),
    );

  registerTransportTtsCommand(
    tts
      .command("providers")
      .description("List speech providers")
      .option("--agent <id>", "Agent whose provider state should be inspected"),
    "local",
    async (opts, transport) => {
      const { runTtsProviders } = await import("./tts-runtime.js");
      return runTtsProviders(transport, opts.agent as string | undefined);
    },
  );

  registerTransportTtsCommand(
    tts.command("personas").description("List TTS personas"),
    "local",
    async (_, transport) => {
      const { runTtsPersonas } = await import("./tts-runtime.js");
      return runTtsPersonas(transport);
    },
  );

  tts
    .command("status")
    .description("Show TTS status")
    .option("--gateway", "Force gateway execution", false)
    .option("--json", "Output JSON", false)
    .action((opts) =>
      runCapabilityCommand(opts.json, undefined, async () => {
        const { callGateway } = await import("../../gateway/call.js");
        const result = await callGateway({
          method: "tts.status",
          timeoutMs: 30_000,
          signal: getAsyncWorkSignal(),
        });
        if (typeof result?.enabled !== "boolean") {
          throwExpectedCliError(
            "Gateway tts.status reply did not include a boolean enabled field. Try again, or contact the Gateway admin if the problem persists.",
          );
        }
        return { transport: "gateway", ...result };
      }),
    );

  for (const [commandName, capabilityId] of [
    ["enable", "tts.enable"],
    ["disable", "tts.disable"],
  ] as const) {
    registerTransportTtsCommand(
      tts
        .command(commandName)
        .description(`${commandName === "enable" ? "Enable" : "Disable"} TTS`),
      "gateway",
      async (_, transport) => {
        const { runTtsStateMutation } = await import("./tts-runtime.js");
        return runTtsStateMutation({ capability: capabilityId, transport });
      },
    );
  }

  registerTransportTtsCommand(
    tts
      .command("set-provider")
      .description("Set the active TTS provider")
      .requiredOption("--provider <id>", "Speech provider id"),
    "gateway",
    async (opts, transport) => {
      const { runTtsStateMutation } = await import("./tts-runtime.js");
      return runTtsStateMutation({
        capability: "tts.set-provider",
        provider: String(opts.provider),
        transport,
      });
    },
  );

  registerTransportTtsCommand(
    tts
      .command("set-persona")
      .description("Set the active TTS persona")
      .addOption(new Option("--persona <id>", "TTS persona id").conflicts("off"))
      .option("--off", "Disable the active TTS persona", false),
    "gateway",
    async (opts, transport) => {
      if (!opts.off && !opts.persona) {
        throwExpectedCliError("--persona is required unless --off is set");
      }
      const { runTtsStateMutation } = await import("./tts-runtime.js");
      return runTtsStateMutation({
        capability: "tts.set-persona",
        persona: opts.off ? null : String(opts.persona),
        transport,
      });
    },
  );
}

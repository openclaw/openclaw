import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { foundryModelRef } from "./defaults.js";
import type { LocalModelSummary } from "./models.js";
import { FOUNDRY_LOCAL_SDK_VERSION, RUNTIME_DOWNLOAD_BYTES } from "./runtime-assets.js";
import type { FoundryLocalRuntime } from "./runtime.js";

type CliContext = Parameters<Parameters<OpenClawPluginApi["registerCli"]>[0]>[0];

function printModels(models: readonly LocalModelSummary[]): void {
  console.log(
    JSON.stringify(
      models.map((model) => ({ ref: foundryModelRef(model.id), ...model })),
      null,
      2,
    ),
  );
}

export function registerFoundryLocalCli(
  { program }: CliContext,
  createRuntime: () => FoundryLocalRuntime,
): void {
  const withRuntime = async (run: (runtime: FoundryLocalRuntime) => Promise<void>) => {
    const runtime = createRuntime();
    try {
      await run(runtime);
    } finally {
      await runtime.client.stop();
    }
  };
  const root = program
    .command("foundry-local")
    .description("Install the Foundry Local runtime and manage on-device models");
  root
    .command("install-runtime")
    .description(
      `Download ONNX Runtime and GenAI for foundry-local-sdk ${FOUNDRY_LOCAL_SDK_VERSION} (~${Math.round(RUNTIME_DOWNLOAD_BYTES / 1_000_000)} MB from api.nuget.org, SHA-512 pinned). Does not download models.`,
    )
    .action(async () => {
      await withRuntime(async (runtime) => {
        if (await runtime.isInstalled()) {
          console.log("Foundry Local runtime is already installed.");
          return;
        }
        let lastLabel = "";
        await runtime.install({
          signal: AbortSignal.timeout(60 * 60_000),
          onProgress: ({ label }) => {
            if (label !== lastLabel) {
              lastLabel = label;
              console.error(`Downloading ${label}...`);
            }
          },
        });
        console.log("Foundry Local runtime installed.");
      });
    });
  root
    .command("models")
    .description("List downloaded on-device chat models")
    .action(async () => {
      await withRuntime(async (runtime) =>
        printModels(await runtime.client.listCached(AbortSignal.timeout(120_000))),
      );
    });
  root
    .command("catalog")
    .description("List on-device chat models available to download")
    .action(async () => {
      await withRuntime(async (runtime) =>
        printModels(await runtime.client.listCatalog(AbortSignal.timeout(120_000))),
      );
    });
  root
    .command("download")
    .argument("<model>", "Foundry Local model id from openclaw foundry-local catalog")
    .description("Download one on-device model into the OpenClaw Foundry Local cache")
    .action(async (id: string) => {
      await withRuntime(async (runtime) => {
        let reported = -1;
        await runtime.client.download(id, {
          signal: AbortSignal.timeout(2 * 60 * 60_000),
          onProgress: (percent) => {
            const step = Math.floor(percent / 10) * 10;
            if (step > reported) {
              reported = step;
              console.error(`${id}: ${step}%`);
            }
          },
        });
        console.log(`Downloaded ${foundryModelRef(id)}.`);
      });
    });
}

import type { ProviderAuthContext, ProviderAuthResult } from "openclaw/plugin-sdk/plugin-entry";
import {
  buildFoundryLocalProviderConfig,
  FOUNDRY_LOCAL_PROVIDER_ID,
  foundryModelRef,
} from "./defaults.js";
import type { LocalModelSummary } from "./models.js";
import { FoundryLocalError } from "./protocol.js";
import { FOUNDRY_LOCAL_SDK_VERSION, RUNTIME_DOWNLOAD_BYTES } from "./runtime-assets.js";
import type { FoundryLocalRuntime } from "./runtime.js";

const SETUP_NOTE =
  "Foundry Local is your on-device Utility model. Your primary conversation model is unchanged.";

function formatMb(bytes: number): string {
  return `${Math.round(bytes / 1_000_000)} MB`;
}

function modelOption(model: LocalModelSummary) {
  const size = model.fileSizeMb ? ` · ${model.fileSizeMb.toLocaleString("en-US")} MB` : "";
  return {
    value: model.id,
    label: model.alias,
    hint: `${model.id} · ${model.deviceType}${size}`,
  };
}

/** Requires an explicit yes before the pinned ORT/GenAI runtime is fetched from NuGet. */
export async function ensureRuntimeWithConsent(
  ctx: Pick<ProviderAuthContext, "prompter" | "signal">,
  runtime: FoundryLocalRuntime,
): Promise<void> {
  if (!runtime.arch) {
    throw new FoundryLocalError("unsupported-platform");
  }
  if (await runtime.isInstalled()) {
    return;
  }
  await ctx.prompter.note(
    `Foundry Local needs ONNX Runtime and ONNX Runtime GenAI (${formatMb(RUNTIME_DOWNLOAD_BYTES)} download from api.nuget.org, pinned by SHA-512) for foundry-local-sdk ${FOUNDRY_LOCAL_SDK_VERSION}. No model is downloaded in this step.`,
    "Foundry Local runtime",
  );
  const consent = await ctx.prompter.confirm({
    message: "Download and install the Foundry Local runtime now?",
    initialValue: false,
  });
  if (!consent) {
    throw new FoundryLocalError("runtime-missing", "runtime download declined");
  }
  const progress = ctx.prompter.progress("Installing Foundry Local runtime");
  try {
    await runtime.install({
      signal: ctx.signal,
      onProgress: ({ label, downloadedBytes, totalBytes }) =>
        progress.update(`${label}: ${Math.floor((downloadedBytes / totalBytes) * 100)}%`),
    });
    progress.stop("Foundry Local runtime installed");
  } catch (error) {
    progress.stop("Foundry Local runtime install failed");
    throw error;
  }
}

async function downloadModelWithConsent(
  ctx: Pick<ProviderAuthContext, "prompter" | "signal">,
  runtime: FoundryLocalRuntime,
): Promise<void> {
  const catalog = await runtime.client.listCatalog(ctx.signal);
  if (catalog.length === 0) {
    throw new FoundryLocalError("model-not-cached", "no on-device chat models in the catalog");
  }
  const consent = await ctx.prompter.confirm({
    message: "No Foundry Local chat model is downloaded. Choose one to download now?",
    initialValue: false,
  });
  if (!consent) {
    throw new FoundryLocalError("model-not-cached", "model download declined");
  }
  const id = await ctx.prompter.select({
    message: "Foundry Local model to download",
    options: catalog.map(modelOption),
    searchable: true,
  });
  const progress = ctx.prompter.progress(`Downloading ${id}`);
  try {
    await runtime.client.download(id, {
      signal: ctx.signal,
      onProgress: (percent) => progress.update(`${id}: ${Math.floor(percent)}%`),
    });
    progress.stop(`Downloaded ${id}`);
  } catch (error) {
    progress.stop(`Download of ${id} failed`);
    throw error;
  }
}

/** Interactive setup: consented runtime install, optional consented model download, manual pick. */
export async function runFoundryLocalSetup(
  ctx: Pick<ProviderAuthContext, "prompter" | "signal">,
  runtime: FoundryLocalRuntime,
): Promise<ProviderAuthResult> {
  await ensureRuntimeWithConsent(ctx, runtime);
  let models = await runtime.client.listCached(ctx.signal);
  if (models.length === 0) {
    await downloadModelWithConsent(ctx, runtime);
    models = await runtime.client.listCached(ctx.signal);
  }
  if (models.length === 0) {
    throw new FoundryLocalError("model-not-cached");
  }
  const id = await ctx.prompter.select({
    message: "Foundry Local Utility model",
    options: models.map(modelOption),
  });
  const ref = foundryModelRef(id);
  return {
    profiles: [],
    defaultModel: ref,
    notes: [SETUP_NOTE],
    configPatch: {
      models: {
        providers: { [FOUNDRY_LOCAL_PROVIDER_ID]: buildFoundryLocalProviderConfig(models) },
      },
      agents: {
        defaults: { models: { [ref]: { agentRuntime: { id: "openclaw" } } } },
      },
    },
  };
}

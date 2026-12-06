import type { AssistantMessage, Model } from "openclaw/plugin-sdk/llm";
import {
  createAssistant,
  createAssistantResultStream,
} from "./agent-session-loop-correctness.test-support.js";
import { createResourceLoader } from "./agent-session-loop-resource-loader.test-support.js";
import { createEventBus } from "./event-bus.js";
import { loadExtensionFromFactory } from "./extensions/loader.js";

export function sessionTarget(
  storePath: string,
  sessionId: string,
  sessionKey = `agent:main:${sessionId}`,
) {
  return { agentId: "main", sessionId, sessionKey, storePath };
}

export async function extensionFixture(
  cwd: string,
  factory: Parameters<typeof loadExtensionFromFactory>[0],
  providedResourceLoader?: Awaited<ReturnType<typeof createResourceLoader>>,
) {
  const resourceLoader =
    providedResourceLoader ?? (await createResourceLoader(undefined, { cwd, agentDir: cwd }));
  const eventBus = createEventBus();
  const extensions = resourceLoader.getExtensions();
  extensions.extensions.push(
    await loadExtensionFromFactory(factory, cwd, eventBus, extensions.runtime),
  );
  return { resourceLoader, eventBus };
}

export function textStream(
  model: Model,
  text: string,
  stopReason: AssistantMessage["stopReason"] = "stop",
  tokens = 1,
) {
  return createAssistantResultStream(createAssistant(model, text, stopReason, tokens));
}

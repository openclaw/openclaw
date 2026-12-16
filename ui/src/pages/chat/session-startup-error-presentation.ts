import { createSignal } from "solid-js";

type Resolver =
  typeof import("./session-startup-error-presentation.runtime.ts").resolveChatStartupErrorPresentation;
const [readResolver, setResolver] = createSignal<Resolver | null | undefined>(undefined);
let resolverLoad: Promise<void> | undefined;

async function loadResolver() {
  const { resolveChatStartupErrorPresentation: resolve } =
    await import("./session-startup-error-presentation.runtime.ts");
  setResolver(() => resolve);
}

export function resolveChatStartupErrorPresentation(error: string) {
  const resolve = readResolver();
  if (resolve) {
    return resolve(error);
  }
  resolverLoad ??= loadResolver().catch(() => {
    setResolver(null);
    console.warn("[chat] Startup recovery guidance could not be loaded; showing the raw error.");
  });
  return undefined;
}

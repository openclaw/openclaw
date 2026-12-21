import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";

export const loadMemoryManagerRuntime = createLazyRuntimeModule(
  () => import("../../manager-runtime.js"),
);

export async function closeAllMemorySearchManagers(): Promise<void> {
  if (!loadMemoryManagerRuntime.peek()) {
    return;
  }
  const { closeAllMemoryIndexManagers } = await loadMemoryManagerRuntime();
  await closeAllMemoryIndexManagers();
}

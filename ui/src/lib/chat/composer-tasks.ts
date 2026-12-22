type ComposerTasksRuntime = typeof import("./composer-tasks.runtime.ts");

let loading: Promise<ComposerTasksRuntime> | undefined;

export function loadComposerTasksRuntime(): Promise<ComposerTasksRuntime> {
  return (loading ??= import("./composer-tasks.runtime.ts").catch((error: unknown) => {
    loading = undefined;
    throw error;
  }));
}

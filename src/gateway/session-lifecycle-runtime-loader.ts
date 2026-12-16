import { createLazyRuntimeModule } from "../shared/lazy-runtime.js";

export const loadSessionLifecycleRuntime = createLazyRuntimeModule(
  () => import("./server-methods/sessions.runtime.js"),
);

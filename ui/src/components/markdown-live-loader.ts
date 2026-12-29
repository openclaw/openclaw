import { lazyModule } from "solid-js";

export const loadStreamingMarkdown = lazyModule(() => import("./markdown-live.ts"));

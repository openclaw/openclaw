import { isMainThread } from "node:worker_threads";

await import(import.meta.resolve(isMainThread ? "tsx" : "tsx/esm"));

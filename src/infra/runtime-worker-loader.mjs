import { isMainThread } from "node:worker_threads";

// Subprocess entries can be CommonJS; worker threads use only the ESM loader.
await import(import.meta.resolve(isMainThread ? "tsx" : "tsx/esm"));

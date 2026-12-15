import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);
export const websocket: typeof import("ws") = require(
  path.join(path.dirname(require.resolve("ws/package.json")), "index.js"),
);

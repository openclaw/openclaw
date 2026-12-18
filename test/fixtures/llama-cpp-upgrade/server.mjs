// A process fixture, not llama.cpp inference. Native OpenClaw owns startup, health and release.
import { appendFileSync } from "node:fs";
import { embeddingEndpoint } from "./wire.mts";

const arg = (flag) => process.argv[process.argv.indexOf(flag) + 1];
embeddingEndpoint("embeddinggemma-300m-qat-q8_0", { preset: arg("--models-preset") }, (event) => {
  if (event.method !== "GET" || event.status !== 200) {
    appendFileSync(process.argv[2], JSON.stringify(event) + "\n");
  }
}).listen(Number(arg("--port")), "127.0.0.1");

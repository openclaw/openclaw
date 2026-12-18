const http = require("node:http");
const origin = new URL(process.argv[2]);
if (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1" || origin.username || origin.password) {
  throw new Error("Expected the fixture-owned loopback command endpoint");
}
const facts = { pid: process.pid, startedAt: Date.now() };
const result = "DURABLE_COMMAND_RESULT_OK";
function post(route, data) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(data);
    const request = http.request(new URL(route, origin), {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
    }, (response) => {
      response.resume();
      response.on("end", () => response.statusCode >= 200 && response.statusCode < 300
        ? resolve()
        : reject(new Error("External barrier returned HTTP " + response.statusCode)));
    });
    request.on("error", reject);
    request.end(body);
  });
}
(async () => {
  await post("/ready", facts);
  await post("/wait", facts);
  process.stdout.write(result + "\n");
  await post("/printed", { ...facts, result });
})().catch((error) => {
  process.stderr.write(String(error));
  process.exitCode = 1;
});

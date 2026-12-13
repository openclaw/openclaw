import { createInterface } from "node:readline";

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  const output =
    message.method === "fixture/send-request"
      ? message.params
      : { method: "fixture/refresh-response", params: message };
  process.stdout.write(`${JSON.stringify(output)}\n`);
});

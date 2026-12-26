import { isMainThread } from "node:worker_threads";

if (
  isMainThread &&
  process.send &&
  process.ppid === Number(new URL(import.meta.url).searchParams.get("parent"))
) {
  const delimiter = /\r\n\r\n|\n\n|\r\r/g;
  const original = RegExp.prototype.test;
  let calls = 0;
  let inputChars = 0;
  let maxChars = 0;
  process.on("message", (command) => {
    if (command === "sse:start") {
      calls = inputChars = maxChars = 0;
      // oxlint-disable-next-line no-extend-native -- Only enabled for untimed Gateway work counts.
      RegExp.prototype.test = function (text) {
        if (this.global && this.source === delimiter.source) {
          calls++;
          inputChars += text.length;
          maxChars = Math.max(maxChars, text.length);
        }
        return original.call(this, text);
      };
    } else if (command === "sse:end") {
      // oxlint-disable-next-line no-extend-native -- Restore the built-in method after the counted turn.
      RegExp.prototype.test = original;
    } else {
      return;
    }
    process.send({ command, calls, inputChars, maxChars });
  });
  process.channel?.unref();
}

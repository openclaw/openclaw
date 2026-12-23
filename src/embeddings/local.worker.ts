import { load, model } from "./blink.js";

const embed = load(process.argv[2]!);
process.on("message", (texts: string[]) => {
  process.send!({ model, vectors: texts.map(embed) });
});

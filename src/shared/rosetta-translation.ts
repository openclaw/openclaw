import os from "node:os";

let translated: boolean | undefined;

export function isRosettaTranslatedProcess(): boolean {
  if (process.platform !== "darwin" || process.arch !== "x64") {
    return false;
  }
  translated ??= os.cpus()[0]?.model.includes("Apple") === true;
  return translated;
}

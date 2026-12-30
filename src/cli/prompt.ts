import { stdin as input, stdout as output } from "node:process";
import readline from "node:readline/promises";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { isYes } from "../globals.js";
import { toErrorObject } from "../infra/errors.js";

export class PromptInputClosedError extends Error {
  constructor() {
    super("Prompt input closed before an answer was received.");
    this.name = "PromptInputClosedError";
  }
}

export async function promptYesNo(
  question: string,
  defaultYes = false,
  signal?: AbortSignal,
): Promise<boolean> {
  if (isYes()) {
    return true;
  }
  const suffix = defaultYes ? " [Y/n] " : " [y/N] ";
  const answer = normalizeLowercaseStringOrEmpty(await promptText(`${question}${suffix}`, signal));
  if (!answer) {
    return defaultYes;
  }
  return answer.startsWith("y");
}

export function promptText(question: string, signal?: AbortSignal): Promise<string> {
  const rl = readline.createInterface({ input, output });
  return new Promise<string>((resolve, reject) => {
    const finish = (complete: () => void) => {
      rl.off("close", onClose);
      complete();
    };
    const onClose = () => finish(() => reject(new PromptInputClosedError()));

    rl.once("close", onClose);
    void rl.question(question, { signal }).then(
      (answer) => finish(() => resolve(answer)),
      (error: unknown) => finish(() => reject(toErrorObject(error, "Non-Error rejection"))),
    );
  }).finally(() => {
    rl.close();
  });
}

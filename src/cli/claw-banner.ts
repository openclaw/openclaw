import {
  decorativeEmoji,
  supportsDecorativeEmoji,
} from "../../packages/terminal-core/src/decorative-emoji.js";
import { isRich, theme } from "../../packages/terminal-core/src/theme.js";
import { ExitError, type RuntimeEnv } from "../runtime.js";
import { sleep } from "../utils/sleep.js";

const MASCOT_ART = [
  " •●●:.        .:●●•",
  ":●●●●:        :●●●●:",
  ".●●●●:.:•●●•:.:●●●●.",
  " .●●●: •●●●●• :●●●.",
  " ..:••●●●●●●●●••:..",
  ".::••••●●●●●●••••::.",
  " . .:  •●●●●•  :. .",
  "    .  :●●●●:  .",
  "      .●●●●●●.",
  "       :••••:",
] as const;
const MASCOT_OPEN_ROWS = ["•●•.:.        .:.•●•", ":●●●•:        :•●●●:"] as const;
const MASCOT_WIDTH = 20;
const WORDMARK_ROW_OFFSET = 3;

const WORDMARK_ART = [
  "█▀▀▀█ █▀▀▀█ █▀▀▀▀ █▄  █ █▀▀▀▀ █     █▀▀▀█ █   █",
  "█   █ █▀▀▀▀ █▀▀▀  █ ▀▄█ █     █     █▀▀▀█ █▄▀▄█",
  "▀▀▀▀▀ ▀     ▀▀▀▀▀ ▀   ▀ ▀▀▀▀▀ ▀▀▀▀▀ ▀   ▀ ▀   ▀",
] as const;
const GAP = 3;
const BANNER_WIDTH = MASCOT_WIDTH + GAP + 48;
const ROWS = MASCOT_ART.length;

export type ClawBannerResult = "static" | "completed" | "settled";

type CellTint = (col: number) => (text: string) => string;

const identityTint: (text: string) => string = (text) => text;

function composeFrame(params: {
  mascotRows?: readonly string[];
  mascotTint?: CellTint;
  wordmarkTint?: CellTint;
}): string[] {
  const mascotRows = params.mascotRows ?? MASCOT_ART;
  const lines: string[] = [];
  for (let row = 0; row < ROWS; row++) {
    const mascotRow = (mascotRows[row] ?? "").padEnd(MASCOT_WIDTH).slice(0, MASCOT_WIDTH);
    let out = "";
    for (let col = 0; col < mascotRow.length; col++) {
      const ch = mascotRow[col] ?? " ";
      out += ch === " " ? " " : (params.mascotTint?.(col) ?? theme.accent)(ch);
    }
    const wordmarkRow = WORDMARK_ART[row - WORDMARK_ROW_OFFSET];
    if (wordmarkRow) {
      out += " ".repeat(GAP);
      for (let col = 0; col < wordmarkRow.length; col++) {
        const ch = wordmarkRow[col] ?? " ";
        out +=
          ch === " " ? " " : (params.wordmarkTint?.(MASCOT_WIDTH + GAP + col) ?? identityTint)(ch);
      }
    }
    lines.push(out.replace(/\s+$/, ""));
  }
  return lines;
}

async function animateBanner(
  settleWhen?: PromiseLike<unknown>,
): Promise<Exclude<ClawBannerResult, "static">> {
  const write = (chunk: string) => process.stdout.write(chunk);
  let settleRequested = false;
  let interruptedExitCode: number | undefined;
  const settleSignal = settleWhen
    ? Promise.resolve(settleWhen).then(
        () => {
          settleRequested = true;
        },
        () => {
          settleRequested = true;
        },
      )
    : null;
  const pause = async (ms: number): Promise<boolean> => {
    if (settleSignal) {
      await Promise.race([sleep(ms), settleSignal]);
    } else {
      await sleep(ms);
    }
    if (interruptedExitCode !== undefined) {
      throw new ExitError(interruptedExitCode);
    }
    return !settleRequested;
  };
  let drewFrame = false;
  const draw = (lines: string[]) => {
    const prefix = drewFrame ? `\x1b[${ROWS}F` : "";
    drewFrame = true;
    write(`${prefix}${lines.map((line) => `\x1b[K${line}`).join("\n")}\n`);
  };
  const onSignal = (signal: "SIGINT" | "SIGTERM") => {
    interruptedExitCode ??= signal === "SIGINT" ? 130 : 143;
  };
  const onSigint = () => onSignal("SIGINT");
  const onSigterm = () => onSignal("SIGTERM");
  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);
  write("\x1b[?25l");
  try {
    const wipeSteps = 5;
    for (let step = 0; step <= wipeSteps; step++) {
      const edge = Math.round((BANNER_WIDTH * step) / wipeSteps);
      const tintAt =
        (colored: (text: string) => string): CellTint =>
        (col) =>
          col < edge ? colored : col < edge + 2 ? theme.accentBright : theme.muted;
      draw(
        composeFrame({
          mascotTint: tintAt(theme.accent),
          wordmarkTint: tintAt(identityTint),
        }),
      );
      if (!(await pause(20))) {
        return "settled";
      }
    }
    for (let x = MASCOT_WIDTH; x < BANNER_WIDTH + 6; x += 9) {
      const band: CellTint = (col) => (col >= x && col < x + 9 ? theme.accentBright : identityTint);
      draw(composeFrame({ wordmarkTint: band }));
      if (!(await pause(20))) {
        return "settled";
      }
    }
    draw(composeFrame({ mascotRows: [...MASCOT_OPEN_ROWS, ...MASCOT_ART.slice(2)] }));
    if (!(await pause(35))) {
      return "settled";
    }
    draw(composeFrame({}));
    if (!(await pause(35))) {
      return "settled";
    }
    draw(composeFrame({}));
    return "completed";
  } finally {
    try {
      if (settleRequested && drewFrame && interruptedExitCode === undefined) {
        draw(composeFrame({}));
      }
    } finally {
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
      write("\x1b[?25h");
    }
  }
}

export async function printClawBanner(
  runtime: RuntimeEnv,
  options: {
    settleWhen?: PromiseLike<unknown>;
  } = {},
): Promise<ClawBannerResult> {
  const columns = process.stdout.columns ?? 80;
  if (columns < BANNER_WIDTH) {
    const icon = decorativeEmoji("🦞");
    const title = supportsDecorativeEmoji() && icon ? `${icon} OPENCLAW ${icon}` : "OPENCLAW";
    runtime.log(`${title}\n`);
    return "static";
  }
  const animate = process.stdout.isTTY && isRich() && !process.env.CI && !process.env.VITEST;
  if (!animate) {
    runtime.log(`${composeFrame({}).join("\n")}\n`);
    return "static";
  }
  const result = await animateBanner(options.settleWhen);
  process.stdout.write("\n");
  return result;
}

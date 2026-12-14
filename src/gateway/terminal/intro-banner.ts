const RESET = "\x1b[0m";

const TERMINAL_INTRO_ART = [
  "          ..              ..",
  "        .●●:.:          • •●●",
  "       .●●●•●●          ●•●●●●",
  "       :●●●●●•  ..  ..  ●●●●●●.",
  "       .●●●●●::.:●••●:..•●●●●●",
  "        :●●●●.  :●●●●.  :●●●●.",
  "         •●●●•  ●●●●●● .●●●●:",
  "        ..:••●●•●●●●●●•●●••...",
  "       ..:●•●••●●●●●●●●••●●•:..",
  "       :.:•:•••●●●●●●●••••••:.:",
  "       .•. ●:..:●●●●●●...:• :•",
  "          .:.   ●●●●●●   .:.",
  "            .   ●●●●●•   .",
  "           .   :●●●●●●.   .",
  "              ●●●●●●●●●•",
  "              .::•::•::",
] as const;

export function composeTerminalIntroBanner(): string {
  const headline = `\x1b[33mWelcome to the Claw.${RESET}`;
  const art = `\x1b[91m${TERMINAL_INTRO_ART.join("\r\n")}\r\n\r\n`;
  return `\r\n${headline}\r\n\r\n${art}${RESET}`;
}

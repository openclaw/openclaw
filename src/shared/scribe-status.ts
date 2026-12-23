export type ScribeResult = {
  state: "on" | "done" | "failed" | "needs-attention";
  summary: string;
};

const STATUS_LINE =
  /^scribe status\s*:\s*(on|done|failed|needs[ -]attention)\b\s*(?:[—–:-]+\s*)?(.*)$/i;

export function parseScribeStatus(text: string): ScribeResult | undefined {
  for (const line of text.split(/\n|(?<=[.!?])\s+(?=[*_`>]*scribe status\b)/i).toReversed()) {
    const match = STATUS_LINE.exec(
      line
        .replace(/[*`>]/g, "")
        .trim()
        .replace(/^_+|_+$/g, ""),
    );
    if (match) {
      const state = match[1]!.toLowerCase().replace(" ", "-");
      if (state === "on" || state === "done" || state === "failed" || state === "needs-attention") {
        return { state, summary: match[2]!.trim() };
      }
    }
  }
  return undefined;
}

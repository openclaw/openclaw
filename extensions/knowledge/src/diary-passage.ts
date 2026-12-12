import { sliceUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { REMEMBER_EXCERPT_MAX_BYTES } from "./remember-contract.js";

export type DiaryEntry = { heading: string; text: string; firstLine: number };
export type DiaryObservation = {
  entry: number;
  quote: string;
  excerpt: string;
  offset: number;
  locator?: string;
};
export type DiaryBatch = {
  sha256: string;
  entries: DiaryEntry[];
  observations: DiaryObservation[];
};

const months =
  "January February March April May June July August September October November December".split(
    " ",
  );
export function diaryHeading(label: string): string {
  const date = label
    .trim()
    .replace(/^\*|\*$/g, "")
    .replace(/\s+/gu, " ");
  const named = /^(\w+) (\d{1,2}), (\d{4})(.*)$/.exec(date);
  const matches = named ? months.filter((name) => name.startsWith(named[1]!)) : [];
  const month = matches.length === 1 ? months.indexOf(matches[0]!) + 1 : 0;
  const normalized =
    named && month
      ? `${named[3]}-${String(month).padStart(2, "0")}-${named[2]!.padStart(2, "0")}${named[4]}`
      : date;
  return normalized.replace(/^(\d{4}-\d{2}-\d{2})(?:,? at |, |T)/i, "$1 ").trim();
}

const narrativeOffsets: Readonly<Record<string, string>> = {
  Z: "Z",
  UTC: "Z",
  GMT: "Z",
  HST: "-10:00",
  HAST: "-10:00",
  HADT: "-09:00",
  AKST: "-09:00",
  AKDT: "-08:00",
  PST: "-08:00",
  PDT: "-07:00",
  MST: "-07:00",
  MDT: "-06:00",
  CST: "-06:00",
  CDT: "-05:00",
  EST: "-05:00",
  EDT: "-04:00",
  AST: "-04:00",
  ADT: "-03:00",
};

function diaryInstant(heading: string) {
  const time =
    /^(\d{4}-\d{2}-\d{2}) (\d{1,2})(:\d{2}(?::\d{2}(?:\.\d+)?)?)(?: (AM|PM))? ?(?:([A-Z]+)|(?:GMT|UTC)?([+-])(\d{1,2})(?::?(\d{2}))?)$/i.exec(
      heading,
    );
  if (!time) {
    return Number.NaN;
  }
  const [, day, hour, rest, period, zone, sign, hours, minutes] = time;
  const offset = zone
    ? narrativeOffsets[zone.toUpperCase()]
    : `${sign}${hours!.padStart(2, "0")}:${minutes ?? "00"}`;
  const h = Number(hour);
  if (!offset || (period && (h < 1 || h > 12))) {
    return Number.NaN;
  }
  const clockHour = period ? (h % 12) + (period.toUpperCase() === "PM" ? 12 : 0) : h;
  return Date.parse(`${day}T${String(clockHour).padStart(2, "0")}${rest}${offset}`);
}

export function diaryHeadingMatch(left: string, right: string) {
  if (left === right || diaryInstant(left) === diaryInstant(right)) {
    return "exact";
  }
  if (
    !left ||
    !right ||
    (left.slice(0, 10) === right.slice(0, 10) && (left.length === 10 || right.length === 10))
  ) {
    return "fallback";
  }
  return undefined;
}

export function diaryEntries(source: string): DiaryEntry[] {
  const file = source
    .replace(/^\uFEFF/, "")
    .replaceAll("\r\n", "\n")
    .split("\n");
  const start = file.findIndex((line) =>
    /^<!--\s*openclaw:dreaming:diary:start\s*-->$/.test(line.trim()),
  );
  const end = file.findIndex((line) =>
    /^<!--\s*openclaw:dreaming:diary:end\s*-->$/.test(line.trim()),
  );
  const managed = start >= 0 && end > start;
  const limit = managed ? end : file.length;
  const entries: DiaryEntry[] = [];
  let heading = "",
    firstLine = managed ? start + 2 : 1;
  let lines: string[] = [];
  const finish = () => {
    if (lines.some((line) => line.trim())) {
      entries.push({ heading, text: lines.join("\n"), firstLine });
    }
    lines = [];
  };
  let inReport = false;
  for (let index = firstLine - 1; index < limit; index++) {
    const line = file[index]!;
    const marker = line.trim();
    if (/^<!--\s*openclaw:dreaming:deep:start\s*-->$/.test(marker)) {
      const headingIndex = lines.findLastIndex((text) => text.trim() !== "");
      if (lines[headingIndex]?.trim() === "## Deep Sleep") {
        lines.length = headingIndex;
      }
      finish();
      inReport = true;
    }
    if (inReport) {
      if (/^<!--\s*openclaw:dreaming:deep:end\s*-->$/.test(marker)) {
        inReport = false;
        firstLine = index + 2;
      }
      continue;
    }
    const dated = /^\*(?:[A-Z][a-z]+ \d{1,2}, \d{4}|\d{4}-\d{2}-\d{2})(?:[,T\s][^*]*)?\*$/.test(
      marker,
    );
    if (
      dated ||
      marker === "---" ||
      marker === "# Dream Diary" ||
      /^<!-- openclaw:dreaming:diary:(?:start|end) -->$/.test(marker)
    ) {
      finish();
      heading = dated ? diaryHeading(marker) : "";
      firstLine = index + 2;
    } else {
      lines.push(line);
    }
  }
  finish();
  return entries;
}

export function retainedDiaryPassage(text: string, at: number, locator: string) {
  const start = text.lastIndexOf("\n", Math.max(0, at - 1)) + 1;
  const nextLine = text.indexOf("\n", at + locator.length);
  const end = nextLine < 0 ? text.length : nextLine;
  const line = text.slice(start, end).trim();
  if (
    line.length <= REMEMBER_EXCERPT_MAX_BYTES &&
    Buffer.byteLength(line) <= REMEMBER_EXCERPT_MAX_BYTES
  ) {
    return line;
  }
  const remainingBytes = Math.max(0, REMEMBER_EXCERPT_MAX_BYTES - Buffer.byteLength(locator));
  const bytesPerSide = Math.floor(remainingBytes / 2);
  const contextUnits = Math.floor(bytesPerSide / 4);
  return sliceUtf16Safe(
    text,
    Math.max(start, at - contextUnits),
    Math.min(end, at + locator.length + contextUnits),
  ).trim();
}

export function verifyDiaryBatch(
  source: string,
  sha256: string,
  reviews: readonly {
    entry: number;
    observations: readonly { quote: string; excerpt?: string }[];
  }[],
  complete: boolean,
): DiaryBatch {
  const entries = diaryEntries(source),
    reviewed = new Set<number>();
  const observations: DiaryObservation[] = [];
  if (!entries.length) {
    throw new Error("The diary has no entries. Complete it with a noGroundedObservations reason.");
  }
  for (const review of reviews) {
    const entry = entries[review.entry - 1];
    if (!entry || reviewed.has(review.entry)) {
      throw new Error(`Review each diary entry once using its number from 1 to ${entries.length}.`);
    }
    reviewed.add(review.entry);
    for (const item of review.observations) {
      const quote = item.quote.trim().replaceAll("\r\n", "\n");
      const locator = (item.excerpt ?? quote).trim().replaceAll("\r\n", "\n");
      const at = entry.text.indexOf(locator),
        inside = locator.indexOf(quote);
      if (
        !quote ||
        at < 0 ||
        inside < 0 ||
        locator.includes(quote, inside + 1) ||
        entry.text.includes(locator, at + 1)
      ) {
        if (at < 0 && quote && inside >= 0) {
          const matches = entries.filter((candidate) => candidate.text.includes(locator));
          if (matches.length === 1) {
            const found = matches[0]!;
            throw new Error(
              `The passage for "${quote}" is in entry ${entries.indexOf(found) + 1} of ${entries.length}, beginning on line ${found.firstLine}. Group all observations from that entry together and resubmit the corrected batch.`,
            );
          }
        }
        throw new Error(
          `Entry ${review.entry} must contain a unique passage with the exact quote "${quote}". Correct the batch and submit it again.`,
        );
      }
      const offset = at + inside;
      const excerpt = retainedDiaryPassage(entry.text, at, locator);
      observations.push({
        entry: review.entry,
        quote,
        excerpt,
        offset,
        ...(locator !== quote && { locator }),
      });
    }
  }
  if (complete && reviewed.size !== entries.length) {
    throw new Error(
      `Review all ${entries.length} diary entries before completing the file. Entry ${entries.findIndex((_, i) => !reviewed.has(i + 1)) + 1} is missing.`,
    );
  }
  if (!observations.length || observations.length > 20) {
    throw new Error(
      "Submit 1–20 observations per batch. To finish after saving all observations, include a previously saved quote. Use noGroundedObservations only if the whole diary has none.",
    );
  }
  return { sha256, entries, observations };
}

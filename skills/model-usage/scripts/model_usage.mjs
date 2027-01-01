#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

const help = [
  "Summarize CodexBar local cost logs by model.",
  "Usage: node model_usage.mjs [--provider codex|claude] [--mode current|all]",
  "       [--model NAME] [--input FILE|-] [--days N] [--format text|json] [--pretty]",
].join("\n");

function options() {
  const definitions = {
    provider: { type: "string", default: "codex" },
    mode: { type: "string", default: "current" },
    model: { type: "string" },
    input: { type: "string" },
    days: { type: "string" },
    format: { type: "string", default: "text" },
    pretty: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  };
  let terminated = false;
  const args = process.argv.slice(2).map((arg) => {
    if (arg === "--") {
      terminated = true;
    }
    const [flag] = arg.split("=", 1);
    if (terminated || !flag.startsWith("--") || Object.hasOwn(definitions, flag.slice(2))) {
      return arg;
    }
    const matches = Object.keys(definitions).filter((name) => `--${name}`.startsWith(flag));
    if (matches.length > 1) {
      throw new Error(
        `ambiguous option: ${flag} could match ${matches.map((name) => `--${name}`).join(", ")}`,
      );
    }
    return matches.length === 1 ? `--${matches[0]}${arg.slice(flag.length)}` : arg;
  });
  for (let index = 0; index < args.length && args[index] !== "--"; index++) {
    const value = args[index + 1];
    if (definitions[args[index].slice(2)]?.type !== "string" || !value?.startsWith("-")) {
      continue;
    }
    // Argparse treats negative-number-looking and otherwise unknown spaced
    // arguments as values. parseArgs needs these attached to the option.
    if (
      /^-\.?\p{Decimal_Number}/u.test(value) ||
      (value.includes(" ") &&
        !value.startsWith("-h") &&
        !Object.hasOwn(definitions, value.split("=", 1)[0].slice(2)))
    ) {
      args.splice(index, 2, `${args[index]}=${value}`);
    }
  }
  const { values, tokens } = parseArgs({ args, options: definitions, tokens: true });
  const choices = {
    provider: ["codex", "claude"],
    mode: ["current", "all"],
    format: ["text", "json"],
  };
  for (const token of tokens) {
    if (token.kind !== "option") {
      continue;
    }
    if (token.name === "help") {
      break;
    }
    const allowed = choices[token.name];
    if (allowed && !allowed.includes(token.value)) {
      throw new Error(`--${token.name} must be ${allowed.join(" or ")}`);
    }
    if (token.name !== "days") {
      continue;
    }
    const decimal = decimalDigits(token.value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, ""));
    const count = Number(decimal.replaceAll("_", ""));
    if (!/^\+?\d(?:_?\d)*$/.test(decimal) || !Number.isSafeInteger(count) || count < 1) {
      throw new Error("--days must be a positive integer");
    }
    values.days = String(count);
  }
  return values;
}

async function reportParser() {
  // Detached copies can run outside OpenClaw's version checks. Check CVE-2026-143945
  // before reading a report or launching CodexBar.
  const [major, minor, patch] = process.versions.node.split(".").map(Number);
  const affectedLts = major === 26 && (minor < 15 || (minor === 15 && patch < 1));
  const affectedAlpha = /^27\.0\.0-alpha\.0\.[0-3]\./u.test(process.versions.node);
  if (process.versions.bun || !(affectedLts || affectedAlpha)) {
    return JSON.parse;
  }
  const { parseTree, getNodeValue } = await import("./json-reader.mjs");
  return (text) => {
    const errors = [];
    const tree = parseTree(text, errors, { disallowComments: true, allowTrailingComma: false });
    if (!tree || errors.length) {
      throw new SyntaxError("Invalid JSON at offset " + (errors[0]?.offset ?? 0));
    }
    return getNodeValue(tree);
  };
}

function parseReport(raw, parse) {
  const text = raw.replace(/^\uFEFF/, "");
  try {
    return parse(text);
  } catch (error) {
    // Older exports can contain Python's unquoted non-finite numbers. Their costs
    // are unusable, but valid rows and strings containing those words still count.
    if (!/(?:NaN|Infinity)/.test(text)) {
      throw error;
    }
    const cleaned = text.replace(/"(?:[^"\\]|\\[\s\S])*"|-?Infinity|NaN/g, (token) =>
      token.startsWith('"') ? token : "null",
    );
    return parse(cleaned);
  }
}

function load({ provider, input, days }, parse) {
  let raw;
  if (input) {
    raw = readFileSync(input === "-" ? 0 : input);
  } else {
    const args = ["cost", "--format", "json", "--provider", provider];
    if (days) {
      args.push("--days", days);
    }
    const result = spawnSync("codexbar", args, {
      stdio: ["ignore", "pipe", "inherit"],
      maxBuffer: Infinity,
    });
    if (result.error?.code === "ENOENT") {
      throw new Error("codexbar not found on PATH. Install CodexBar CLI first.");
    }
    if (result.error) {
      throw result.error;
    }
    if (result.status !== 0) {
      throw new Error(`codexbar cost failed (${result.signal || `exit ${result.status}`}).`);
    }
    raw = result.stdout;
  }
  let data;
  try {
    data = parseReport(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw),
      parse,
    );
  } catch (error) {
    if (input) {
      throw error;
    }
    throw new Error(`Failed to parse CodexBar JSON output: ${error.message}`, { cause: error });
  }
  if (!input && !Array.isArray(data)) {
    throw new Error("Expected codexbar cost JSON array.");
  }
  if (Array.isArray(data)) {
    const selected = data.find((entry) => entry?.provider === provider);
    if (selected) {
      return selected;
    }
  } else if (data && typeof data === "object") {
    if (!Object.hasOwn(data, "provider") || data.provider === provider) {
      return data;
    }
  } else {
    throw new Error("Unsupported JSON input format.");
  }
  throw new Error(`Provider '${provider}' not found in codexbar payload.`);
}

function calendarDay(value) {
  if (typeof value !== "string") {
    return Number.NaN;
  }
  const parts = /^(\d{4})-(\d{1,2})-(\d{1,2}| [1-9])$/.exec(value);
  if (!parts) {
    return Number.NaN;
  }
  const [, year, month, day] = parts.map(Number);
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return year > 0 && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    ? date.getTime()
    : Number.NaN;
}

function decimalDigits(value) {
  // Unicode decimal digits form ordered groups of ten, including adjacent alphabets.
  return value.replace(/[\p{Decimal_Number}--[0-9]]/gv, (digit) => {
    const code = digit.codePointAt(0);
    let first = code;
    while (/\p{Decimal_Number}/u.test(String.fromCodePoint(first - 1))) {
      first--;
    }
    return String((code - first) % 10);
  });
}

function finiteCost(value) {
  if (typeof value === "string") {
    const decimal = decimalDigits(
      value.replace(/^[\p{White_Space}\x1c-\x1f]+|[\p{White_Space}\x1c-\x1f]+$/gu, ""),
    );
    if (
      !/^[+-]?(?:\d(?:_?\d)*(?:\.(?:\d(?:_?\d)*)?)?|\.\d(?:_?\d)*)(?:e[+-]?\d(?:_?\d)*)?$/i.test(
        decimal,
      )
    ) {
      return null;
    }
    const cost = Number(decimal.replaceAll("_", ""));
    return Number.isFinite(cost) ? cost : null;
  }
  return Number.isFinite(value) ? value : null;
}

function breakdowns(row) {
  return Array.isArray(row.modelBreakdowns) ? row.modelBreakdowns : [];
}

function summarize(payload, { provider, days, mode, model: requestedModel }) {
  const now = new Date();
  const cutoff = days
    ? Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) - (Number(days) - 1) * 86_400_000
    : null;
  const rows = (Array.isArray(payload.daily) ? payload.daily : []).filter(
    (row) =>
      row &&
      typeof row === "object" &&
      !Array.isArray(row) &&
      (cutoff === null || calendarDay(row.date) >= cutoff),
  );
  const totals = new Map();
  for (const row of rows) {
    for (const item of breakdowns(row)) {
      const cost = finiteCost(item?.cost);
      if (typeof item?.modelName === "string" && cost !== null) {
        totals.set(item.modelName, (totals.get(item.modelName) ?? 0) + cost);
      }
    }
  }
  if (mode === "all") {
    if (!totals.size) {
      return;
    }
    const models = Array.from(totals, ([model, totalCostUSD]) => ({ model, totalCostUSD })).sort(
      (a, b) => b.totalCostUSD - a.totalCostUSD,
    );
    return { provider, mode, models };
  }
  const newest = rows
    .toSorted((a, b) => {
      const left = a.date || "";
      const right = b.date || "";
      return left < right ? -1 : left > right ? 1 : 0;
    })
    .reverse();
  let latestModelDate = null;
  let model = requestedModel;
  if (!model) {
    for (const row of newest) {
      let highest = -Infinity;
      for (const item of breakdowns(row)) {
        const cost = finiteCost(item?.cost);
        if (typeof item?.modelName === "string" && cost !== null && cost > highest) {
          model = item.modelName;
          highest = cost;
        }
      }
      if (highest === -Infinity) {
        model = Array.isArray(row.modelsUsed) ? row.modelsUsed.at(-1) : undefined;
      }
      if (typeof model === "string") {
        latestModelDate = typeof row.date === "string" ? row.date : null;
        break;
      }
      model = undefined;
    }
  }
  if (!model) {
    return;
  }
  let latestDayCostUSD = null;
  let latestDayCostDate = null;
  for (const row of newest) {
    const item = breakdowns(row).find((entry) => entry?.modelName === model);
    if (item) {
      latestDayCostDate = typeof row.date === "string" ? row.date : null;
      latestDayCostUSD = finiteCost(item.cost);
      break;
    }
  }
  return {
    provider,
    mode,
    model,
    latestModelDate,
    totalCostUSD: totals.get(model) ?? null,
    latestDayCostUSD,
    latestDayCostDate,
    dailyRowCount: rows.length,
  };
}

const dollars = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
  roundingMode: "halfEven",
});
const subcentDollars = new Intl.NumberFormat("en-US", {
  maximumSignificantDigits: 3,
  roundingMode: "halfEven",
});
function usd(amount) {
  if (amount === null) {
    return "—";
  }
  if (Number.isInteger(amount)) {
    return `$${dollars.format(amount === 0 ? amount : BigInt(amount))}`;
  }
  // Preserve the binary value's side of a rounding tie, even for costs
  // too small for fixed-point conversion to retain any significant digits.
  const formatter = Math.abs(amount) < 0.005 ? subcentDollars : dollars;
  // oxlint-disable-next-line oxc/number-arg-out-of-range -- Node accepts up to 100 fractional digits.
  return `$${formatter.format(amount.toExponential(99))}`;
}

function render(result, { format, pretty }) {
  if (format === "json") {
    const keys = pretty
      ? [
          "dailyRowCount",
          "latestDayCostDate",
          "latestDayCostUSD",
          "latestModelDate",
          "mode",
          "model",
          "models",
          "provider",
          "totalCostUSD",
        ]
      : undefined;
    return JSON.stringify(result, keys, pretty ? 2 : undefined);
  }
  const lines = [`Provider: ${result.provider}`];
  if (result.mode === "all") {
    lines.push(
      "Models:",
      ...result.models.map(({ model, totalCostUSD }) => `- ${model}: ${usd(totalCostUSD)}`),
    );
  } else {
    lines.push(`Current model: ${result.model}`);
    if (result.latestModelDate) {
      lines.push(`Latest model date: ${result.latestModelDate}`);
    }
    lines.push(`Total cost (rows): ${usd(result.totalCostUSD)}`);
    if (result.latestDayCostDate) {
      lines.push(`Latest day cost: ${usd(result.latestDayCostUSD)} (${result.latestDayCostDate})`);
    }
    lines.push(`Daily rows: ${result.dailyRowCount}`);
  }
  return lines.join("\n");
}

async function main() {
  let args;
  try {
    args = options();
  } catch (error) {
    console.error(error.message);
    return 2;
  }
  if (args.help) {
    console.log(help);
    return 0;
  }
  try {
    const parse = await reportParser();
    const result = summarize(load(args, parse), args);
    if (!result) {
      console.error(
        args.mode === "all"
          ? "No model breakdowns found in codexbar cost payload."
          : "No model data found in codexbar cost payload.",
      );
      return 2;
    }
    console.log(render(result, args));
    return 0;
  } catch (error) {
    console.error(error.message);
    return 1;
  }
}
process.exitCode = await main();

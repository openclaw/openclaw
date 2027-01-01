import { createWriteStream } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
} from "node:fs/promises";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { ZipWriter } from "@zip.js/zip.js/lib/zip-core-writer.js";
import {
  Composer,
  isAlias,
  isCollection,
  isMap,
  isPair,
  isScalar,
  isSeq,
  Parser,
  visit,
} from "yaml";

const allowedKeys = new Set([
  "name",
  "description",
  "version",
  "homepage",
  "license",
  "allowed-tools",
  "user-invocable",
  "disable-model-invocation",
  "command-dispatch",
  "command-tool",
  "command-arg-mode",
  "metadata",
]);
const excluded = new Set([".git", ".svn", ".hg", "__pycache__", "node_modules"]);

function decimalDigits(value) {
  return value.replace(/[\p{Nd}--[0-9]]/gv, (digit) => {
    const code = digit.codePointAt(0);
    let first = code;
    while (/\p{Nd}/u.test(String.fromCodePoint(first - 1))) {
      first--;
    }
    return String((code - first) % 10);
  });
}

const integerRadices = {
  2: [/^(?:0b)?([01]+)$/i, "0b"],
  8: [/^(?:0o)?([0-7]+)$/i, "0o"],
  10: [/^([0-9]{1,4300})$/, ""],
  16: [/^(?:0x)?([0-9a-f]+)$/i, "0x"],
};

function numericText(value) {
  return decimalDigits(value).replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
}

function integerPart(value, radix) {
  const text = numericText(value);
  const digits = text.replace(/^[+-]/, "");
  const [grammar, prefix] = integerRadices[radix];
  const match = grammar.exec(digits);
  if (!match) {
    throw new Error("Invalid !!int value");
  }
  return (text.startsWith("-") ? -1n : 1n) * BigInt(prefix + match[1]);
}

function resolveInteger(value) {
  const text = value.replaceAll("_", "");
  const body = text.replace(/^[+-]/, "");
  const sign = text.startsWith("-") ? -1n : 1n;
  if (body.startsWith("0b")) {
    return sign * integerPart(body.slice(2), 2);
  }
  if (body.startsWith("0x")) {
    return sign * integerPart(body.slice(2), 16);
  }
  if (body.startsWith("0")) {
    return sign * integerPart(body, 8);
  }
  return sign * body.split(":").reduce((sum, part) => sum * 60n + integerPart(part, 10), 0n);
}

function resolveBinary(value) {
  if (Buffer.byteLength(value) !== value.length) {
    throw new Error("Invalid !!binary character");
  }
  const encoded = value.replace(/[^A-Za-z0-9+/=]/g, "");
  const digits = encoded.replaceAll("=", "");
  const rest = digits.length % 4;
  if (rest === 1 || (rest !== 0 && !encoded.endsWith("=".repeat(4 - rest)))) {
    throw new Error("Invalid !!binary padding");
  }
  return Buffer.from(digits, "base64");
}

function explicitFloat(value) {
  const scalar = value.replaceAll("_", "").toLowerCase();
  const sign = scalar.startsWith("-") ? -1 : 1;
  const magnitude = scalar.replace(/^[+-]/, "");
  if (magnitude === ".inf") {
    return sign * Infinity;
  }
  if (magnitude === ".nan") {
    return Number.NaN;
  }
  return (
    sign *
    magnitude.split(":").reduce((sum, component) => {
      const part = numericText(component);
      if (/^[+-]?nan$/.test(part)) {
        return Number.NaN;
      }
      if (/^[+-]?inf(?:inity)?$/.test(part)) {
        return sum * 60 + (part.startsWith("-") ? -Infinity : Infinity);
      }
      if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/u.test(part)) {
        throw new Error("Invalid !!float value");
      }
      return sum * 60 + Number(part);
    }, 0)
  );
}

function resolveTimestamp(value) {
  const match =
    /^(\d{4})-(\d{1,2})-(\d{1,2})(?:(?:[Tt]|[ \t]+)(\d{1,2}):(\d{2}):(\d{2})(?:\.(\d*))?(?:[ \t]*(?:Z|([+-])(\d{1,2})(?::(\d{2}))?))?)?$/.exec(
      value,
    );
  if (!match) {
    throw new Error("Invalid !!timestamp value");
  }
  const [, year, month, day, hour, minute, second, fraction, sign, tzHour, tzMinute] = match;
  const date = new Date(0);
  date.setUTCFullYear(Number(year), Number(month) - 1, Number(day));
  const offset = Number(tzHour ?? 0) * 60 + Number(tzMinute ?? 0);
  if (
    Number(year) === 0 ||
    date.getUTCMonth() !== Number(month) - 1 ||
    date.getUTCDate() !== Number(day) ||
    Number(hour) > 23 ||
    Number(minute) > 59 ||
    Number(second) > 59 ||
    offset >= 24 * 60
  ) {
    throw new Error("Invalid !!timestamp value");
  }
  date.setUTCHours(
    Number(hour ?? 0),
    Number(minute ?? 0),
    Number(second ?? 0),
    Number((fraction ?? "").slice(0, 3).padEnd(3, "0")),
  );
  return new Date(date.getTime() - (sign === "-" ? -offset : offset) * 60_000);
}

function skillYamlTags(tags) {
  const resolved = tags.flatMap((tag) => {
    if (tag.tag === yamlTag("set")) {
      return { ...tag, resolve: undefined };
    }
    if (pairSequenceTags.has(tag.tag)) {
      return { ...tag, nodeClass: undefined, resolve: undefined };
    }
    if (tag.tag === "tag:yaml.org,2002:null") {
      return [tag, { ...tag, default: false }];
    }
    if (tag.tag === "tag:yaml.org,2002:binary") {
      return { ...tag, resolve: resolveBinary };
    }
    if (tag.tag === mergeTag) {
      return [
        { ...tag, default: true },
        { ...tag, default: false },
      ];
    }
    if (tag.tag === "tag:yaml.org,2002:bool") {
      if (!tag.test.test("yes")) {
        return { ...tag, test: /^(?:no|No|NO|false|False|FALSE|off|Off|OFF)$/ };
      }
      return [
        { ...tag, test: /^(?:yes|Yes|YES|true|True|TRUE|on|On|ON)$/ },
        {
          ...tag,
          default: false,
          resolve(value) {
            if (/^(?:yes|true|on)$/i.test(value)) {
              return true;
            }
            if (/^(?:no|false|off)$/i.test(value)) {
              return false;
            }
            throw new Error("Invalid !!bool value");
          },
        },
      ];
    }
    if (tag.tag === "tag:yaml.org,2002:float") {
      if (tag.format === "EXP") {
        return { ...tag, test: /^(?:[-+]?\d[\d_]*\.[\d_]*|\.\d[\d_]*)[eE][-+]\d+$/ };
      }
      if (!tag.format && tag.test.test("1.")) {
        return [
          { ...tag, test: /^(?:[-+]?\d[\d_]*\.[\d_]*|\.\d[\d_]*)$/ },
          { ...tag, default: false, resolve: explicitFloat },
        ];
      }
    }
    if (tag.tag === "tag:yaml.org,2002:int") {
      if (tag.format === "TIME") {
        return { ...tag, test: /^[-+]?[1-9][\d_]*(?::[0-5]?\d)+$/, resolve: resolveInteger };
      }
      if (!tag.format) {
        return [
          { ...tag, test: /^[-+]?(?:0|[1-9][\d_]*)$/, resolve: resolveInteger },
          { ...tag, default: false, resolve: resolveInteger },
        ];
      }
      return { ...tag, resolve: resolveInteger };
    }
    if (tag.tag === "tag:yaml.org,2002:timestamp") {
      return [
        {
          ...tag,
          test: /^(?:\d{4}-\d{2}-\d{2}|\d{4}-\d{1,2}-\d{1,2}(?:[Tt]|[ \t]+)\d{1,2}:\d{2}:\d{2}(?:\.\d*)?(?:[ \t]*(?:Z|[-+]\d{1,2}(?::\d{2})?))?)$/,
          resolve: resolveTimestamp,
        },
        { ...tag, default: false, resolve: resolveTimestamp },
      ];
    }
    return tag;
  });
  resolved.push({ tag: valueTag, default: false, resolve: (text) => text });
  return resolved;
}

const yamlTag = (name) => "tag:yaml.org,2002:" + name;
const mergeTag = yamlTag("merge");
const valueTag = yamlTag("value");
const pairSequenceTags = new Set(["pairs", "omap"].map(yamlTag));
const projectionTags = new Set(["str", "null", "bool", "int", "float", "binary"].map(yamlTag));

function valueKey(node) {
  return (
    node?.tag === valueTag ||
    (node?.source === "=" && (node.tag === "!" || (!node.tag && node.type === "PLAIN")))
  );
}

function projectionScalar(map, targets, strings, flattened) {
  const seen = new Set();
  let node = map;
  while (isMap(node) && !seen.has(node)) {
    seen.add(node);
    const field = (flattened.get(node)?.entries ?? node.items).find(({ key }) => {
      const target = targets.get(key) ?? key;
      return valueKey(target) && !strings.has(target);
    });
    if (field && field.value === null) {
      return undefined;
    }
    node = targets.get(field?.value) ?? field?.value;
  }
  if (!isScalar(node)) {
    throw new Error("Expected a scalar value in tagged mapping");
  }
  return node;
}

function isMergeKey(node) {
  return node?.tag === mergeTag || (typeof node?.value === "symbol" && Boolean(node.addToJSMap));
}

function constructedNodes(doc, targets, projected) {
  const live = new Set();
  const scalars = new Map();
  const strings = new Set();
  const pending = [];
  const flattened = new Map();
  function flattenMapping(map) {
    let view = flattened.get(map);
    if (view?.arity !== undefined) {
      return view;
    }
    if (!view) {
      view = { entries: map.items.slice() };
      flattened.set(map, view);
    }
    const merged = [];
    for (let index = 0; flattened.get(map) === view && index < view.entries.length;) {
      const pair = view.entries[index];
      const key = targets.get(pair.key) ?? pair.key;
      if (!isMergeKey(key)) {
        if (valueKey(key)) {
          strings.add(key);
          if (isMap(key)) {
            projected.add(key);
          }
        }
        index++;
        continue;
      }
      view.entries.splice(index, 1);
      const operand = targets.get(pair.value) ?? pair.value;
      if (isMap(operand)) {
        merged.push(flattenMapping(operand));
      } else if (isSeq(operand)) {
        const sources = operand.items.map((item) => {
          const source = targets.get(item) ?? item;
          if (!isMap(source)) {
            throw new Error("Merge requires a mapping");
          }
          return flattenMapping(source);
        });
        for (let i = sources.length - 1; i >= 0; i--) {
          merged.push(sources[i]);
        }
      } else {
        throw new Error("Merge requires a mapping or sequence of mappings");
      }
    }
    const own = flattened.get(map);
    if (!merged.length) {
      own.arity ??= Math.min(2, own.entries.length);
      return own;
    }
    const entries = new Set();
    const output = new Set();
    let arity = 0;
    for (const part of [...merged, own]) {
      arity = Math.min(2, arity + (part.arity ?? part.entries.length));
      for (const entry of part.entries) {
        entries.add(entry);
      }
      for (const entry of part.output ?? part.entries) {
        output.delete(entry);
        output.add(entry);
      }
    }
    const result = { entries: [...entries], output: [...output], arity };
    flattened.set(map, result);
    return result;
  }
  function construct(node) {
    if (isMergeKey(targets.get(node) ?? node)) {
      throw new Error("Merge tag requires a mapping key");
    }
    if (!node || live.has(node)) {
      return;
    }
    live.add(node);
    if (isAlias(node)) {
      return construct(targets.get(node));
    }
    if (valueKey(node) && !strings.has(node)) {
      throw new Error("Value tag requires a mapping key");
    }
    if (projected.has(node)) {
      const scalar = projectionScalar(node, targets, strings, flattened);
      const constructor = doc.schema.tags.find(
        (tag) => tag.tag === node.tag && !tag.collection && (!tag.default || !tag.test),
      );
      const value = constructor.resolve(scalar?.source ?? "");
      scalars.set(node, {
        value: isScalar(value) ? value.value : value,
        srcToken: scalar?.srcToken,
      });
    } else if (isCollection(node)) {
      pending.push(node);
    }
  }
  construct(doc.contents);
  for (const coll of pending) {
    if (isSeq(coll) && pairSequenceTags.has(coll.tag)) {
      for (const child of coll.items) {
        const item = targets.get(child) ?? child;
        const view = flattened.get(item);
        if (!isMap(item) || (view?.arity ?? item.items.length) !== 1) {
          throw new Error("Expected a single mapping entry in pairs or omap");
        }
        const [entry] = view?.entries ?? item.items;
        construct(entry.key);
        construct(entry.value);
      }
      continue;
    }
    if (isMap(coll)) {
      const view = flattenMapping(coll);
      for (const entry of view.entries) {
        const key = targets.get(entry.key) ?? entry.key;
        if (isCollection(key) && !projected.has(key)) {
          throw new Error("Unhashable mapping key");
        }
        construct(entry.key);
        construct(entry.value);
      }
      continue;
    }
    for (const child of coll.items) {
      if (isPair(child)) {
        construct(child.key);
        construct(child.value);
      } else {
        construct(child);
      }
    }
  }
  const mapping = flattened.get(doc.contents);
  if (!mapping || doc.contents.tag === yamlTag("set") || projected.has(doc.contents)) {
    return { live, fields: null };
  }
  function fieldScalar(item) {
    const node = targets.get(item) ?? item;
    return isScalar(node) ? node : scalars.get(node);
  }
  const fields = new Map();
  for (const entry of mapping.output ?? mapping.entries) {
    fields.set(fieldScalar(entry.key)?.value, fieldScalar(entry.value));
  }
  return { live, fields };
}

function constructFields(doc, source) {
  const anchors = new Map();
  const targets = new Map();
  const projected = new Set();
  const problems = [...doc.errors, ...doc.warnings];
  const tagOwners = new Map();
  const checkedKeyLengths = new Set();
  visit(doc, {
    Pair(_position, pair, parents) {
      const parent = parents.at(-1);
      if (!isMap(parent) || !pair.srcToken) {
        return;
      }
      const { start, key, sep } = pair.srcToken;
      const colon = sep?.find((token) => token.type === "map-value-ind");
      if (!colon || start.some((token) => token.type === "explicit-key-ind")) {
        return;
      }
      const first = start.find((token) => token.type === "anchor" || token.type === "tag") ?? key;
      if (!first) {
        if (parent.flow) {
          throw new Error("Missing key before flow mapping value");
        }
        return;
      }
      const width = colon.offset - first.offset;
      if (!parent.flow && width <= 1024) {
        return;
      }
      const span = source.slice(first.offset, colon.offset);
      if (span.includes("\n")) {
        throw new Error("Implicit mapping keys must fit on one line");
      }
      if (width > 1024) {
        if (width > 2048 || [...span].length > 1024) {
          throw new Error("Implicit mapping key is too long");
        }
        checkedKeyLengths.add(parent.flow ? colon.offset : pair.key.range[0]);
      }
    },
    Node(position, node, parents) {
      if (problems.length) {
        if (node.tag) {
          const parent = parents.at(-1);
          const props = isSeq(parent)
            ? parent.srcToken.items[position].start
            : parent.srcToken?.[position === "key" ? "start" : "sep"];
          const tag = props?.find((token) => token.type === "tag");
          if (tag) {
            tagOwners.set(tag.offset, node);
          }
        } else if (isScalar(node)) {
          tagOwners.set(node.range[0], node);
        }
      }
      if (node.anchor) {
        if (anchors.has(node.anchor)) {
          throw new Error("Duplicate anchor: " + node.anchor);
        }
        anchors.set(node.anchor, node);
      }
      if (isAlias(node)) {
        if (!anchors.has(node.source)) {
          throw new Error("Unresolved alias: " + node.source);
        }
        targets.set(node, anchors.get(node.source));
      } else if (isMap(node) && projectionTags.has(node.tag)) {
        projected.add(node);
      }
    },
  });
  const { live, fields } = constructedNodes(doc, targets, projected);
  for (const problem of problems) {
    const offset = problem.pos[0];
    if (problem.code === "KEY_OVER_1024_CHARS" && checkedKeyLengths.has(offset)) {
      continue;
    }
    if (
      problem.code === "MISSING_CHAR" &&
      source[offset] === "#" &&
      "'\"]}".includes(source[offset - 1])
    ) {
      continue;
    }
    const tagProblem =
      problem.code === "TAG_RESOLVE_FAILED" || problem.code === "BAD_COLLECTION_TYPE";
    if (tagProblem) {
      const owner = tagOwners.get(problem.pos[0]);
      if (owner && (!live.has(owner) || projected.has(owner))) {
        continue;
      }
    }
    if (tagProblem || doc.errors.includes(problem)) {
      const before = source.slice(0, problem.pos[0]);
      throw new Error(
        problem.message +
          " at line " +
          before.split("\n").length +
          ", column " +
          (before.length - before.lastIndexOf("\n")),
      );
    }
  }
  return fields;
}

function isSkillWhitespace(char) {
  return /\p{White_Space}/u.test(char) || (char >= "\x1c" && char <= "\x1f");
}

function stripWhitespace(text, endOnly = false) {
  let start = 0;
  let end = text.length;
  while (end > 0 && isSkillWhitespace(text[end - 1])) {
    end--;
  }
  if (!endOnly) {
    while (start < end && isSkillWhitespace(text[start])) {
      start++;
    }
  }
  return text.slice(start, end);
}

function requiredText(fields, key, label) {
  if (!fields.has(key)) {
    throw new Error("Missing '" + key + "' in frontmatter");
  }
  const value = fields.get(key)?.value;
  if (typeof value !== "string") {
    throw new Error(label + " must be a string");
  }
  const normalized = stripWhitespace(value);
  if (!normalized) {
    throw new Error(label + " must not be empty");
  }
  return normalized;
}

function descriptionLength(text, token) {
  if (token?.type !== "double-quoted-scalar") {
    return [...text].length;
  }
  const literalPairs = token.source.length - [...token.source].length;
  let count = text.length - literalPairs;
  for (const [, hex] of token.source.matchAll(/\\\\|\\U([0-9a-fA-F]{8})/gu)) {
    if (hex && Number.parseInt(hex, 16) > 0xffff) {
      count--;
    }
  }
  return count;
}

async function validate(directory) {
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(
      await readFile(path.join(directory, "SKILL.md")),
    );
  } catch (error) {
    throw new Error(
      error.code === "ENOENT" ? "SKILL.md not found" : "Could not read SKILL.md: " + error.message,
      { cause: error },
    );
  }
  for (const separator of ["\x1c", "\x1d", "\x1e"]) {
    text = text.replaceAll(separator, "\n");
  }
  const lines = text.split(/\r\n|[\n\r\v\f\x85\u2028\u2029]/u);
  const end = lines.findIndex((line, index) => index > 0 && stripWhitespace(line, true) === "---");
  if (stripWhitespace(lines[0]) !== "---" || end === -1) {
    throw new Error("Invalid frontmatter format");
  }
  const source = lines.slice(1, end).join("\n");
  const composer = new Composer({
    schema: "yaml-1.1",
    customTags: skillYamlTags,
    uniqueKeys: false,
    keepSourceTokens: true,
  });
  const documents = composer.compose(Parser.parsePyYaml(source), true, source.length);
  let fields;
  try {
    const doc = documents.next().value;
    if (!documents.next().done) {
      throw new Error("Multiple documents");
    }
    fields = constructFields(doc, source);
  } catch (error) {
    throw new Error("Invalid YAML in frontmatter: " + error.message, { cause: error });
  }
  if (!(fields instanceof Map)) {
    throw new Error("Frontmatter must be a YAML dictionary");
  }
  const unknown = [...fields.keys()].filter((key) => !allowedKeys.has(key));
  if (unknown.length) {
    throw new Error(
      "Unexpected key(s) in SKILL.md frontmatter: " +
        unknown.map(String).toSorted().join(", ") +
        ". Allowed properties are: " +
        [...allowedKeys].toSorted().join(", "),
    );
  }
  const name = requiredText(fields, "name", "Name");
  const description = requiredText(fields, "description", "Description");
  if (!/^[a-z0-9-]+$/.test(name)) {
    throw new Error(
      "Name '" + name + "' should be hyphen-case (lowercase letters, digits, and hyphens only)",
    );
  }
  if (name.startsWith("-") || name.endsWith("-") || name.includes("--")) {
    throw new Error(
      "Name '" + name + "' cannot start/end with hyphen or contain consecutive hyphens",
    );
  }
  if (name.length > 64) {
    throw new Error("Name is too long (" + name.length + " characters). Maximum is 64 characters.");
  }
  if (/[<>]/.test(description)) {
    throw new Error("Description cannot contain angle brackets (< or >)");
  }
  const count = descriptionLength(description, fields.get("description").srcToken);
  if (count > 1024) {
    throw new Error(
      "Description is too long (" + count + " characters). Maximum is 1024 characters.",
    );
  }
}

async function lstatIfPresent(file) {
  try {
    return await lstat(file);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

async function outputTarget(file, base = process.cwd(), links = new Set()) {
  const { root } = path.parse(file);
  const parts = file.slice(root.length).split(process.platform === "win32" ? /[\\/]+/ : /\/+/);
  let current = path.resolve(base, root);
  for (const part of parts) {
    if (!part) {
      continue;
    }
    const next = path.join(current, part);
    const info = await lstatIfPresent(next);
    if (info?.isSymbolicLink()) {
      if (links.has(next)) {
        throw new Error("Symlink cycle: " + next);
      }
      links.add(next);
      current = await outputTarget(await readlink(next), current, links);
      links.delete(next);
    } else {
      current = next;
    }
  }
  return current;
}

async function listFiles(root, staging, target) {
  const pending = [root];
  const files = [];
  while (pending.length) {
    const directory = pending.pop();
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (excluded.has(entry.name) || file === staging || file === target) {
        continue;
      }
      if (entry.isSymbolicLink()) {
        console.log("[WARN] Skipping symlink: " + file);
      } else if (entry.isDirectory()) {
        pending.push(file);
      } else if (entry.isFile()) {
        const name =
          path.basename(root) + "/" + path.relative(root, file).split(path.sep).join("/");
        files.push({ file, name, order: Buffer.from(name) });
      }
    }
  }
  return files.toSorted((a, b) => Buffer.compare(a.order, b.order));
}

function archiveDate(date) {
  if (date.getFullYear() < 1980) {
    return new Date(1980, 0, 1);
  }
  if (date.getFullYear() > 2107) {
    return new Date(2107, 11, 31, 23, 59, 58);
  }
  return new Date(date.getTime() - date.getMilliseconds() - 1000 * (date.getSeconds() % 2));
}

async function writeArchive(root, staging, target, archive, previous) {
  const entries = await listFiles(root, staging, target);
  const sink = createWriteStream(archive, { flags: "wx" });
  const closed = finished(sink);
  closed.catch(() => {});
  try {
    const zip = new ZipWriter(Writable.toWeb(sink), {
      useWebWorkers: false,
      bufferedWrite: false,
      dataDescriptor: true,
      extendedTimestamp: false,
      level: 6,
    });
    for (const entry of entries) {
      const before = await lstat(entry.file);
      if (
        previous &&
        before.dev === previous.dev &&
        before.ino === previous.ino &&
        entry.file.normalize().toLowerCase() === target.normalize().toLowerCase()
      ) {
        continue;
      }
      if (before.isSymbolicLink()) {
        console.log("[WARN] Skipping symlink: " + entry.file);
        continue;
      }
      if (!before.isFile()) {
        throw new Error("Skill file changed during packaging: " + entry.file);
      }
      const resolved = await realpath(entry.file);
      const relative = path.relative(root, resolved);
      if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
        throw new Error("File escapes skill root: " + entry.file);
      }
      const input = await open(resolved, "r");
      try {
        const info = await input.stat();
        if (!info.isFile() || info.dev !== before.dev || info.ino !== before.ino) {
          throw new Error("Skill file changed during packaging: " + entry.file);
        }
        const stream = Readable.toWeb(input.createReadStream({ autoClose: false }));
        await zip.add(entry.name, stream, {
          uncompressedSize: info.size,
          lastModDate: archiveDate(info.mtime),
          externalFileAttributes: ((info.mode & 0xffff) << 16) >>> 0,
          msDosCompatible: process.platform === "win32",
        });
      } finally {
        await input.close();
      }
      console.log("  Added: " + entry.name);
    }
    await zip.close();
    await closed;
  } finally {
    sink.destroy();
    await closed.catch(() => {});
  }
}

async function packageSkill(directory, destination) {
  const root = await realpath(directory);
  if ((await lstat(path.join(root, "SKILL.md"))).isSymbolicLink()) {
    throw new Error("SKILL.md is a symlink; replace it with a regular file before packaging.");
  }
  await validate(root);
  const output = await outputTarget(destination);
  if (!(await lstatIfPresent(output))) {
    await mkdir(output, { recursive: true });
  }
  const name = path.basename(root) + ".skill";
  const file = path.join(await realpath(output), name);
  const target = await outputTarget(name, path.dirname(file));
  const staging = await mkdtemp(path.join(path.dirname(target), ".skill-"));
  try {
    const archive = path.join(staging, path.basename(file));
    const previous = await lstatIfPresent(target);
    await writeArchive(root, staging, target, archive, previous);
    if (previous) {
      await chmod(archive, previous.mode & 0o7777);
    }
    await rename(archive, target);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  console.log("[OK] Successfully packaged skill to: " + file);
}

const [action, directory, destination, ...extra] = process.argv.slice(2);
try {
  if (action === "validate" && directory && destination === undefined) {
    await validate(directory);
    console.log("Skill is valid!");
  } else if (action === "package" && directory && extra.length === 0) {
    await packageSkill(directory, destination ?? process.cwd());
  } else {
    throw new Error(
      'Usage: node "<skill-base>/scripts/skill-creator.mjs" validate <skill-directory>\n' +
        '       node "<skill-base>/scripts/skill-creator.mjs" package <skill-directory> [output-directory]\n' +
        "Use the skill's base directory. With Bun, replace node with bun.",
    );
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

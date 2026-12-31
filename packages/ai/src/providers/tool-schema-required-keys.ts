import { jsonSchemaValuesEqual } from "@openclaw/normalization-core/json-schema";
import { createJsonSchemaValidator } from "@openclaw/normalization-core/json-schema-validator";
import { isRecord as isSchemaRecord } from "@openclaw/normalization-core/record-coerce";
import { filterStringEntries } from "@openclaw/normalization-core/string-normalization";

type KeyMatch = boolean | undefined;
type KeySelection = {
  present: Set<string>;
  absent: Set<string>;
  size: number;
  hasUnnamedKeys: KeyMatch;
};
type KeyRule = (keys: KeySelection) => KeyMatch;

const MAX_SPLITS_PER_FIELD = 8;
const literalNamePattern = /^\^([\p{L}\p{N}_ -]*)\$$/u;
const simpleNamePattern = /^\^?(?:[\p{L}\p{N}_ -]*|\((?:\?:)?[\p{L}\p{N}_ |-]+\)|\.\*)\$?$/u;
const anchoredClassPattern =
  /^\^[\p{L}\p{N}_ -]*(?:\\[dws]|\[(?:(?:a-z|A-Z|0-9)|[\w ])+\])[?*+]?\$?$/u;
const unresolvedObjectKeywords = ["$ref", "$recursiveRef", "$dynamicRef", "unevaluatedProperties"];

function invertKeyMatch(result: KeyMatch) {
  return result === undefined ? undefined : !result;
}

function combineKeyRules(keyword: "allOf" | "anyOf" | "oneOf", rules: KeyRule[]): KeyRule {
  return (keys) => {
    let uncertain = false;
    let matches = 0;
    for (const rule of rules) {
      const result = rule(keys);
      if (result === undefined) {
        uncertain = true;
      } else if (keyword === "allOf" && !result) {
        return false;
      } else if (keyword === "anyOf" && result) {
        return true;
      } else if (keyword === "oneOf" && result) {
        matches++;
        if (matches > 1) {
          return false;
        }
      }
    }
    return uncertain ? undefined : keyword === "allOf" || matches === 1;
  };
}

function keyPresent({ present, absent }: KeySelection, name: string): KeyMatch {
  return present.has(name) ? true : absent.has(name) ? false : undefined;
}

function isUnrestricted(rule: unknown) {
  return rule === true || (isSchemaRecord(rule) && Object.keys(rule).length === 0);
}

function disjointTypes(left: unknown, right: unknown) {
  if (!isSchemaRecord(left) || !isSchemaRecord(right)) {
    return false;
  }
  function types(value: unknown) {
    return filterStringEntries(Array.isArray(value) ? value : [value]).map((type) =>
      type === "integer" ? "number" : type,
    );
  }
  const a = types(left.type);
  const b = types(right.type);
  return a.length > 0 && b.length > 0 && !a.some((type) => b.includes(type));
}

function checkKnownValue(schema: Record<string, unknown>) {
  let validator: ReturnType<typeof createJsonSchemaValidator> | undefined;
  const results = new Map<unknown, KeyMatch>();
  return (value: unknown): KeyMatch => {
    if (!results.has(value)) {
      try {
        validator ??= createJsonSchemaValidator(schema);
        results.set(value, validator.check(value));
      } catch {
        results.set(value, undefined);
      }
    }
    return results.get(value);
  };
}

function findCommonKeys(
  required: Set<string>,
  fields: string[],
  sizes: Set<number>,
  matches: KeyRule,
) {
  const optional = fields.filter((name) => !required.has(name));
  const present = new Set(required);
  const absent = new Set<string>();
  function evaluate(): KeyMatch {
    const capacity = fields.length - absent.size;
    let result: KeyMatch = false;
    for (const size of [present.size, present.size + 1, ...sizes]) {
      if (size < present.size) {
        continue;
      }
      const hasUnnamedKeys = size > capacity ? true : size === present.size ? false : undefined;
      const status = matches({ present, absent, size, hasUnnamedKeys });
      if (status === true) {
        return true;
      }
      if (status === undefined) {
        result = undefined;
      }
    }
    return result;
  }

  const path: string[] = [];
  let remaining = optional.length * MAX_SPLITS_PER_FIELD;
  let common: Set<string> | undefined;
  for (;;) {
    const canReduce = !common || [...common].some((key) => !present.has(key));
    const status = canReduce && evaluate();
    const next = optional[path.length];
    if (status === undefined && next !== undefined && remaining > 0) {
      remaining--;
      path.push(next);
      absent.add(next);
      continue;
    }
    if (status !== false) {
      common = common ? new Set([...common].filter((key) => present.has(key))) : new Set(present);
      if (common.size === required.size) {
        return common;
      }
    }
    let name = path.pop();
    while (name !== undefined && present.delete(name)) {
      name = path.pop();
    }
    if (name === undefined) {
      return common;
    }
    absent.delete(name);
    present.add(name);
    path.push(name);
  }
}

export function requiredObjectKeys(root: Record<string, unknown>): Set<string> {
  const names = new Set<string>();
  const mentions = new Map<string, number>();
  const sizes = new Set<number>();
  const declared = isSchemaRecord(root.properties) ? root.properties : {};
  const validPreset = checkKnownValue(root);

  function prioritize(name: string) {
    names.add(name);
    mentions.set(name, (mentions.get(name) ?? 0) + 1);
  }

  function literalRule(values: unknown[]): KeyRule {
    const presets = values.filter(isSchemaRecord).map((object) => {
      const fields = Object.keys(object);
      for (const name of fields) {
        names.add(name);
      }
      return { object, fields };
    });
    return (keys) => {
      if (keys.hasUnnamedKeys) {
        return false;
      }
      if (!keys.size) {
        return presets.some(({ fields }) => fields.length === 0);
      }
      for (const { object, fields } of presets) {
        if (
          !fields.length ||
          [...keys.present].some((name) => !Object.hasOwn(object, name)) ||
          fields.some((name) => keys.absent.has(name))
        ) {
          continue;
        }
        if (validPreset(object) !== false) {
          return undefined;
        }
      }
      return false;
    };
  }

  function matchesRootProperty(name: string, rule: unknown): KeyMatch {
    if (rule === false) {
      return false;
    }
    if (isUnrestricted(rule)) {
      return true;
    }
    if (!Object.hasOwn(declared, name)) {
      return undefined;
    }
    const original = declared[name];
    if (original === rule || jsonSchemaValuesEqual(original, rule)) {
      return true;
    }
    return disjointTypes(original, rule) ? false : undefined;
  }

  function propertyRules(schema: Record<string, unknown>, checks: KeyRule[]) {
    const props = isSchemaRecord(schema.properties) ? schema.properties : {};
    for (const [name, rule] of Object.entries(props)) {
      names.add(name);
      const status = matchesRootProperty(name, rule);
      if (status === false) {
        prioritize(name);
        checks.push((keys) => invertKeyMatch(keyPresent(keys, name)));
      } else if (status === undefined) {
        checks.push(({ absent }) => (absent.has(name) ? true : undefined));
      }
    }
    const nameRule = schema.propertyNames;
    if (nameRule === false) {
      checks.push(({ size }) => size === 0);
    }
    const checkName =
      isSchemaRecord(nameRule) && !isUnrestricted(nameRule) ? checkKnownValue(nameRule) : undefined;
    const allowedNames = isSchemaRecord(nameRule)
      ? "const" in nameRule
        ? [nameRule.const]
        : nameRule.enum
      : undefined;
    for (const name of filterStringEntries(allowedNames)) {
      names.add(name);
    }
    const extra = schema.additionalProperties;
    const rules = isSchemaRecord(schema.patternProperties)
      ? Object.entries(schema.patternProperties)
      : [];
    if (!checkName && !rules.length && (extra === undefined || isUnrestricted(extra))) {
      return;
    }
    const patterns = rules.map(([pattern, rule]) => {
      const name = literalNamePattern.exec(pattern)?.[1];
      if (name !== undefined) {
        names.add(name);
      }
      const matcher =
        simpleNamePattern.test(pattern) || anchoredClassPattern.test(pattern)
          ? new RegExp(pattern, "u")
          : undefined;
      if (matcher && rule === false) {
        for (const key of Object.keys(declared)) {
          if (matcher.test(key)) {
            prioritize(key);
          }
        }
      }
      return { rule, matcher, dynamic: name === undefined };
    });
    const closed =
      Array.isArray(allowedNames) ||
      (extra === false && !patterns.some((p) => p.dynamic && p.rule !== false)) ||
      rules.some(([pattern, rule]) => rule === false && (pattern === "" || pattern === ".*"));
    const unknownExtra =
      checkName !== undefined ||
      (extra !== undefined && !isUnrestricted(extra)) ||
      patterns.some((p) => p.dynamic);
    function matchName(name: string): KeyMatch {
      let covered = Object.hasOwn(props, name);
      let status = checkName ? checkName(name) : true;
      if (status === false) {
        return false;
      }
      for (const { rule, matcher } of patterns) {
        if (!matcher) {
          covered = true;
          status = undefined;
        } else if (matcher.test(name)) {
          covered = true;
          const match = matchesRootProperty(name, rule);
          if (match === false) {
            return false;
          }
          if (match === undefined) {
            status = undefined;
          }
        }
      }
      if (!covered && extra !== undefined) {
        const match = matchesRootProperty(name, extra);
        if (match !== true) {
          return match;
        }
      }
      return status;
    }
    checks.push((keys) => {
      if (keys.hasUnnamedKeys && closed) {
        return false;
      }
      let uncertain = keys.hasUnnamedKeys === undefined || (keys.hasUnnamedKeys && unknownExtra);
      for (const name of keys.present) {
        const status = matchName(name);
        if (status === false) {
          return false;
        }
        uncertain ||= status === undefined;
      }
      return uncertain ? undefined : true;
    });
  }

  function build(schema: unknown): KeyRule {
    if (!isSchemaRecord(schema)) {
      return () => schema === true;
    }
    const { type, minProperties: min, maxProperties: max } = schema;
    if (
      type !== undefined &&
      type !== "object" &&
      !(Array.isArray(type) && type.includes("object"))
    ) {
      return () => false;
    }
    const checks: KeyRule[] = [];
    if (unresolvedObjectKeywords.some((key) => key in schema)) {
      checks.push(() => undefined);
    }
    for (const name of filterStringEntries(schema.required)) {
      prioritize(name);
      checks.push((keys) => keyPresent(keys, name));
    }
    if (typeof min === "number" && min > 0) {
      sizes.add(min);
      checks.push(({ size }) => size >= min);
    }
    if (typeof max === "number") {
      sizes.add(max + 1);
      checks.push(({ size }) => size <= max);
    }
    propertyRules(schema, checks);
    if ("const" in schema) {
      checks.push(literalRule([schema.const]));
    }
    if (Array.isArray(schema.enum)) {
      checks.push(literalRule(schema.enum));
    }
    for (const keyword of ["allOf", "anyOf", "oneOf"] as const) {
      const variants = schema[keyword];
      if (Array.isArray(variants)) {
        checks.push(combineKeyRules(keyword, variants.map(build)));
      }
    }
    for (const dependencies of [
      schema.dependencies,
      schema.dependentRequired,
      schema.dependentSchemas,
    ]) {
      if (!isSchemaRecord(dependencies)) {
        continue;
      }
      for (const [name, dependency] of Object.entries(dependencies)) {
        const condition = Array.isArray(dependency) ? { required: dependency } : dependency;
        checks.push(build({ anyOf: [{ not: { required: [name] } }, condition] }));
      }
    }
    if ("if" in schema) {
      const condition = build(schema.if);
      const yes = build(schema.then ?? true);
      const no = build(schema.else ?? true);
      checks.push((keys) => {
        const test = condition(keys);
        if (test !== undefined) {
          return (test ? yes : no)(keys);
        }
        const first = yes(keys);
        return first === no(keys) ? first : undefined;
      });
    }
    if ("not" in schema) {
      const rule = build(schema.not);
      checks.push((keys) => invertKeyMatch(rule(keys)));
    }
    return combineKeyRules("allOf", checks);
  }

  const matches = build(root);
  const fields = [...names].toSorted(
    (a, b) => (mentions.get(b) ?? 0) - (mentions.get(a) ?? 0) || (a < b ? -1 : a > b ? 1 : 0),
  );
  const required = new Set(filterStringEntries(root.required));
  const common = findCommonKeys(required, fields, sizes, matches);
  if (!common && Array.isArray(root.oneOf) && !Array.isArray(root.anyOf)) {
    const { oneOf, ...other } = root;
    return requiredObjectKeys({ ...other, anyOf: oneOf });
  }
  return common ?? required;
}

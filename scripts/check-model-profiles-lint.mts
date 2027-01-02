import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse } from "@babel/parser";
import traverse, { type NodePath, type Scope } from "@babel/traverse";
import { getBindingIdentifiers, traverseFast, type CallExpression, type Node } from "@babel/types";
import { parse as parseYaml } from "yaml";
import { isDirectRunUrl } from "./lib/direct-run.mjs";
import { intersectProfileScopes } from "./lib/model-profile-scope.mjs";
import {
  compareRatchetCounts,
  listRatchetRenames,
  loadRatchetReference,
  loadRatchetSnapshot,
  loadRatchetSources,
  parseRatchetArgs,
  parseRatchetCounts,
  reportRatchetFailures,
  resolveRatchetBase,
  type RatchetCountDelta,
} from "./lib/shrink-ratchet.mts";

const baselinePath = "config/model-profiles-lint-baseline.txt";
const fixes = {
  "no-self-blob-url":
    "Do NOT cite OpenClaw Git commits or blob URLs in metadata.sources. Remove self-blob links from the entire profile, including comments. git log already tracks code provenance; these citations bloat runtime bundles. Omit metadata.sources for OpenClaw-owned defaults or cite only an external primary model card or benchmark URL. Use the URL itself for external pins, not a 40-hex revision field.",
  "no-empty-profile-spec":
    "Empty shell profiles are forbidden. Bind models directly to their owning family profile until there is a concrete, verified behavioral override.",
  "no-scalar-leaf-wrapper":
    "Do NOT wrap a single scalar constant in a new leaf YAML. Put the behavioral lever on the owning family profile and read it from the resolved runtime modelProfile.",
  "no-sources-in-generated-runtime":
    "Strip metadata.sources in scripts/generate-model-profile-base.mjs before serializing runtime *.generated.ts modules. Regenerate them; do not edit generated files.",
  "no-tautological-profile-mirror-test":
    "Schema, bindings, and generated code freshness are checked globally. Test observable runtime/wire behavior (request payload, precedence, tool schema, cache prefix or fallback) instead of mirroring YAML literals.",
  "profile-leaf-count-ratchet":
    "Consolidate into the provider's family profile instead of minting another leaf YAML. Use demand-driven layering: family -> gen/route -> rare model delta only when real data diverges. The first chat family also requires a separate maintainer policy change before adding profiles; neither --prune nor editing this baseline can grant allowances.",
};

type Rule = keyof typeof fixes;
const blob = /github\.com\/openclaw\/openclaw\/blob\//giu;
const inputs = [
  "*model-profiles/*.yml",
  "*profile*.generated.ts",
  "*profile*.test.ts",
  "*model-profiles/*.test.ts",
];

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fields(value: unknown): number {
  if (!record(value)) {
    return value == null || (Array.isArray(value) && !value.length) ? 0 : 1;
  }
  return Object.entries(value).reduce(
    (sum, [key, field]) => sum + (key === "extends" || key === "schemaVersion" ? 0 : fields(field)),
    0,
  );
}

function isLiteralData(node: Node): boolean {
  switch (node.type) {
    case "ArrayExpression":
      return node.elements.every((element) => element !== null && isLiteralData(element));
    case "ObjectExpression":
      return node.properties.every(
        (property) =>
          property.type === "ObjectProperty" && !property.computed && isLiteralData(property.value),
      );
    case "SpreadElement":
      return isLiteralData(node.argument);
    case "TSAsExpression":
    case "TSSatisfiesExpression":
      return isLiteralData(node.expression);
    case "TemplateLiteral":
      return node.expressions.length === 0;
    case "StringLiteral":
    case "BooleanLiteral":
    case "NumericLiteral":
    case "NullLiteral":
      return true;
    default:
      return false;
  }
}

function copyExports(source: string) {
  const copies = new Map<string, number[]>();
  const ast = parse(source, { sourceType: "module", plugins: ["typescript"] });
  const scopes = new Map<Node, Scope>();
  traverse(ast, {
    Function({ node, scope }) {
      scopes.set(node, scope);
    },
  });
  function inspect(name: string, fn: Node) {
    if (
      fn.type !== "FunctionDeclaration" &&
      fn.type !== "ArrowFunctionExpression" &&
      fn.type !== "FunctionExpression"
    ) {
      return;
    }
    const scope = scopes.get(fn);
    const params = new Map<string, number[]>();
    const used = new Set<number>();
    function bind(pattern: Node, indices: number[]) {
      for (const key of Object.keys(getBindingIdentifiers(pattern))) {
        params.set(key, indices);
      }
      traverseFast(pattern, (part) => {
        if (part.type === "AssignmentPattern") {
          for (const key of Object.keys(getBindingIdentifiers(part.left))) {
            params.delete(key);
          }
        }
      });
    }
    fn.params.forEach((param, index) => bind(param, [index]));
    function copied(value: Node): boolean {
      switch (value.type) {
        case "Identifier": {
          const indices = params.get(value.name);
          if (!indices) {
            return false;
          }
          for (const index of indices) {
            used.add(index);
          }
          return true;
        }
        case "MemberExpression":
        case "OptionalMemberExpression":
          return (
            copied(value.object) &&
            (!value.computed || isLiteralData(value.property) || copied(value.property))
          );
        case "TSAsExpression":
        case "TSSatisfiesExpression":
          return copied(value.expression);
        case "SpreadElement":
          return copied(value.argument);
        case "ObjectExpression":
          return (
            value.properties.length > 0 &&
            value.properties.every((p) =>
              p.type === "ObjectProperty"
                ? (!p.computed || isLiteralData(p.key) || copied(p.key)) && copied(p.value)
                : copied(p),
            )
          );
        case "ArrayExpression":
          return value.elements.length > 0 && value.elements.every((item) => item && copied(item));
        case "CallExpression": {
          const { callee, arguments: args } = value;
          if (
            callee.type === "Identifier" &&
            callee.name === "structuredClone" &&
            !scope?.getBinding(callee.name)
          ) {
            return Boolean(args[0] && copied(args[0]));
          }
          if (
            callee.type !== "MemberExpression" ||
            callee.object.type !== "Identifier" ||
            callee.object.name !== "Object" ||
            scope?.getBinding("Object")
          ) {
            return false;
          }
          const method =
            !callee.computed && callee.property.type === "Identifier"
              ? callee.property.name
              : callee.property.type === "StringLiteral"
                ? callee.property.value
                : undefined;
          if (method === "freeze" || method === "seal") {
            return Boolean(args[0] && copied(args[0]));
          }
          return (
            method === "assign" &&
            args.some(copied) &&
            args.every(
              (arg) => (arg.type === "ObjectExpression" && !arg.properties.length) || copied(arg),
            )
          );
        }
        default:
          return false;
      }
    }
    const body = fn.body;
    let result: Node | null | undefined = body;
    if (body.type === "BlockStatement") {
      const last = body.body.at(-1);
      if (last?.type !== "ReturnStatement") {
        return;
      }
      for (const statement of body.body.slice(0, -1)) {
        if (statement.type !== "VariableDeclaration" || statement.kind !== "const") {
          return;
        }
        for (const declaration of statement.declarations) {
          used.clear();
          if (declaration.init && copied(declaration.init)) {
            bind(declaration.id, [...used]);
          }
        }
      }
      result = last.argument;
    }
    used.clear();
    if (result && copied(result)) {
      copies.set(name, [...used]);
    }
  }
  for (const statement of ast.program.body) {
    if (statement.type === "ExportDefaultDeclaration") {
      inspect("default", statement.declaration);
    } else if (statement.type === "ExportNamedDeclaration") {
      const declaration = statement.declaration;
      if (declaration?.type === "FunctionDeclaration" && declaration.id) {
        inspect(declaration.id.name, declaration);
      } else if (declaration?.type === "VariableDeclaration") {
        for (const item of declaration.declarations) {
          if (item.id.type === "Identifier" && item.init) {
            inspect(item.id.name, item.init);
          }
        }
      }
    }
  }
  return copies;
}

type ReadCopies = (file: string, specifier: string) => ReturnType<typeof copyExports> | undefined;

function mirrorTests(file: string, source: string, readCopies: ReadCopies) {
  if (
    !/model-profile|agentprofile|modelProfile|\.ya?ml|["'`]openclaw:[\w.-]+["'`]/iu.test(
      file + source,
    )
  ) {
    return 0;
  }
  let count = 0;
  const text = (node: Node) => source.slice(node.start ?? 0, node.end ?? 0);
  const ast = parse(source, { sourceType: "module", plugins: ["typescript"] });
  const parsesProfile = (name: string, call: Node) =>
    /^(?:\w+\.)?(?:parse\w*Yaml\w*|yaml\.parse)$/iu.test(name) ||
    (/readFile/u.test(name) &&
      /model-profiles?\b/iu.test(text(call)) &&
      /\.ya?ml/u.test(text(call))) ||
    (name === "parse" && /from ["']yaml["']/u.test(source));
  function keyOf(key: Node, computed: boolean) {
    if (!computed && key.type === "Identifier") {
      return key.name;
    }
    return key.type === "StringLiteral" || key.type === "NumericLiteral"
      ? String(key.value)
      : undefined;
  }
  function bindingKeys(pattern: Node, target: Node): string[] | undefined {
    if (pattern === target) {
      return [];
    }
    if (pattern.type === "AssignmentPattern") {
      return bindingKeys(pattern.left, target);
    }
    if (pattern.type === "ObjectPattern") {
      for (const prop of pattern.properties) {
        if (prop.type === "ObjectProperty") {
          const key = keyOf(prop.key, prop.computed);
          const nested = bindingKeys(prop.value, target);
          if (key !== undefined && nested) {
            return [key, ...nested];
          }
        }
      }
    } else if (pattern.type === "ArrayPattern") {
      for (const [index, item] of pattern.elements.entries()) {
        const nested = item && bindingKeys(item, target);
        if (nested) {
          return [String(index), ...nested];
        }
      }
    }
    return undefined;
  }
  function accessOf(value: Node, scope: Scope) {
    const keys: string[] = [];
    let known = true;
    let origin = value;
    let current = scope;
    const seen = new Set<Node>();
    while (!seen.has(origin)) {
      seen.add(origin);
      if (origin.type === "MemberExpression" || origin.type === "OptionalMemberExpression") {
        const key = keyOf(origin.property, origin.computed);
        if (key === undefined) {
          known = false;
        } else {
          keys.unshift(key);
        }
        origin = origin.object;
      } else if (origin.type === "AwaitExpression") {
        origin = origin.argument;
      } else if (
        origin.type === "TSAsExpression" ||
        origin.type === "TSNonNullExpression" ||
        origin.type === "TSSatisfiesExpression"
      ) {
        origin = origin.expression;
      } else if (origin.type === "Identifier") {
        const binding = current.getBinding(origin.name);
        if (!binding?.constant || !binding.path.isVariableDeclarator() || !binding.path.node.init) {
          break;
        }
        const pathKeys = bindingKeys(binding.path.node.id, binding.identifier);
        if (!pathKeys) {
          break;
        }
        keys.unshift(...pathKeys);
        current = binding.path.scope;
        origin = binding.path.node.init;
      } else if (
        origin.type === "CallExpression" &&
        text(origin.callee) === "Object.freeze" &&
        origin.arguments[0]
      ) {
        origin = origin.arguments[0];
      } else {
        break;
      }
    }
    return { origin, member: known && keys.length ? JSON.stringify(keys) : undefined };
  }
  function originOf(value: Node, scope: Scope) {
    return accessOf(value, scope).origin;
  }
  type Write = { owner: Node; position: number; scope: Scope; value?: Node; member?: string };
  const writes = new Map<Node, Write[]>();
  function recordWrite(origin: Node, scope: Scope, node: Node, value?: Node, member?: string) {
    const fn = scope.getFunctionParent()?.path;
    const registration = fn?.parentPath;
    const setup =
      registration?.isCallExpression() &&
      /^(?:beforeEach|beforeAll)$/u.test(text(registration.node.callee));
    const owner = setup ? registration.scope.getFunctionParent()?.block : fn?.node;
    const entries = writes.get(origin) ?? [];
    entries.push({
      owner: owner ?? ast.program,
      position: setup ? -1 : (node.start ?? 0),
      scope,
      value,
      member,
    });
    writes.set(origin, entries);
  }
  function visibleWrites(origin: Node, assertion: NodePath) {
    return writes
      .get(origin)
      ?.filter(
        ({ owner, position }) =>
          position < (assertion.node.start ?? 0) &&
          Boolean(assertion.findParent((ancestor) => ancestor.node === owner)),
      );
  }
  const returns = new Map<Node, { value: Node; scope: Scope }[]>();
  traverse(ast, {
    ReturnStatement({ node, scope }) {
      const owner = scope.getFunctionParent()?.block;
      if (owner && node.argument) {
        const results = returns.get(owner) ?? [];
        results.push({ value: node.argument, scope });
        returns.set(owner, results);
      }
    },
    ArrowFunctionExpression({ node, scope }) {
      if (node.body.type !== "BlockStatement") {
        returns.set(node, [{ value: node.body, scope }]);
      }
    },
    AssignmentExpression({ node, scope }) {
      if (node.left.type === "MemberExpression") {
        const { origin, member } = accessOf(node.left, scope);
        recordWrite(origin, scope, node, node.right, member);
      } else if (node.left.type === "Identifier" && node.operator === "=") {
        const binding = scope.getBinding(node.left.name);
        if (binding) {
          recordWrite(binding.path.node, scope, node, node.right);
        }
      }
    },
    CallExpression({ node, scope }) {
      const { callee } = node;
      if (callee.type !== "MemberExpression" || callee.property.type !== "Identifier") {
        return;
      }
      const receiver = originOf(callee.object, scope);
      if (
        receiver.type === "ArrayExpression" &&
        /^(?:copyWithin|fill|pop|push|reverse|shift|sort|splice|unshift)$/u.test(
          callee.property.name,
        )
      ) {
        recordWrite(receiver, scope, node);
      }
    },
  });
  function isProfileCopy(value: Node, scope: Scope, assertion: NodePath): boolean {
    type Provenance = "authored" | "unknown" | Map<string, Provenance>;
    const memo = new Map<Node, Provenance>();
    function trace(input: Node): Provenance {
      const origin = originOf(input, scope);
      const cached = memo.get(origin);
      if (cached) {
        return cached;
      }
      memo.set(origin, "unknown");
      const result = visibleWrites(origin, assertion)?.length ? "unknown" : classify(origin);
      memo.set(origin, result);
      return result;
    }
    function authored(result: Provenance): boolean {
      return result instanceof Map
        ? result.size > 0 && [...result.values()].every(authored)
        : result === "authored";
    }
    function classify(origin: Node): Provenance {
      if (origin.type === "CallExpression" && parsesProfile(text(origin.callee), origin)) {
        return "authored";
      }
      if (origin.type === "ConditionalExpression" || origin.type === "LogicalExpression") {
        const branches =
          origin.type === "ConditionalExpression"
            ? [origin.consequent, origin.alternate]
            : [origin.left, origin.right];
        return branches.every((branch) => authored(trace(branch))) ? "authored" : "unknown";
      }
      if (origin.type === "ArrayExpression") {
        return origin.elements.length &&
          origin.elements.every((item) => item && authored(trace(item)))
          ? "authored"
          : "unknown";
      }
      const parts =
        origin.type === "ObjectExpression"
          ? origin.properties
          : origin.type === "CallExpression" &&
              text(origin.callee) === "Object.assign" &&
              !scope.getBinding("Object")
            ? origin.arguments
            : undefined;
      if (!parts) {
        return "unknown";
      }
      const values = new Map<string, Provenance>();
      for (const part of parts) {
        if (part.type === "ObjectProperty") {
          const key = keyOf(part.key, part.computed);
          if (key === undefined) {
            return "unknown";
          }
          values.set(key, trace(part.value));
        } else {
          const sourceValues = trace(part.type === "SpreadElement" ? part.argument : part);
          if (!(sourceValues instanceof Map)) {
            return "unknown";
          }
          for (const [key, result] of sourceValues) {
            values.set(key, result);
          }
        }
      }
      return values;
    }
    return authored(trace(value));
  }
  function usesProfile(
    value: Node,
    scope: Scope,
    mode: "result" | "input",
    assertion: NodePath,
    seen = new Set<Node>(),
  ): boolean {
    if (seen.has(value)) {
      return false;
    }
    seen.add(value);
    let found = false;
    traverseFast(value, (part) => {
      if (found) {
        return traverseFast.stop;
      }
      if (
        part.type === "MemberExpression" ||
        part.type === "OptionalMemberExpression" ||
        part.type === "Identifier"
      ) {
        const { origin, member } = accessOf(part, scope);
        const assignment =
          member && visibleWrites(origin, assertion)?.findLast((write) => write.member === member);
        if (assignment && assignment.value) {
          found = usesProfile(assignment.value, assignment.scope, mode, assertion, seen);
          return undefined;
        }
      }
      if (part.type === "CallExpression") {
        const callee = part.callee;
        if (
          mode === "result" &&
          /^Object\.(?:isFrozen|isSealed|isExtensible)$/u.test(text(callee)) &&
          !scope.getBinding("Object")
        ) {
          found = part.arguments.some((arg) => usesProfile(arg, scope, "input", assertion));
          return undefined;
        }
        if (parsesProfile(text(callee), part)) {
          found = mode === "input";
          return undefined;
        }
        const receiver = originOf(callee, scope);
        const binding =
          receiver.type === "Identifier" ? scope.getBinding(receiver.name)?.path : undefined;
        const imported = binding?.parentPath;
        const results = returns.get(binding?.node ?? receiver);
        if (results) {
          found = results.some((result) =>
            usesProfile(result.value, result.scope, mode, assertion, seen),
          );
        } else if (
          imported?.isImportDeclaration() &&
          mode === "result" &&
          !/^(?:vitest|(?:node:)?assert(?:\/strict)?)$/u.test(imported.node.source.value)
        ) {
          const authored = part.arguments.map((arg) => isProfileCopy(arg, scope, assertion));
          found = true;
          if (authored.includes(true)) {
            const copies = readCopies(file, imported.node.source.value);
            if (copies) {
              const key = binding?.isImportSpecifier() ? binding.node.imported : undefined;
              const member = accessOf(callee, scope).member;
              const name = key
                ? key.type === "Identifier"
                  ? key.name
                  : key.value
                : member
                  ? String(JSON.parse(member)[0])
                  : "default";
              const indices = copies.get(name);
              found = !indices || indices.some((index) => !authored[index]);
              if (!found) {
                return traverseFast.skip;
              }
            }
          }
        } else if (
          mode === "result" &&
          receiver.type === "Identifier" &&
          !binding &&
          !Object.hasOwn(globalThis, receiver.name)
        ) {
          found = part.arguments.some((arg) => usesProfile(arg, scope, "input", assertion));
        }
      } else if (part.type === "Identifier") {
        const binding = scope.getBinding(part.name);
        if (binding?.path.isVariableDeclarator()) {
          const loop = binding.path.parentPath.parentPath;
          const input =
            binding.path.node.init ?? (loop?.isForOfStatement() ? loop.node.right : undefined);
          const assignment = visibleWrites(binding.path.node, assertion)?.at(-1);
          if (assignment?.value) {
            found = usesProfile(assignment.value, assignment.scope, mode, assertion, seen);
          } else if (input) {
            found = usesProfile(input, binding.path.scope, mode, assertion, seen);
          }
        }
      }
      return undefined;
    });
    return found;
  }
  function classIds(value: Node) {
    const ids = new Set<string>();
    traverseFast(value, (part) => {
      if (part.type === "StringLiteral" && part.value.startsWith("openclaw:")) {
        ids.add(part.value);
      }
      if (
        part.type === "TemplateLiteral" &&
        !part.expressions.length &&
        part.quasis[0]?.value.raw.startsWith("openclaw:")
      ) {
        ids.add(part.quasis[0].value.raw);
      }
    });
    return ids;
  }
  function isExpectation(value: Node, scope: Scope, seen = new Set<Node>()): boolean {
    const { origin, member } = accessOf(value, scope);
    if (seen.has(origin)) {
      return false;
    }
    seen.add(origin);
    if (origin.type === "CallExpression") {
      return isExpectation(origin.callee, scope, seen);
    }
    if (origin.type !== "Identifier") {
      return false;
    }
    const binding = scope.getBinding(origin.name)?.path;
    if (binding?.isImportNamespaceSpecifier()) {
      return member?.startsWith('["expect"') ?? false;
    }
    const imported = binding?.isImportSpecifier() ? binding.node.imported : origin;
    return imported.type === "Identifier" && imported.name === "expect";
  }
  function comparison(assertion: NodePath<CallExpression>) {
    const { node, scope, parentPath } = assertion;
    let receiver: Node = node;
    let matcher: NodePath = parentPath;
    while (
      (matcher.isMemberExpression() || matcher.isOptionalMemberExpression()) &&
      matcher.node.object === receiver
    ) {
      receiver = matcher.node;
      matcher = matcher.parentPath;
    }
    if (
      receiver !== node &&
      (matcher.isCallExpression() || matcher.isOptionalCallExpression()) &&
      matcher.node.callee === receiver &&
      isExpectation(node.callee, scope)
    ) {
      return {
        operands: [...node.arguments.slice(0, 1), ...matcher.node.arguments],
        identity:
          (receiver.type === "MemberExpression" || receiver.type === "OptionalMemberExpression") &&
          keyOf(receiver.property, receiver.computed) === "toBe",
      };
    }
    const callee = originOf(node.callee, scope);
    if (callee.type !== "Identifier") {
      return undefined;
    }
    const binding = scope.getBinding(callee.name)?.path;
    const declaration = binding?.parentPath;
    const moduleName = declaration?.isImportDeclaration() ? declaration.node.source.value : "";
    if (
      /^(?:node:)?assert(?:\/strict)?$/u.test(moduleName) ||
      (!binding && callee.name === "assert")
    ) {
      const method =
        node.callee.type === "MemberExpression"
          ? keyOf(node.callee.property, node.callee.computed)
          : binding?.isImportSpecifier() && binding.node.imported.type === "Identifier"
            ? binding.node.imported.name
            : undefined;
      return {
        operands: node.arguments.slice(0, 2),
        identity: method === "strictEqual" || method === "notStrictEqual",
      };
    }
    return undefined;
  }
  traverse(ast, {
    CallExpression(test) {
      if (!/^(?:it|test)(?:\.|$)/u.test(text(test.node.callee))) {
        return;
      }
      const callback = test
        .get("arguments")
        .find((arg) => arg.isArrowFunctionExpression() || arg.isFunctionExpression());
      if (!callback) {
        return;
      }
      let comparesYaml = false;
      let observesResult = false;
      let repeatsClass = false;
      const exposed = new Set<Node>();
      callback.traverse({
        CallExpression(assertion) {
          const { node: call, scope } = assertion;
          const name = text(call.callee);
          if (parsesProfile(name, call)) {
            return;
          }
          const compared = comparison(assertion);
          if (!compared) {
            if (call.callee.type === "MemberExpression") {
              const receiver = call.callee.object;
              if (receiver.type === "Identifier" && !scope.getBinding(receiver.name)) {
                return;
              }
            }
            if (!/^expect(?:\.|\()/u.test(name)) {
              for (const arg of call.arguments) {
                if (arg.type === "Identifier") {
                  exposed.add(originOf(arg, scope));
                }
              }
            }
            return;
          }
          const { operands, identity } = compared;
          const [actual, ...expected] = operands;
          if (!actual) {
            return;
          }
          if (identity && expected[0]) {
            const observesReference = (result: Node, input: Node) => {
              const { origin, member } = accessOf(result, scope);
              const target = accessOf(input, scope);
              return (
                !member &&
                origin.type === "CallExpression" &&
                origin.arguments.some((arg) => {
                  const sourceAccess = accessOf(arg, scope);
                  return (
                    sourceAccess.origin === target.origin &&
                    sourceAccess.member === target.member &&
                    isProfileCopy(arg, scope, assertion)
                  );
                })
              );
            };
            observesResult ||=
              observesReference(actual, expected[0]) || observesReference(expected[0], actual);
          }
          comparesYaml ||= operands.some((value) => {
            const input = originOf(value, scope);
            return (
              input.type !== "ArrowFunctionExpression" &&
              input.type !== "FunctionExpression" &&
              usesProfile(value, scope, "input", assertion)
            );
          });
          observesResult ||= expected.some((value) =>
            usesProfile(value, scope, "result", assertion),
          );
          const origin = originOf(actual, scope);
          const parsed =
            origin.type === "CallExpression" && parsesProfile(text(origin.callee), origin);
          const profileField = /\.(?:spec|metadata|appliesTo)\b/u.test(text(actual));
          const supplied = visibleWrites(origin, assertion)?.length;
          if (supplied || exposed.has(origin) || (!parsed && !isLiteralData(origin))) {
            observesResult ||= usesProfile(actual, scope, "result", assertion);
          } else if (parsed || profileField) {
            comparesYaml = true;
          } else {
            const actualIds = classIds(origin);
            if (
              actualIds.size &&
              expected.some(
                (arg) => isLiteralData(arg) && [...classIds(arg)].some((id) => actualIds.has(id)),
              )
            ) {
              repeatsClass = true;
            }
          }
        },
      });
      if ((repeatsClass || comparesYaml) && !observesResult) {
        count += 1;
      }
    },
  });
  return count;
}

function generatedSourceLists(source: string) {
  if (!source.includes("sources")) {
    return 0;
  }
  let count = 0;
  const ast = parse(source, { sourceType: "module", plugins: ["typescript"] });
  const property = (node: Node, key: string) =>
    node.type === "ObjectProperty" &&
    ((node.key.type === "Identifier" && node.key.name === key) ||
      (node.key.type === "StringLiteral" && node.key.value === key));
  traverseFast(ast, (node) => {
    if (
      node.type === "ObjectProperty" &&
      property(node, "metadata") &&
      node.value.type === "ObjectExpression" &&
      node.value.properties.some((entry) => property(entry, "sources"))
    ) {
      count += 1;
    }
    const resourceNode =
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      /(?:^|_)yaml$/iu.test(node.id.name)
        ? node.init
        : node.type === "CallExpression" &&
            node.callee.type === "MemberExpression" &&
            node.callee.object.type === "Identifier" &&
            node.callee.object.name === "JSON" &&
            node.callee.property.type === "Identifier" &&
            node.callee.property.name === "parse"
          ? node.arguments[0]
          : undefined;
    const literal =
      resourceNode?.type === "StringLiteral"
        ? resourceNode.value
        : resourceNode?.type === "TemplateLiteral" && !resourceNode.expressions.length
          ? resourceNode.quasis[0]?.value.cooked
          : undefined;
    if (
      !literal?.includes("sources") ||
      !(literal.trimStart().startsWith("{") || /^metadata:/mu.test(literal))
    ) {
      return;
    }
    const resource: unknown = parseYaml(literal);
    if (
      record(resource) &&
      record(resource.metadata) &&
      Object.hasOwn(resource.metadata, "sources")
    ) {
      count += 1;
    }
  });
  return count;
}

type Profile = Record<string, unknown>;

function compiledAncestors(sources: Map<string, string>, registry: Map<string, Profile>) {
  const source = sources.get("src/agents/model-profiles/plugin-bindings.generated.ts");
  const ancestors = new Set<Profile>();
  if (!source?.includes("PLUGIN_MODEL_PROFILE_ANCESTORS")) {
    return ancestors;
  }
  const symbols = new Map<string, Profile>();
  const privateSymbols = new Set<string>();
  const boundSymbols = new Set<string>();
  const ast = parse(source, { sourceType: "module", plugins: ["typescript"] });
  for (const statement of ast.program.body) {
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type !== "VariableDeclaration") {
      continue;
    }
    for (const { id, init } of declaration.declarations) {
      if (id.type !== "Identifier" || !init) {
        continue;
      }
      const initializer = init.type === "TSAsExpression" ? init.expression : init;
      if (initializer.type === "ArrayExpression") {
        for (const item of initializer.elements) {
          if (id.name === "PLUGIN_MODEL_PROFILE_ANCESTORS" && item?.type === "Identifier") {
            privateSymbols.add(item.name);
          }
          if (id.name === "PLUGIN_MODEL_PROFILE_BINDINGS" && item?.type === "ArrayExpression") {
            const symbol = item.elements[0];
            if (symbol?.type === "Identifier") {
              boundSymbols.add(symbol.name);
            }
          }
        }
        continue;
      }
      const call = initializer;
      if (
        call.type !== "CallExpression" ||
        call.callee.type !== "MemberExpression" ||
        call.callee.object.type !== "Identifier" ||
        call.callee.object.name !== "JSON" ||
        call.callee.property.type !== "Identifier" ||
        call.callee.property.name !== "parse" ||
        call.arguments[0]?.type !== "StringLiteral"
      ) {
        continue;
      }
      const resource: unknown = JSON.parse(call.arguments[0].value);
      if (!record(resource) || !record(resource.metadata)) {
        continue;
      }
      const { namespace, name } = resource.metadata;
      if (typeof namespace !== "string" || typeof name !== "string") {
        continue;
      }
      const profile = registry.get(`${namespace}/${name}`);
      if (
        profile &&
        profile.extends === resource.extends &&
        isDeepStrictEqual(profile.spec, resource.spec)
      ) {
        symbols.set(id.name, profile);
      }
    }
  }
  const privateLayers = new Set<Profile>();
  for (const name of privateSymbols) {
    const layer = symbols.get(name);
    if (layer && !layer.appliesTo && !boundSymbols.has(name)) {
      privateLayers.add(layer);
    }
  }
  for (const name of boundSymbols) {
    let child = symbols.get(name);
    while (typeof child?.extends === "string") {
      const parent = registry.get(child.extends);
      if (!parent || !privateLayers.has(parent) || ancestors.has(parent)) {
        break;
      }
      ancestors.add(parent);
      child = parent;
    }
  }
  return ancestors;
}

function hasChatScope(profile: Profile, registry: Map<string, Profile>) {
  const visited = new Set<Profile>();
  const scopes: string[][] = [];
  let layer: Profile | undefined = profile;
  while (layer) {
    if (visited.has(layer)) {
      throw new Error(`Cyclic profile ancestry at ${String(layer.extends)}`);
    }
    visited.add(layer);
    const tasks = record(layer.appliesTo) ? layer.appliesTo.tasks : undefined;
    if (Array.isArray(tasks)) {
      scopes.push(tasks.filter((task: unknown): task is string => typeof task === "string"));
    }
    layer = typeof layer.extends === "string" ? registry.get(layer.extends) : undefined;
  }
  return intersectProfileScopes(scopes)?.includes("chat") ?? false;
}

function selfCommitReferences(citations: unknown): number {
  if (!Array.isArray(citations)) {
    return 0;
  }
  let count = 0;
  for (const entry of citations) {
    if (!record(entry)) {
      continue;
    }
    if (typeof entry.revision === "string" && /^[\da-f]{40}$/iu.test(entry.revision)) {
      count += 1;
    }
    const url = typeof entry.uri === "string" ? URL.parse(entry.uri) : null;
    if (
      url?.hostname === "github.com" &&
      /^\/openclaw\/openclaw\/commit\/[^/]+/iu.test(url.pathname)
    ) {
      count += 1;
    }
  }
  return count;
}

function collect(sources: Map<string, string>, readCopies: ReadCopies) {
  const profiles = new Map<string, Profile>();
  const registry = new Map<string, Profile>();
  for (const [file, source] of sources) {
    if (!file.endsWith(".yml")) {
      continue;
    }
    const profile: unknown = parseYaml(source);
    if (!record(profile)) {
      throw new Error(`${file}: expected a profile mapping`);
    }
    profiles.set(file, profile);
    if (record(profile.metadata)) {
      const { namespace, name } = profile.metadata;
      if (typeof namespace === "string" && typeof name === "string") {
        registry.set(`${namespace}/${name}`, profile);
      }
    }
  }
  const ancestors = compiledAncestors(sources, registry);
  const counts = new Map<string, number>();
  for (const [file, source] of sources) {
    const add = (rule: Rule, count = 1, owner = file) => {
      if (count > 0) {
        const key = `${rule} ${owner}`;
        counts.set(key, (counts.get(key) ?? 0) + count);
      }
    };
    if (file.endsWith(".test.ts")) {
      add("no-tautological-profile-mirror-test", mirrorTests(file, source, readCopies));
      continue;
    }
    const blobs = source.match(blob)?.length ?? 0;
    if (file.endsWith(".generated.ts")) {
      add("no-sources-in-generated-runtime", generatedSourceLists(source) + blobs);
      continue;
    }
    const profile = profiles.get(file);
    if (!profile) {
      throw new Error(`${file}: missing profile`);
    }
    const citations = record(profile.metadata) ? profile.metadata.sources : undefined;
    add("no-self-blob-url", blobs + selfCommitReferences(citations));
    const size = fields(profile.spec);
    if (!size) {
      add("no-empty-profile-spec");
    }
    const chat = hasChatScope(profile, registry) && !ancestors.has(profile);
    if (chat) {
      add("profile-leaf-count-ratchet", 1, path.posix.dirname(file));
    }
    if (size === 1 && (chat || profile.pluginOnly === true)) {
      add("no-scalar-leaf-wrapper");
    }
  }
  return counts;
}

function readCounts(root: string, staged: boolean, ref?: string) {
  const args = ref
    ? ["ls-tree", "-r", "--name-only", "-z", ref]
    : [
        "ls-files",
        "-z",
        "--cached",
        ...(staged ? [] : ["-t", "--others", "--exclude-standard"]),
        "--",
        ...inputs,
        baselinePath,
      ];
  const sparse = new Set<string>();
  const files = execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  })
    .split("\0")
    .map((entry) => {
      if (staged || ref) {
        return entry;
      }
      const file = entry.slice(2);
      if (entry.startsWith("S ")) {
        sparse.add(file);
      }
      return file;
    })
    .filter((file) =>
      /(?:^|\/)model-profiles\/[^/]+\.yml$|profile.*\.(?:generated|test)\.ts$/u.test(file),
    );
  const modules = new Map<string, ReturnType<ReadCopies>>();
  const readCopies: ReadCopies = (file, specifier) => {
    if (!/^\.{1,2}\//u.test(specifier)) {
      return undefined;
    }
    const target = path.posix.join(path.posix.dirname(file), specifier);
    if (target.startsWith("../") || target.includes("\0")) {
      return undefined;
    }
    if (!modules.has(target)) {
      const candidates = [
        target.replace(/\.([cm]?)js$/u, ".$1ts"),
        target,
        `${target}.ts`,
        `${target}/index.ts`,
      ];
      const listing = execFileSync(
        "git",
        [
          "--literal-pathspecs",
          ...(ref
            ? ["ls-tree", "--name-only", "-z", ref]
            : [
                "ls-files",
                "-t",
                "-z",
                "--cached",
                ...(staged ? [] : ["--others", "--exclude-standard"]),
              ]),
          "--",
          ...candidates,
        ],
        { cwd: root, encoding: "utf8" },
      ).split("\0");
      const entries = new Set(listing.map((entry) => (ref ? entry : entry.slice(2))));
      const resolved = candidates.find((candidate) => entries.has(candidate));
      let source: string | undefined;
      if (resolved && /\.[cm]?[jt]s$/u.test(resolved)) {
        const absolute = path.join(root, resolved);
        if (ref || staged || (listing.includes(`S ${resolved}`) && !fs.existsSync(absolute))) {
          source = loadRatchetSources(root, [resolved], ref).get(resolved);
        } else if (fs.lstatSync(absolute, { throwIfNoEntry: false })?.isFile()) {
          source = fs.readFileSync(absolute, "utf8");
        }
      }
      modules.set(target, source ? copyExports(source) : undefined);
    }
    return modules.get(target);
  };
  if (staged || ref) {
    return {
      counts: collect(loadRatchetSources(root, files, ref), readCopies),
      indexedBaseline: true,
    };
  }
  const sources = new Map<string, string>();
  const omitted: string[] = [];
  for (const file of files) {
    const absolute = path.join(root, file);
    if (fs.existsSync(absolute)) {
      sources.set(file, fs.readFileSync(absolute, "utf8"));
    } else if (sparse.has(file)) {
      omitted.push(file);
    }
  }
  return {
    counts: collect(new Map([...sources, ...loadRatchetSources(root, omitted)]), readCopies),
    indexedBaseline: sparse.has(baselinePath) && !fs.existsSync(path.join(root, baselinePath)),
  };
}

function findings(title: string, deltas: RatchetCountDelta[]) {
  return Object.entries(fixes).map(([rule, fix]) => ({
    title: `${title} [${rule}] ${fix}`,
    entries: deltas
      .filter(({ entry }) => entry.startsWith(`${rule} `))
      .map(
        ({ entry, current, allowed }) => `${entry.slice(rule.length + 1)}: ${current} > ${allowed}`,
      ),
  }));
}

export function main(root = process.cwd(), argv = process.argv.slice(2)) {
  try {
    const args = parseRatchetArgs(argv);
    if (args.prune && args.staged) {
      throw new Error("--prune cannot be combined with --staged");
    }
    const parseBaseline = (text: string) => {
      const counts = parseRatchetCounts(text, baselinePath);
      for (const key of counts.keys()) {
        if (!Object.keys(fixes).some((rule) => key.startsWith(`${rule} `))) {
          throw new Error(`Unknown model profile rule: ${key}`);
        }
      }
      return counts;
    };
    const ref = resolveRatchetBase(root, args);
    const reference =
      ref &&
      (loadRatchetReference(root, ref, baselinePath, parseBaseline) ??
        readCounts(root, false, ref).counts);
    const { counts: current, indexedBaseline } = readCounts(root, args.staged);
    const baseline =
      args.prune && !indexedBaseline && reference && !fs.existsSync(path.join(root, baselinePath))
        ? reference
        : loadRatchetSnapshot(root, baselinePath, indexedBaseline, parseBaseline);
    const needsPrune = args.prune && (!indexedBaseline || !isDeepStrictEqual(current, baseline));
    function transfer(sourceRef: string, counts: Map<string, number>) {
      for (const { from, to } of listRatchetRenames(
        root,
        sourceRef,
        args.staged,
        inputs,
        "exact",
      )) {
        if (path.posix.dirname(from) !== path.posix.dirname(to)) {
          continue;
        }
        for (const rule of Object.keys(fixes)) {
          if (rule === "profile-leaf-count-ratchet") {
            continue;
          }
          const previous = `${rule} ${from}`;
          const next = `${rule} ${to}`;
          if (!current.has(next) || current.has(previous)) {
            continue;
          }
          const allowed = counts.get(previous);
          if (allowed && !counts.has(next)) {
            counts.delete(previous);
            counts.set(next, allowed);
          }
        }
      }
    }
    if (ref && reference) {
      transfer(ref, reference);
      if (args.prune && baseline !== reference) {
        transfer("HEAD", baseline);
        if (ref !== "HEAD") {
          transfer(ref, baseline);
        }
      }
    }
    const delta = compareRatchetCounts(current, baseline);
    const expanded = reference ? compareRatchetCounts(baseline, reference).increased : [];
    if (
      reportRatchetFailures([
        ...findings("New model profile debt", delta.increased),
        ...findings("Baseline may only shrink", expanded),
      ])
    ) {
      return 1;
    }
    if (needsPrune) {
      fs.mkdirSync(path.dirname(path.join(root, baselinePath)), { recursive: true });
      const rows = [...current.keys()].toSorted().map((key) => `${key}\t${current.get(key)}`);
      fs.writeFileSync(
        path.join(root, baselinePath),
        [
          "# Model profile debt by rule and path. Shrink with node scripts/check-model-profiles-lint.mts --prune.",
          ...rows,
          "",
        ].join("\n"),
      );
    } else if (
      reportRatchetFailures([
        {
          title: `Shrink ${baselinePath} with node scripts/check-model-profiles-lint.mts --prune:`,
          entries: delta.decreased.map(
            ({ entry, current: count, allowed }) => `${entry}: ${count} < ${allowed}`,
          ),
        },
      ])
    ) {
      return 1;
    }
    console.log(`Model profile lint OK: ${current.size} grandfathered entries.`);
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (isDirectRunUrl(process.argv[1], import.meta.url)) {
  process.exitCode = main();
}

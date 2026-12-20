#!/usr/bin/env node

import { readFileSync } from "node:fs";
import * as ts from "typescript/ast";
import { createPairingGuardContext } from "./lib/pairing-guard-context.mts";
import {
  collectFileViolations,
  getPropertyNameText,
  runAsScript,
  toLine,
} from "./lib/ts-guard-utils.mts";

const { repoRoot, sourceRoots } = createPairingGuardContext(import.meta.url);

const pairingCalls = {
  read: "readChannelAllowFromStore",
  upsert: "upsertChannelPairingRequest",
} as const;

function isUndefinedLikeExpression(node: ts.Node) {
  if (ts.isIdentifier(node) && node.text === "undefined") {
    return true;
  }
  return node.kind === ts.SyntaxKind.NullKeyword;
}

function hasRequiredAccountIdProperty(node: ts.Node) {
  if (!ts.isObjectLiteralExpression(node)) {
    return false;
  }
  for (const property of node.properties) {
    if (
      ts.isShorthandPropertyAssignment(property) &&
      ts.isIdentifier(property.name) &&
      property.name.text === "accountId"
    ) {
      return true;
    }
    if (!ts.isPropertyAssignment(property)) {
      continue;
    }
    if (getPropertyNameText(property.name) !== "accountId") {
      continue;
    }
    if (isUndefinedLikeExpression(property.initializer)) {
      return false;
    }
    return true;
  }
  return false;
}

function findViolations(_content: string, _filePath: string, sourceFile: ts.SourceFile) {
  const violations: { line: number; reason: string }[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const callName = node.expression.text;
      if (callName === pairingCalls.read) {
        const accountIdArgument = node.arguments[2];
        if (!accountIdArgument || isUndefinedLikeExpression(accountIdArgument)) {
          violations.push({
            line: toLine(sourceFile, node),
            reason: "readChannelAllowFromStore call must pass explicit accountId as 3rd arg",
          });
        }
      } else if (callName === pairingCalls.upsert) {
        const firstArg = node.arguments[0];
        if (!firstArg || !hasRequiredAccountIdProperty(firstArg)) {
          violations.push({
            line: toLine(sourceFile, node),
            reason: "upsertChannelPairingRequest call must include accountId in params",
          });
        }
      }
    }
    node.forEachChild(visit);
  };

  visit(sourceFile);
  return violations;
}

async function main() {
  const violations = await collectFileViolations({
    sourceRoots,
    repoRoot,
    skipFile: (filePath) => {
      const content = readFileSync(filePath, "utf8");
      return (
        !content.includes(pairingCalls.read) &&
        !content.includes(pairingCalls.upsert) &&
        !content.includes("\\u")
      );
    },
    findViolations,
  });

  if (violations.length === 0) {
    return;
  }

  console.error("Found unscoped pairing-store calls:");
  for (const violation of violations) {
    console.error(`- ${violation.path}:${violation.line} (${violation.reason})`);
  }
  process.exit(1);
}

runAsScript(import.meta.url, main);

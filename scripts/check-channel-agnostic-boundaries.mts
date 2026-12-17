#!/usr/bin/env node

import { promises as fs } from "node:fs";
import path from "node:path";
import * as ts from "typescript/ast";
import { API } from "typescript/sync";
import { resolveInstalledNativeTypeScriptCompiler } from "./lib/native-typescript.mts";
import { resolveRepoRoot } from "./lib/repo-root.mjs";
import {
  collectTypeScriptFilesFromRoots,
  getPropertyNameText,
  runAsScript,
  toLine,
  visitModuleSpecifiers,
} from "./lib/ts-guard-utils.mts";

const repoRoot = resolveRepoRoot(import.meta.url);

const acpCoreProtectedSources = [
  path.join(repoRoot, "src", "acp"),
  path.join(repoRoot, "src", "agents", "subagents", "spawn", "acp-spawn.ts"),
  path.join(repoRoot, "src", "auto-reply", "reply", "commands-acp"),
  path.join(repoRoot, "src", "auto-reply", "reply", "commands-session.ts"),
  path.join(repoRoot, "src", "infra", "outbound", "conversation-id.ts"),
];

const channelCoreProtectedSources = [
  path.join(repoRoot, "src", "channels", "thread-bindings-policy.ts"),
  path.join(repoRoot, "src", "channels", "thread-bindings-messages.ts"),
  path.join(repoRoot, "src", "sessions", "send-policy.ts"),
  path.join(repoRoot, "src", "sessions", "session-chat-type-shared.ts"),
  path.join(repoRoot, "src", "utils", "delivery-context.shared.ts"),
];
const acpUserFacingTextSources = [
  path.join(repoRoot, "src", "auto-reply", "reply", "commands-acp"),
];
const systemMarkLiteralGuardSources = [
  path.join(repoRoot, "src", "auto-reply", "reply", "commands-acp"),
  path.join(repoRoot, "src", "auto-reply", "reply", "dispatch-acp.ts"),
  path.join(repoRoot, "src", "auto-reply", "reply", "directive-handling.shared.ts"),
  path.join(repoRoot, "src", "channels", "thread-bindings-messages.ts"),
];

const topicGrammarSources = [path.join(repoRoot, "src")];
const topicGrammarExempt = new Set([
  "src/config/sessions/telegram-general-topic-identity.ts",
  "src/config/sessions/store-maintenance.ts",
]);
const testSupportPathRe =
  /(^|\/)(test-utils|test-helpers)\/|\.test-(support|setup|helpers)\.ts$|-test-support\.ts$|\.generated\.ts$/;

const channelIds = [
  "discord",
  "googlechat",
  "imessage",
  "irc",
  "line",
  "mattermost",
  "matrix",
  "msteams",
  "nextcloud-talk",
  "nostr",
  "qqbot",
  "signal",
  "slack",
  "synology-chat",
  "telegram",
  "tlon",
  "twitch",
  "web",
  "whatsapp",
  "x",
  "zalo",
  "zalouser",
];

const channelIdSet = new Set(channelIds);
const channelSegmentRe = new RegExp(`(^|[._/-])(?:${channelIds.join("|")})([._/-]|$)`);
const comparisonOperators: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
]);

type BoundaryViolation = { line: number; reason: string };
function isChannelsPropertyAccess(node: ts.Node) {
  if (ts.isPropertyAccessExpression(node)) {
    return node.name.text === "channels";
  }
  if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression)) {
    return node.argumentExpression.text === "channels";
  }
  return false;
}

function readStringLiteral(node: ts.Node) {
  return ts.isStringLiteralLikeNode(node) ? node.text : null;
}

function isChannelLiteralNode(node: ts.Node) {
  const text = readStringLiteral(node);
  return text ? channelIdSet.has(text) : false;
}

const userFacingChannelNameRe =
  /\b(?:discord|telegram|slack|signal|imessage|whatsapp|google\s*chat|irc|line|zalo|matrix|msteams)\b/i;
const systemMarkLiteral = "⚙️";

function isModuleSpecifierStringNode(node: ts.Node) {
  const parent = node.parent;
  if (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) {
    return true;
  }
  return (
    ts.isCallExpression(parent) &&
    parent.expression.kind === ts.SyntaxKind.ImportKeyword &&
    parent.arguments[0] === node
  );
}

function collectChannelModuleViolations(sourceFile: ts.SourceFile) {
  const violations = new Map<ts.Node, BoundaryViolation>();
  visitModuleSpecifiers(
    sourceFile,
    ({ kind, node, specifier, specifierNode }) => {
      const channelPath = specifier
        .replaceAll("\\", "/")
        .replace(/(^|\/)infra\/abort-signal\.[cm]?[jt]s$/, "$1");
      if (channelSegmentRe.test(channelPath)) {
        const verb =
          kind === "export"
            ? "re-exports"
            : kind === "dynamic-import"
              ? "dynamically imports"
              : "imports";
        violations.set(node, {
          line: toLine(sourceFile, specifierNode),
          reason: verb + ' channel module "' + specifier + '"',
        });
      }
    },
    { includeCommonJs: true, includeImportMetaUrl: true, includeImportTypes: true },
  );
  return violations;
}

export function findChannelAgnosticBoundaryViolations(sourceFile: ts.SourceFile) {
  const violations: BoundaryViolation[] = [];
  const moduleViolations = collectChannelModuleViolations(sourceFile);
  const visit = (node: ts.Node): void => {
    const moduleViolation = moduleViolations.get(node);
    if (moduleViolation) {
      violations.push(moduleViolation);
    }

    if (ts.isPropertyAccessExpression(node) && channelIdSet.has(node.name.text)) {
      if (isChannelsPropertyAccess(node.expression)) {
        violations.push({
          line: toLine(sourceFile, node.name),
          reason: `references config path "channels.${node.name.text}"`,
        });
      }
    }

    if (
      ts.isElementAccessExpression(node) &&
      ts.isStringLiteral(node.argumentExpression) &&
      channelIdSet.has(node.argumentExpression.text)
    ) {
      if (isChannelsPropertyAccess(node.expression)) {
        violations.push({
          line: toLine(sourceFile, node.argumentExpression),
          reason: `references config path "channels[${JSON.stringify(node.argumentExpression.text)}]"`,
        });
      }
    }

    if (ts.isBinaryExpression(node) && comparisonOperators.has(node.operatorToken.kind)) {
      if (isChannelLiteralNode(node.left) || isChannelLiteralNode(node.right)) {
        const leftText = node.left.getText(sourceFile);
        const rightText = node.right.getText(sourceFile);
        violations.push({
          line: toLine(sourceFile, node.operatorToken),
          reason: `compares with channel id literal (${leftText} ${node.operatorToken.getText(sourceFile)} ${rightText})`,
        });
      }
    }

    if (ts.isPropertyAssignment(node)) {
      const propName = getPropertyNameText(node.name);
      if (propName === "channel" && isChannelLiteralNode(node.initializer)) {
        violations.push({
          line: toLine(sourceFile, node.initializer),
          reason: `assigns channel id literal to "channel" (${node.initializer.getText(sourceFile)})`,
        });
      }
    }

    node.forEachChild(visit);
  };

  visit(sourceFile);
  return violations;
}

export function findChannelCoreReverseDependencyViolations(sourceFile: ts.SourceFile) {
  return [...collectChannelModuleViolations(sourceFile).values()];
}

function stringLiteralBoundaryRule(matches: (text: string) => boolean, reason: string) {
  return (sourceFile: ts.SourceFile) => {
    const violations: BoundaryViolation[] = [];
    const visit = (node: ts.Node): void => {
      const text = readStringLiteral(node);
      if (text && matches(text) && !isModuleSpecifierStringNode(node)) {
        violations.push({
          line: toLine(sourceFile, node),
          reason: `${reason} (${JSON.stringify(text)})`,
        });
      }
      node.forEachChild(visit);
    };
    visit(sourceFile);
    return violations;
  };
}

export function findTopicGrammarViolations(sourceFile: ts.SourceFile) {
  const violations: BoundaryViolation[] = [];
  const visit = (node: ts.Node): void => {
    const literal =
      ts.isStringLiteralLikeNode(node) ||
      ts.isRegularExpressionLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node);
    if (literal && /:topic:/i.test(node.text)) {
      violations.push({
        line: toLine(sourceFile, node),
        reason: "parses or builds channel :topic: grammar; ask the channel plugin",
      });
    }
    node.forEachChild(visit);
  };
  visit(sourceFile);
  return violations;
}

export const findAcpUserFacingChannelNameViolations = stringLiteralBoundaryRule(
  (text) => userFacingChannelNameRe.test(text),
  "user-facing text references channel name",
);

export const findSystemMarkLiteralViolations = stringLiteralBoundaryRule(
  (text) => text.includes(systemMarkLiteral),
  "hardcoded system mark literal",
);

const boundaryRuleSets: Array<{
  id: string;
  sources: string[];
  scan: (sourceFile: ts.SourceFile) => BoundaryViolation[];
  skip?: (relativeFile: string) => boolean;
}> = [
  {
    id: "acp-core",
    sources: acpCoreProtectedSources,
    scan: findChannelAgnosticBoundaryViolations,
  },
  {
    id: "channel-core-reverse-deps",
    sources: channelCoreProtectedSources,
    scan: findChannelCoreReverseDependencyViolations,
  },
  {
    id: "acp-user-facing-text",
    sources: acpUserFacingTextSources,
    scan: findAcpUserFacingChannelNameViolations,
  },
  {
    id: "system-mark-literal-usage",
    sources: systemMarkLiteralGuardSources,
    scan: findSystemMarkLiteralViolations,
  },
  {
    id: "core-topic-grammar",
    sources: topicGrammarSources,
    scan: findTopicGrammarViolations,
    skip: (relativeFile: string) =>
      topicGrammarExempt.has(relativeFile) || testSupportPathRe.test(relativeFile),
  },
];

export async function main() {
  using parser: { api?: API; [Symbol.dispose](): void } = {
    [Symbol.dispose]() {
      this.api?.close();
    },
  };
  const violations: string[] = [];
  for (const ruleSet of boundaryRuleSets) {
    const files = await collectTypeScriptFilesFromRoots(ruleSet.sources);
    for (const filePath of files) {
      const relativeFile = path.relative(repoRoot, filePath).split(path.sep).join("/");
      if (ruleSet.skip?.(relativeFile)) {
        continue;
      }
      const content = await fs.readFile(filePath, "utf8");
      // Escapes can decode into the token in string and template literals.
      if (
        ruleSet.id === "core-topic-grammar" &&
        !/:topic:/i.test(content) &&
        !content.includes("\\")
      ) {
        continue;
      }
      using source = (parser.api ??= new API({
        cwd: repoRoot,
        tsserverPath: resolveInstalledNativeTypeScriptCompiler().executable,
      })).createSourceFile(filePath, content);
      for (const violation of ruleSet.scan(source.sourceFile)) {
        violations.push(`${ruleSet.id} ${relativeFile}:${violation.line}: ${violation.reason}`);
      }
    }
  }

  if (violations.length === 0) {
    return;
  }

  console.error("Found channel-specific references in channel-agnostic sources:");
  for (const violation of violations) {
    console.error(`- ${violation}`);
  }
  console.error(
    "Move channel-specific logic to channel adapters or add a justified allowlist entry.",
  );
  process.exitCode = 1;
}

runAsScript(import.meta.url, main);

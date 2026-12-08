// Normalizes browser evaluate input while preserving the public `fn` string API.
import { parse } from "acorn";

const FUNCTION_SOURCE_PATTERN = /^(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/;
const EXPRESSION_RESULT_NAME = "__openclawEvaluateExpressionResult";

function canParseAsExpression(source: string): boolean {
  try {
    // Parse only. Browser evaluate input is intentionally executable, but the
    // Gateway should not run caller-provided page JavaScript while routing.
    parse(`"use strict";\n(${source});`, { ecmaVersion: "latest" });
    return true;
  } catch {
    return false;
  }
}

function assertValidEvaluateFunctionSource(source: string): void {
  try {
    parse(`(${source});`, { ecmaVersion: "latest" });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new SyntaxError(`Invalid evaluate function: ${message}`, { cause: error });
  }
}

function validatedEvaluateFunctionSource(source: string): string {
  assertValidEvaluateFunctionSource(source);
  return source;
}

export function normalizeBrowserEvaluateFunctionSource(
  source: string,
  params: { argumentName?: string } = {},
): string {
  const trimmed = source.trim();
  if (!trimmed) {
    return "";
  }
  const isExpression = canParseAsExpression(trimmed);
  if (FUNCTION_SOURCE_PATTERN.test(trimmed) && isExpression) {
    return validatedEvaluateFunctionSource(trimmed);
  }
  const argumentName = params.argumentName;
  const args = argumentName ? `(${argumentName})` : "()";
  if (isExpression) {
    const invokeArgs = argumentName ? argumentName : "";
    return validatedEvaluateFunctionSource(
      [
        `${args} => {`,
        `const ${EXPRESSION_RESULT_NAME} = (${trimmed});`,
        `return typeof ${EXPRESSION_RESULT_NAME} === "function" ? ${EXPRESSION_RESULT_NAME}(${invokeArgs}) : ${EXPRESSION_RESULT_NAME};`,
        "}",
      ].join("\n"),
    );
  }
  return validatedEvaluateFunctionSource(`async ${args} => {\n${trimmed}\n}`);
}

/** Wait predicates must parse before any passive wait starts. */
export function normalizeBrowserWaitFunctionSource(source: string): string {
  const normalized = normalizeBrowserEvaluateFunctionSource(source);
  parse(`(${normalized});`, { ecmaVersion: "latest" });
  return normalized;
}

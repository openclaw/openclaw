import {
  type BinaryOperationNode,
  type OperationNode,
  OperatorNode,
  PostgresDialect,
  PostgresQueryCompiler,
  RawNode,
  ValueNode,
} from "kysely";

const templateFragments = (fragments: TemplateStringsArray, _value: unknown) => fragments;
export const sqliteStringSetFragments = templateFragments`(SELECT value FROM json_each(${0}))`;
export const sqliteNumberSetFragments = templateFragments`(SELECT value FROM json_each(${0}))`;
export const sqliteStringSetEntriesFragments = templateFragments`json_each(${0})`;

function unwrapSingleRawParameter(node: OperationNode): OperationNode | undefined {
  if (!RawNode.is(node) || node.parameters.length !== 1) {
    return undefined;
  }
  let parameter = node.parameters[0]!;
  while (
    RawNode.is(parameter) &&
    parameter.parameters.length === 1 &&
    parameter.sqlFragments.length === 2 &&
    parameter.sqlFragments.every((fragment) => fragment === "")
  ) {
    parameter = parameter.parameters[0]!;
  }
  return parameter;
}

function postgresTypedArray(
  node: OperationNode,
): { literal: string; pgType: "text[]" | "bigint[]" } | undefined {
  if (!RawNode.is(node)) {
    return undefined;
  }
  const isString = node.sqlFragments === sqliteStringSetFragments;
  const isNumber = node.sqlFragments === sqliteNumberSetFragments;
  if (!isString && !isNumber) {
    return undefined;
  }
  const parameter = unwrapSingleRawParameter(node);
  if (
    !parameter ||
    !ValueNode.is(parameter) ||
    parameter.immediate ||
    typeof parameter.value !== "string"
  ) {
    return undefined;
  }
  let values: unknown;
  try {
    values = JSON.parse(parameter.value);
  } catch {
    return undefined;
  }
  if (!Array.isArray(values)) {
    return undefined;
  }
  if (isString) {
    if (!values.every((value) => typeof value === "string")) {
      return undefined;
    }
    return {
      literal: `{${values.map((value) => `"${value.replace(/["\\]/g, "\\$&")}"`).join(",")}}`,
      pgType: "text[]",
    };
  }
  if (!values.every((value) => typeof value === "number" && Number.isSafeInteger(value))) {
    return undefined;
  }
  return {
    literal: `{${values.join(",")}}`,
    pgType: "bigint[]",
  };
}

export class OpenClawPostgresQueryCompiler extends PostgresQueryCompiler {
  protected override visitBinaryOperation(node: BinaryOperationNode): void {
    if (OperatorNode.is(node.operator) && node.operator.operator === "in") {
      const array = postgresTypedArray(node.rightOperand);
      if (array !== undefined) {
        this.visitNode(node.leftOperand);
        this.append(" = ANY(");
        this.appendValue(array.literal);
        this.append(`::${array.pgType})`);
        return;
      }
    }
    super.visitBinaryOperation(node);
  }

  protected override visitRaw(node: RawNode): void {
    const isStringValues = node.sqlFragments === sqliteStringSetFragments;
    const isNumberValues = node.sqlFragments === sqliteNumberSetFragments;
    const isStringEntries = node.sqlFragments === sqliteStringSetEntriesFragments;
    if (!isStringValues && !isNumberValues && !isStringEntries) {
      super.visitRaw(node);
      return;
    }
    this.append(
      isStringValues
        ? "(SELECT value FROM json_array_elements_text("
        : isNumberValues
          ? "(SELECT value::bigint FROM json_array_elements_text("
          : "(SELECT ordinality - 1 AS key, value FROM json_array_elements_text(",
    );
    this.compileList(node.parameters);
    this.append(
      isStringValues || isNumberValues
        ? "::json) AS value)"
        : "::json) WITH ORDINALITY AS entries(value, ordinality))",
    );
  }
}

export class OpenClawPostgresDialect extends PostgresDialect {
  override createQueryCompiler(): OpenClawPostgresQueryCompiler {
    return new OpenClawPostgresQueryCompiler();
  }
}

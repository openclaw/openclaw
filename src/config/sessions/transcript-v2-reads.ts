import {
  AggregateFunctionNode,
  AliasNode,
  AndNode,
  BinaryOperationNode,
  ColumnNode,
  IdentifierNode,
  OnNode,
  OperationNodeTransformer,
  OperatorNode,
  RawNode,
  ReferenceNode,
  SelectAllNode,
  SelectModifierNode,
  SelectQueryNode,
  sql,
  TableNode,
  ValueNode,
  WhereNode,
  type DeleteQueryNode,
  type FromNode,
  type JoinNode,
  type Kysely,
  type KyselyPlugin,
  type OperationNode,
  type QueryId,
  type RawBuilder,
  type UpdateQueryNode,
} from "kysely";
import { createSqliteQueryCache, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../../infra/sql-connection.js";
import {
  TRANSCRIPT_ACTIVE_COLUMNS,
  TRANSCRIPT_EVENT_COLUMNS,
  TRANSCRIPT_FACT_COLUMNS,
  TRANSCRIPT_IDENTITY_COLUMNS,
} from "./transcript-v2-ranges.js";
import { hasTranscriptV2Storage, storesWholeTranscript } from "./transcript-v2-read.js";

const relations = [
  {
    table: "transcript_events",
    view: "transcript_v2_events",
    seq: "seq",
    columns: TRANSCRIPT_EVENT_COLUMNS,
  },
  {
    table: "transcript_event_identities",
    view: "transcript_v2_identities",
    seq: "seq",
    columns: TRANSCRIPT_IDENTITY_COLUMNS,
  },
  {
    table: "session_transcript_active_events",
    view: "transcript_v2_active",
    seq: "event_seq",
    columns: TRANSCRIPT_ACTIVE_COLUMNS,
  },
  {
    table: "session_transcript_active_event_facts",
    view: "transcript_v2_facts",
    seq: "seq",
    columns: TRANSCRIPT_FACT_COLUMNS,
  },
] as const;

const LAST_SEQ = "4611686018427387903";

function rowColumns(relation: (typeof relations)[number]): string {
  return relation.columns.map((column) => "e." + column).join(", ");
}

type RowAccess = "sequence" | "position" | "last";

function rowBounds(relation: (typeof relations)[number], access: RowAccess = "sequence"): string {
  const seq = (access === "position" ? "+e." : "e.") + relation.seq;
  return `e.session_id = r.owner_id and ${seq} >= r.first_seq and ${seq} < r.end_seq`;
}

function boundRowsSql(
  relation: (typeof relations)[number],
  access: RowAccess,
  postgres: boolean,
): { columns: string; source: string } {
  const bounds = rowBounds(relation, access);
  return access === "last"
    ? {
        columns: `(select max(e.${relation.seq}) from ${relation.table} as e where ${bounds}) as ${relation.seq}`,
        source: "",
      }
    : {
        columns: rowColumns(relation),
        source: ` ${postgres ? "" : "cross "}join ${relation.table} as e on ${bounds}`,
      };
}

export function logicalTranscriptRowsSql(table: (typeof relations)[number]["table"]): string {
  const relation = relations.find((entry) => entry.table === table)!;
  return (
    `(select r.session_id, ${rowColumns(relation)} from (select session_id, first_seq, end_seq, owner_id ` +
    `from transcript_v2_ranges union all select session_id, 0, ${LAST_SEQ}, session_id from session_windows) ` +
    `as r join ${relation.table} as e on ${rowBounds(relation)})`
  );
}

type Lookup = {
  alias: string;
  relation: (typeof relations)[number];
  session: ReferenceNode;
  sessionTerm: BinaryOperationNode;
  position: OperationNode;
  byActivePosition: boolean;
  optional: boolean;
};

function unqualifiedTable(source: OperationNode): { name: string; alias: string } | undefined {
  const table = AliasNode.is(source) ? source.node : source;
  if (!TableNode.is(table) || table.table.schema) {
    return undefined;
  }
  const name = table.table.identifier.name;
  const alias = AliasNode.is(source) && IdentifierNode.is(source.alias) ? source.alias.name : name;
  return { name, alias };
}

const inlinedRows = new WeakMap<OperationNode, string>();

function inlinedTable(source: OperationNode): { name: string; alias: string } | undefined {
  const name = AliasNode.is(source) ? inlinedRows.get(source.node) : undefined;
  return name && AliasNode.is(source) && IdentifierNode.is(source.alias)
    ? { name, alias: source.alias.name }
    : undefined;
}

function isIndexHint(modifier: OperationNode): boolean {
  return (
    SelectModifierNode.is(modifier) &&
    modifier.rawModifier !== undefined &&
    RawNode.is(modifier.rawModifier) &&
    /^INDEXED BY \w+$/.test(modifier.rawModifier.sqlFragments.join(""))
  );
}

function unwrapProjection(source: OperationNode): OperationNode {
  if (!AliasNode.is(source)) {
    return source;
  }
  if (RawNode.is(source.node)) {
    const [table, ...others] = source.node.parameters;
    return table &&
      !others.length &&
      TableNode.is(table) &&
      source.node.sqlFragments.every((fragment) => !fragment.trim())
      ? AliasNode.create(table, source.alias)
      : source;
  }
  if (!SelectQueryNode.is(source.node)) {
    return source;
  }
  const { kind: _kind, from, selections, endModifiers, ...rest } = source.node;
  const [only] = from?.froms ?? [];
  const table =
    only && from?.froms.length === 1 ? (unqualifiedTable(only) ?? inlinedTable(only)) : undefined;
  const known = relations.some(
    ({ view, table: name }) => table?.name === view || table?.name === name,
  );
  const plain =
    selections?.every(
      ({ selection }) =>
        ReferenceNode.is(selection) && ColumnNode.is(selection.column) && !selection.table,
    ) &&
    (endModifiers ?? []).every(isIndexHint) &&
    Object.values(rest).every((clause) => clause === undefined);
  return table && known && plain
    ? AliasNode.create(TableNode.create(table.name), source.alias)
    : source;
}

function withView(source: OperationNode): OperationNode {
  const table = unqualifiedTable(source);
  const relation = relations.find((entry) => entry.table === table?.name);
  return table && relation
    ? AliasNode.create(TableNode.create(relation.view), IdentifierNode.create(table.alias))
    : source;
}

function columnOf(node: OperationNode, alias: string): string | undefined {
  return ReferenceNode.is(node) &&
    ColumnNode.is(node.column) &&
    node.table?.table.identifier.name === alias
    ? node.column.column.name
    : undefined;
}

function conjuncts(node: OperationNode): OperationNode[] {
  return AndNode.is(node) ? [...conjuncts(node.left), ...conjuncts(node.right)] : [node];
}

function sessionReferences(value: unknown, alias: string, ignored: ReadonlySet<unknown>): number {
  if (!value || typeof value !== "object" || ignored.has(value)) {
    return 0;
  }
  if ("kind" in value && value.kind === "ReferenceNode") {
    // SAFETY: Kysely creates nodes with this discriminant only for ReferenceNode values.
    return columnOf(value as ReferenceNode, alias) === "session_id" ? 1 : 0;
  }
  return Object.values(value).reduce<number>(
    (count, child) => count + sessionReferences(child, alias, ignored),
    0,
  );
}

function references(value: unknown, alias: string): boolean {
  if (!value || typeof value !== "object") {
    return false;
  }
  if ("kind" in value && value.kind === "ReferenceNode") {
    // SAFETY: Kysely creates nodes with this discriminant only for ReferenceNode values.
    return columnOf(value as ReferenceNode, alias) !== undefined;
  }
  return Object.values(value).some((child) => references(child, alias));
}

function referencedTables(value: unknown): string[] {
  if (!value || typeof value !== "object") {
    return [];
  }
  if ("kind" in value && value.kind === "ReferenceNode") {
    // SAFETY: Kysely creates nodes with this discriminant only for ReferenceNode values.
    return [(value as ReferenceNode).table?.table.identifier.name ?? ""];
  }
  const tables = Object.values(value).flatMap(referencedTables);
  if (!("kind" in value) || value.kind !== "SelectQueryNode") {
    return tables;
  }
  // SAFETY: Kysely creates nodes with this discriminant only for SelectQueryNode values.
  const local = new Set(["", ...sourceAliases(value as SelectQueryNode)]);
  return tables.filter((name) => !local.has(name));
}

function sourceAlias(source: OperationNode): string {
  if (AliasNode.is(source) && IdentifierNode.is(source.alias)) {
    return source.alias.name;
  }
  return unqualifiedTable(source)?.alias ?? "";
}

function sourceAliases(node: SelectQueryNode): string[] {
  return [
    ...(node.from?.froms ?? []).map(sourceAlias),
    ...(node.joins ?? []).map((join) => sourceAlias(join.table)),
  ];
}

function readLookup(
  join: JoinNode,
  where: readonly OperationNode[],
  earlier: ReadonlySet<string>,
): Lookup | undefined {
  const optional = join.joinType === "LeftJoin";
  const terms =
    (optional || join.joinType === "InnerJoin") && join.on
      ? conjuncts(join.on.on)
      : join.joinType === "CrossJoin" && !join.on
        ? where
        : [];
  const table = unqualifiedTable(join.table);
  const relation = relations.find((entry) => entry.view === table?.name);
  if (!table || !relation) {
    return undefined;
  }
  let session: ReferenceNode | undefined;
  let sessionTerm: BinaryOperationNode | undefined;
  let position: OperationNode | undefined;
  let byActivePosition = false;
  for (const term of terms) {
    if (
      !BinaryOperationNode.is(term) ||
      !OperatorNode.is(term.operator) ||
      term.operator.operator !== "="
    ) {
      continue;
    }
    const left = columnOf(term.leftOperand, table.alias);
    const column = left ?? columnOf(term.rightOperand, table.alias);
    const other = left === undefined ? term.leftOperand : term.rightOperand;
    const tables = referencedTables(other);
    if (!column || !tables.length || !tables.every((name) => earlier.has(name))) {
      continue;
    }
    if (column === "session_id" && columnOf(other, tables[0]!) === "session_id") {
      if (!session && ReferenceNode.is(other)) {
        session = other;
        sessionTerm = term;
      }
    } else if (column === relation.seq) {
      position = other;
      byActivePosition = false;
    } else if (column === "active_position" && !position) {
      position = other;
      byActivePosition = true;
    }
  }
  return session && sessionTerm && position
    ? {
        alias: table.alias,
        relation,
        optional,
        session,
        sessionTerm,
        position,
        byActivePosition,
      }
    : undefined;
}

function ownerOf(lookup: Lookup, session: OperationNode): OperationNode {
  const [first, last] = lookup.byActivePosition
    ? ["r.first_active <= ", " and r.last_active >= "]
    : ["r.first_seq <= ", " and r.end_seq > "];
  /* kysely-allow-raw: A keyed scalar lookup keeps each optional join on one physical owner. */
  return RawNode.create(
    [
      "coalesce((select r.owner_id from transcript_v2_ranges as r where r.session_id = ",
      " and " + first,
      last,
      " limit 1), ",
      ")",
    ],
    [session, lookup.position, lookup.position, session],
  );
}

class TranscriptNodeTransformer extends OperationNodeTransformer {
  protected override transformRaw(node: RawNode, queryId?: QueryId): RawNode {
    return { ...super.transformRaw(node, queryId), sqlFragments: node.sqlFragments };
  }
}

class SessionSubstitution extends TranscriptNodeTransformer {
  readonly #sessions: ReadonlyMap<string, ReferenceNode>;
  readonly #hidden: string[] = [];
  constructor(sessions: ReadonlyMap<string, ReferenceNode>) {
    super();
    this.#sessions = sessions;
  }
  protected override transformReference(node: ReferenceNode, queryId?: QueryId): ReferenceNode {
    const alias = node.table?.table.identifier.name;
    const session = alias && !this.#hidden.includes(alias) ? this.#sessions.get(alias) : undefined;
    return session && columnOf(node, alias!) === "session_id"
      ? session
      : super.transformReference(node, queryId);
  }
  protected override transformSelectQuery(
    node: SelectQueryNode,
    queryId?: QueryId,
  ): SelectQueryNode {
    const names = sourceAliases(node);
    this.#hidden.push(...names);
    const select = super.transformSelectQuery(node, queryId);
    this.#hidden.length -= names.length;
    return select;
  }
  substitute<T extends OperationNode>(node: T): T {
    return this.transformNode(node);
  }
}

function selectsEveryColumn(node: SelectQueryNode): boolean {
  return (node.selections ?? []).some(
    ({ selection }) =>
      SelectAllNode.is(selection) ||
      (ReferenceNode.is(selection) && SelectAllNode.is(selection.column)),
  );
}

function resolveLookups(node: SelectQueryNode): SelectQueryNode {
  if (!node.joins?.length || selectsEveryColumn(node)) {
    return node;
  }
  const where = node.where ? conjuncts(node.where.where) : [];
  const lookups = new Map<JoinNode, Lookup>();
  const earlier = new Set((node.from?.froms ?? []).map(sourceAlias));
  for (const join of node.joins) {
    const lookup = readLookup(join, where, earlier);
    if (lookup) {
      lookups.set(join, lookup);
    }
    earlier.add(sourceAlias(join.table));
  }
  for (let changed = true; changed;) {
    changed = false;
    for (const [join, lookup] of lookups) {
      if (!lookup.optional) {
        continue;
      }
      const chained = [...lookups.values()].filter(
        (entry) =>
          columnOf(entry.session, lookup.alias) === "session_id" &&
          references(entry.position, lookup.alias),
      );
      const known = new Set<unknown>([
        lookup.sessionTerm,
        ...chained.map((entry) => entry.sessionTerm),
      ]);
      if (sessionReferences(node, lookup.alias, known)) {
        lookups.delete(join);
        changed = true;
      }
    }
  }
  if (!lookups.size) {
    return node;
  }
  const roots = new Map<string, ReferenceNode>();
  const required = new Map<string, ReferenceNode>();
  for (const lookup of lookups.values()) {
    const session = roots.get(lookup.session.table?.table.identifier.name ?? "") ?? lookup.session;
    roots.set(lookup.alias, session);
    if (!lookup.optional) {
      required.set(lookup.alias, session);
    }
  }
  const substitution = new SessionSubstitution(required);
  const resolved = new Set<OperationNode>([...lookups.values()].map((entry) => entry.sessionTerm));
  const owned = (lookup: Lookup) =>
    BinaryOperationNode.create(
      ReferenceNode.create(ColumnNode.create("session_id"), TableNode.create(lookup.alias)),
      OperatorNode.create("="),
      ownerOf(lookup, roots.get(lookup.alias)!),
    );
  const joins = node.joins.map((join) => {
    const lookup = lookups.get(join);
    const kept = join.on
      ? conjuncts(join.on.on)
          .filter((term) => !resolved.has(term))
          .map((term) => substitution.substitute(term))
      : [];
    const terms = lookup && join.on ? [owned(lookup), ...kept] : kept;
    return {
      ...join,
      table: lookup
        ? AliasNode.create(
            TableNode.create(lookup.relation.table),
            IdentifierNode.create(lookup.alias),
          )
        : join.table,
      ...(terms.length
        ? { on: OnNode.create(terms.reduce((left, right) => AndNode.create(left, right))) }
        : {}),
    };
  });
  const filters = [
    ...node.joins.flatMap((join) => {
      const lookup = lookups.get(join);
      return lookup && !join.on ? [owned(lookup)] : [];
    }),
    ...where.filter((term) => !resolved.has(term)).map((term) => substitution.substitute(term)),
  ];
  const { joins: _joins, where: _where, from, ...rest } = node;
  const substituteClause = (clause: unknown) => {
    if (Array.isArray(clause)) {
      return clause.map((entry: OperationNode) => substitution.substitute(entry));
    }
    if (typeof clause !== "object" || clause === null) {
      return clause;
    }
    // SAFETY: every object-valued select clause is an operation node.
    return substitution.substitute(clause as OperationNode);
  };
  const clauses = Object.fromEntries(
    Object.entries(rest).map(([name, clause]) => [name, substituteClause(clause)]),
  );
  return {
    ...node,
    ...clauses,
    from,
    joins,
    ...(filters.length
      ? { where: WhereNode.create(filters.reduce((left, right) => AndNode.create(left, right))) }
      : {}),
  };
}

/** Session IDs that a query names once in a one-row source and then joins to. */
function namedSessions(node: SelectQueryNode): ReadonlyMap<string, OperationNode> {
  const named = new Map<string, OperationNode>();
  for (const source of node.from?.froms ?? []) {
    if (
      !AliasNode.is(source) ||
      !SelectQueryNode.is(source.node) ||
      source.node.from ||
      source.node.setOperations?.length
    ) {
      continue;
    }
    for (const { selection } of source.node.selections ?? []) {
      if (
        AliasNode.is(selection) &&
        IdentifierNode.is(selection.alias) &&
        selection.alias.name === "session_id" &&
        !SelectQueryNode.is(selection.node) &&
        !referencedTables(selection.node).length
      ) {
        named.set(sourceAlias(source), selection.node);
      }
    }
  }
  return named;
}

function boundSession(
  alias: string,
  terms: readonly OperationNode[],
  local: ReadonlySet<string>,
  named: ReadonlyMap<string, OperationNode>,
): OperationNode | undefined {
  for (const term of terms) {
    if (
      !BinaryOperationNode.is(term) ||
      !OperatorNode.is(term.operator) ||
      term.operator.operator !== "="
    ) {
      continue;
    }
    for (const [own, other] of [
      [term.leftOperand, term.rightOperand],
      [term.rightOperand, term.leftOperand],
    ] as const) {
      const matches =
        columnOf(own, alias) === "session_id" ||
        (local.size === 1 &&
          ReferenceNode.is(own) &&
          !own.table &&
          ColumnNode.is(own.column) &&
          own.column.column.name === "session_id");
      const source = ReferenceNode.is(other) ? other.table?.table.identifier.name : undefined;
      const value = source === undefined ? undefined : named.get(source);
      if (matches && value && columnOf(other, source!) === "session_id") {
        return value;
      }
      if (
        matches &&
        !SelectQueryNode.is(other) &&
        !referencedTables(other).some((name) => !name || local.has(name))
      ) {
        return other;
      }
    }
  }
  return undefined;
}

function localColumn(
  node: OperationNode,
  alias: string,
  local: ReadonlySet<string>,
): string | undefined {
  return (
    columnOf(node, alias) ??
    (local.size === 1 && ReferenceNode.is(node) && !node.table && ColumnNode.is(node.column)
      ? node.column.column.name
      : undefined)
  );
}

/** Position indexes must stay usable: SQLite otherwise prefers the sequence bounds of a whole chat. */
function readsByPosition(
  node: SelectQueryNode,
  terms: readonly OperationNode[],
  alias: string,
  local: ReadonlySet<string>,
): boolean {
  const positioned = (operand: OperationNode) =>
    ["active_position", "message_position"].includes(localColumn(operand, alias, local) ?? "");
  return (
    (node.orderBy?.items ?? []).some((item) => positioned(item.orderBy)) ||
    terms.some(
      (term) =>
        BinaryOperationNode.is(term) &&
        (positioned(term.leftOperand) ||
          positioned(term.rightOperand) ||
          (localColumn(term.leftOperand, alias, local) === "context_eligible" &&
            OperatorNode.is(term.operator) &&
            term.operator.operator === "is")),
    )
  );
}

function readsLastSequence(node: SelectQueryNode, terms: readonly OperationNode[]): boolean {
  const { kind: _kind, from, selections, where: _where, ...rest } = node;
  const [source] = from?.froms ?? [];
  const table = source && from?.froms.length === 1 ? unqualifiedTable(source) : undefined;
  const relation = relations.find((entry) => entry.view === table?.name);
  const [only] = selections ?? [];
  if (!table || !relation || !only || selections?.length !== 1 || terms.length !== 1) {
    return false;
  }
  const value = AliasNode.is(only.selection) ? only.selection.node : only.selection;
  const [operand] = AggregateFunctionNode.is(value) ? value.aggregated : [];
  return (
    AggregateFunctionNode.is(value) &&
    value.func.toLowerCase() === "max" &&
    !value.filter &&
    !value.over &&
    operand !== undefined &&
    localColumn(operand, table.alias, new Set([table.alias])) === relation.seq &&
    Object.values(rest).every((clause) => clause === undefined)
  );
}

function bindSource(
  source: OperationNode,
  terms: readonly OperationNode[],
  local: ReadonlySet<string>,
  postgres: boolean,
  node?: SelectQueryNode,
  named: ReadonlyMap<string, OperationNode> = new Map(),
): OperationNode {
  const table = unqualifiedTable(source);
  const relation = relations.find((entry) => entry.view === table?.name);
  if (!table || !relation) {
    return source;
  }
  const alias = IdentifierNode.create(table.alias);
  const session = boundSession(table.alias, terms, local, named);
  if (!session) {
    /* kysely-allow-raw: Fixed identifiers join every session's ranges to their stored rows. */
    const rows = RawNode.createWithSql(logicalTranscriptRowsSql(relation.table));
    inlinedRows.set(rows, relation.view);
    return AliasNode.create(rows, alias);
  }
  const access =
    node && readsLastSequence(node, terms)
      ? "last"
      : node && !postgres && readsByPosition(node, terms, table.alias, local)
        ? "position"
        : "sequence";
  const rows = boundRowsSql(relation, access, postgres);
  /* kysely-allow-raw: Fixed identifiers bind one session's ranges before its keyed rows. */
  return AliasNode.create(
    RawNode.create(
      [
        postgres ? "(select cast(" : "(select ",
        `${postgres ? " as text)" : ""} as session_id, ${rows.columns} from (select first_seq, end_seq, owner_id from transcript_v2_ranges where session_id = `,
        ` union all select 0, ${LAST_SEQ}, `,
        `) as r${rows.source})`,
      ],
      [session, session, session],
    ),
    alias,
  );
}

function bindSources(node: SelectQueryNode, postgres: boolean): SelectQueryNode {
  const local = new Set(sourceAliases(node));
  const where = node.where ? conjuncts(node.where.where) : [];
  const named = namedSessions(node);
  return {
    ...node,
    ...(node.from
      ? {
          from: {
            ...node.from,
            froms: node.from.froms.map((source) =>
              bindSource(source, where, local, postgres, node, named),
            ),
          },
        }
      : {}),
    ...(node.joins
      ? {
          joins: node.joins.map((join) => ({
            ...join,
            table: bindSource(
              join.table,
              [
                ...(join.on ? conjuncts(join.on.on) : []),
                ...(join.joinType === "LeftJoin" ? [] : where),
              ],
              local,
              postgres,
              node,
              named,
            ),
          })),
        }
      : {}),
  };
}

function usesRowId(value: unknown, aliases: ReadonlySet<string>): boolean {
  if (!value || typeof value !== "object") {
    return false;
  }
  if ("kind" in value && value.kind === "SelectQueryNode") {
    return false;
  }
  if ("kind" in value && value.kind === "ReferenceNode") {
    // SAFETY: Kysely creates nodes with this discriminant only for ReferenceNode values.
    const { table, column } = value as ReferenceNode;
    return (
      ColumnNode.is(column) &&
      column.column.name === "rowid" &&
      (!table || aliases.has(table.table.identifier.name))
    );
  }
  return Object.values(value).some((child) => usesRowId(child, aliases));
}

function assertLogicalColumns(node: SelectQueryNode): void {
  const aliases = new Set(
    [...(node.from?.froms ?? []), ...(node.joins ?? []).map((join) => join.table)].flatMap(
      (source) => {
        const table = unqualifiedTable(source);
        return table && relations.some((entry) => entry.table === table.name) ? [table.alias] : [];
      },
    ),
  );
  const { from: _from, ...clauses } = node;
  if (aliases.size && Object.values(clauses).some((clause) => usesRowId(clause, aliases))) {
    throw new Error("Transcript row IDs belong to stored rows; use the physical query handle");
  }
}

function sessionOperands(
  term: OperationNode,
  alias: string,
  local: ReadonlySet<string>,
): OperationNode[] {
  if (
    !BinaryOperationNode.is(term) ||
    !OperatorNode.is(term.operator) ||
    term.operator.operator !== "="
  ) {
    return [];
  }
  const { leftOperand: left, rightOperand: right } = term;
  return [
    ...(localColumn(left, alias, local) === "session_id" ? [right] : []),
    ...(localColumn(right, alias, local) === "session_id" ? [left] : []),
  ];
}

/** Whether every transcript row a query can read belongs to a chat that stores its whole history. */
function readsWholeChats(
  value: unknown,
  isWhole: (sessionId: string) => boolean,
  outer: ReadonlySet<string> = new Set(),
): boolean {
  if (!value || typeof value !== "object") {
    return true;
  }
  // SAFETY: this lookup only compares identity; other objects are never keys.
  if (inlinedRows.has(value as OperationNode)) {
    return false;
  }
  if (!("kind" in value) || value.kind !== "SelectQueryNode") {
    return Object.values(value).every((child) => readsWholeChats(child, isWhole, outer));
  }
  // SAFETY: Kysely creates nodes with this discriminant only for SelectQueryNode values.
  const node = value as SelectQueryNode;
  const { kind: _kind, from, joins = [], ...clauses } = node;
  if (joins.some(({ joinType }) => !["InnerJoin", "LeftJoin", "CrossJoin"].includes(joinType))) {
    return false;
  }
  const where = clauses.where ? conjuncts(clauses.where.where) : [];
  const sources = [
    ...(from?.froms ?? []).map((source) => ({ source: unwrapProjection(source), terms: where })),
    ...joins.map(({ table, on, joinType }) => ({
      source: unwrapProjection(table),
      terms: [...(on ? conjuncts(on.on) : []), ...(joinType === "LeftJoin" ? [] : where)],
    })),
  ].map(({ source, terms }) => ({ source, terms, alias: sourceAlias(source) }));
  const local = new Set(sources.map(({ alias }) => alias));
  const whole = new Set([...outer].filter((alias) => !local.has(alias)));
  const isWholeSession = (operand: OperationNode): boolean => {
    if (ValueNode.is(operand)) {
      return typeof operand.value === "string" && isWhole(operand.value);
    }
    const alias = ReferenceNode.is(operand) ? operand.table?.table.identifier.name : undefined;
    return alias !== undefined && whole.has(alias) && columnOf(operand, alias) === "session_id";
  };
  for (const [alias, session] of namedSessions(node)) {
    if (isWholeSession(session)) {
      whole.add(alias);
    }
  }
  for (let known = -1; known !== whole.size;) {
    known = whole.size;
    for (const { alias, terms } of sources) {
      if (
        !whole.has(alias) &&
        terms.some((term) => sessionOperands(term, alias, local).some(isWholeSession))
      ) {
        whole.add(alias);
      }
    }
  }
  return (
    sources.every(({ source, alias }) => {
      const name = unqualifiedTable(source)?.name;
      return !relations.some(
        ({ table, view }) => name === view || (name === table && !whole.has(alias)),
      );
    }) &&
    [sources.map(({ source }) => source), joins.map(({ on }) => on), clauses].every((part) =>
      readsWholeChats(part, isWhole, whole),
    )
  );
}

const rewrittenQueries = new WeakSet<SelectQueryNode>();

class TranscriptReads extends TranscriptNodeTransformer {
  readonly #postgres: boolean;
  constructor(postgres: boolean) {
    super();
    this.#postgres = postgres;
  }
  protected override transformFrom(node: FromNode, queryId?: QueryId): FromNode {
    const plain = { ...node, froms: node.froms.map(unwrapProjection) };
    const from = super.transformFrom(plain, queryId);
    return { ...from, froms: from.froms.map(withView) };
  }
  protected override transformJoin(node: JoinNode, queryId?: QueryId): JoinNode {
    const join = super.transformJoin({ ...node, table: unwrapProjection(node.table) }, queryId);
    return { ...join, table: withView(join.table) };
  }
  protected override transformDeleteQuery(
    node: DeleteQueryNode,
    queryId?: QueryId,
  ): DeleteQueryNode {
    return { ...super.transformDeleteQuery(node, queryId), from: node.from };
  }
  protected override transformUpdateQuery(
    node: UpdateQueryNode,
    queryId?: QueryId,
  ): UpdateQueryNode {
    const update = super.transformUpdateQuery(node, queryId);
    const none = new Set<string>();
    return {
      ...update,
      ...(update.from
        ? {
            from: {
              ...update.from,
              froms: update.from.froms.map((source) =>
                bindSource(source, [], none, this.#postgres),
              ),
            },
          }
        : {}),
    };
  }
  protected override transformSelectQuery(
    node: SelectQueryNode,
    queryId?: QueryId,
  ): SelectQueryNode {
    if (rewrittenQueries.has(node)) {
      return node;
    }
    assertLogicalColumns(node);
    const select = bindSources(
      resolveLookups(super.transformSelectQuery(node, queryId)),
      this.#postgres,
    );
    const shared = node.from?.froms.some((source) => {
      const name = unqualifiedTable(source)?.name;
      return relations.some(({ table }) => table === name);
    });
    const rewritten =
      shared && select.endModifiers
        ? { ...select, endModifiers: select.endModifiers.filter((entry) => !isIndexHint(entry)) }
        : select;
    rewrittenQueries.add(rewritten);
    return rewritten;
  }
}

const createSharedReads = (connection: EngineConnection): KyselyPlugin => ({
  transformQuery: ({ node, queryId }) =>
    SelectQueryNode.is(node) &&
    readsWholeChats(node, (sessionId) => storesWholeTranscript(connection, sessionId))
      ? node
      : new TranscriptReads(isPostgresSqlConnection(connection)).transformNode(node, queryId),
  transformResult: async ({ result }) => result,
});

const readers = new WeakMap<Kysely<unknown>, Kysely<unknown>>();

export function getTranscriptKysely<Database>(connection: EngineConnection): Kysely<Database> {
  const db = getNodeSqliteKysely<Database>(connection);
  if (!hasTranscriptV2Storage(connection)) {
    return db;
  }
  // SAFETY: the cached facade adds only the shared-read transform to this connection's own facade.
  const key = db as Kysely<unknown>;
  let reader = readers.get(key);
  if (!reader) {
    reader = key.withPlugin(createSharedReads(connection));
    readers.set(key, reader);
  }
  // SAFETY: the transform preserves each query's selected columns.
  return reader as Kysely<Database>;
}

export function createTranscriptQueryCache<Queries extends object>(
  create: (database: EngineConnection) => Queries,
): (database: EngineConnection) => Queries {
  const physical = createSqliteQueryCache<Queries>(create);
  const shared = createSqliteQueryCache<Queries>(create);
  return (database) => (hasTranscriptV2Storage(database) ? shared : physical)(database);
}

export function transcriptRowOwnerSql(
  connection: EngineConnection,
  sessionId: string,
  seq: RawBuilder<unknown>,
): RawBuilder<string> {
  if (!hasTranscriptV2Storage(connection)) {
    return /* kysely-allow-raw: a bound session ID needs no lookup. */ sql<string>`${sessionId}`;
  }
  return /* kysely-allow-raw: a keyed scalar lookup resolves one position to the session that stores it. */ sql<string>`coalesce((select r.owner_id from transcript_v2_ranges as r where r.session_id = ${sessionId} and r.first_seq <= ${seq} and r.end_seq > ${seq} limit 1), ${sessionId})`;
}

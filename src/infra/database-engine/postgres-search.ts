import { sql, type RawBuilder } from "kysely";
import type { PostgresSqlConnection } from "../sql-connection.js";
import type {
  PostgresTextSearchVersion,
  SearchSchema,
  StoreSearchCapabilities,
} from "./contract.js";
import { getPostgresPhysicalFacts } from "./physical-facts.js";
import { getAdmittedPostgresSchema } from "./postgres-schema.js";
import {
  assertPostgresSearchAdmitted,
  postgresSearchTokenSeparators,
  foldPostgresSearchLiteral,
  postgresSearchFoldExpression,
  rebuildPostgresSearch,
  searchConfig,
  pgSearchName,
} from "./postgres-search-schema.js";
import { bindPostgresVector } from "./postgres-vector.js";
import type { TextIndex, TextQuery } from "./text-contract.js";

type SearchText = (text: RawBuilder<unknown> | string) => RawBuilder<unknown>;
function searchTextFor(
  version: PostgresTextSearchVersion | undefined,
  index: TextIndex,
): SearchText {
  const separators =
    index.table === "session_transcript_fts" && index.fields[0] === "text"
      ? sql`${postgresSearchTokenSeparators}::text COLLATE "C"`
      : postgresSearchTokenSeparators;
  return version === 2 || version === 3
    ? (text) =>
        /* kysely-allow-raw: The constant class and bound text feed the native parser. */ sql`regexp_replace(${text}, ${separators}, ' ', 'g')`
    : (text) => sql`${text}`;
}

function foldQuery(query: TextQuery): TextQuery {
  if (query.kind === "all" || query.kind === "any") {
    return { ...query, clauses: query.clauses.map(foldQuery) };
  }
  if (query.kind === "term" || query.kind === "phrase") {
    return { ...query, text: foldPostgresSearchLiteral(query.text) };
  }
  return query;
}

function tsquery(
  query: TextQuery,
  config: string,
  searchText: SearchText,
  phraseParser = sql`phraseto_tsquery`,
): RawBuilder<unknown> {
  if (query.kind === "contains") {
    throw new Error("Contains is only available on an admitted trigram index");
  }
  if (query.kind !== "term" && query.kind !== "phrase") {
    if (query.clauses.length === 1) {
      return sql`(SELECT ${tsquery(query.clauses[0]!, config, searchText, phraseParser)})`;
    }
    if (query.clauses.every((clause) => clause.kind === "term" || clause.kind === "phrase")) {
      const separator = query.kind === "all" ? " & " : " | ";
      return /* kysely-allow-raw: The recordset contains bound literals; only the closed query-kind selects conjunction. */ sql`coalesce((
        SELECT string_agg('(' || nullif(parsed.value::text, '') ||
          CASE WHEN atom.prefix THEN ':*' ELSE '' END || ')', ${separator})
        FROM json_to_recordset(${JSON.stringify(query.clauses)}::json)
          AS atom(kind text, text text, prefix boolean)
        CROSS JOIN LATERAL (SELECT CASE WHEN atom.kind = 'term'
          THEN plainto_tsquery(${sql.lit(config)}::regconfig, ${searchText(sql`atom.text`)})
          ELSE ${phraseParser}(${sql.lit(config)}::regconfig, ${searchText(sql`atom.text`)})
        END AS value) AS parsed
      ), '')::tsquery`;
    }
    const clauses = query.clauses.map((clause) =>
      tsquery(clause, config, searchText, phraseParser),
    );
    return clauses.length
      ? /* kysely-allow-raw: Only the closed query-kind enum selects an operator. */ sql`(${sql.join(clauses, sql.raw(query.kind === "all" ? " && " : " || "))})`
      : sql`''::tsquery`;
  }
  const parsed =
    query.kind === "term"
      ? sql`plainto_tsquery(${sql.lit(config)}::regconfig, ${searchText(query.text)})`
      : sql`${phraseParser}(${sql.lit(config)}::regconfig, ${searchText(query.text)})`;
  return query.kind === "phrase" && query.prefix
    ? sql`coalesce((nullif(${parsed}::text, '') || ':*')::tsquery, ''::tsquery)`
    : parsed;
}

export function bindPostgresSearch(
  db: PostgresSqlConnection,
  schema: SearchSchema,
): StoreSearchCapabilities {
  assertPostgresSearchAdmitted(db, schema);
  const config = `${pgSearchName(getPostgresPhysicalFacts(db)!.namespace)}.${pgSearchName(searchConfig)}`;
  const extension = pgSearchName(schema.extensionSchema ?? "public");
  const textSearchVersion = getAdmittedPostgresSchema(db)?.postgresTextSearchVersion;
  const nativeLocations = new WeakMap<
    RawBuilder<string>,
    { index: TextIndex; located: RawBuilder<unknown> }
  >();
  const store = {};
  const text = Object.fromEntries(
    Object.entries(schema.text ?? {}).map(([name, index]) => [name, { ...index, store }]),
  );
  const vectors = Object.fromEntries(
    Object.entries(schema.vector ?? {}).map(([name, index]) => [name, { ...index, store }]),
  );
  const relation = (
    index: TextIndex,
    field = textSearchVersion === 3 ? "openclaw_search_folded" : "openclaw_search",
  ) => {
    if (!db.isOpen || index.store !== store) {
      throw new Error("Text index is not admitted to this open store");
    }
    return /* kysely-allow-raw: Identifiers come only from this store's admitted index declaration. */ sql.ref(
      `${index.alias ?? index.table}.${field}`,
    );
  };
  const prepareQuery = (query: TextQuery) => (textSearchVersion === 3 ? foldQuery(query) : query);
  const foldSource = (value: RawBuilder<unknown>) =>
    textSearchVersion === 3
      ? /* kysely-allow-raw: The sealed map and its fixed projection take only the bound source expression. */ sql`(SELECT ${sql.raw(postgresSearchFoldExpression)} FROM (VALUES (${value})) AS fold_input(value))`
      : value;
  const requireQuery = (index: TextIndex, query?: TextQuery) => {
    if (!query) {
      throw new Error("PostgreSQL rank and snippet require the literal search query");
    }
    return tsquery(prepareQuery(query), config, searchTextFor(textSearchVersion, index));
  };
  const vocabulary = (
    normalized: RawBuilder<unknown>,
  ) => /* kysely-allow-raw: Native parsing keeps order, multiplicity and dictionary gaps without the vector's position caps. */ sql`tokens AS MATERIALIZED (
        SELECT token COLLATE "C" AS token, n FROM ts_parse('pg_catalog.default', ${normalized})
          WITH ORDINALITY AS t(kind, token, n)
      ), vocabulary AS MATERIALIZED (
        SELECT token, coalesce(encode(convert_to((tsvector_to_array(to_tsvector(
          ${sql.lit(config)}::regconfig, token)))[1], 'UTF8'), 'hex'),
          CASE WHEN phraseto_tsquery(${sql.lit(config)}::regconfig, 'x ' || token || ' x') = 'x <2> x'::tsquery
               THEN '?' END) AS word FROM (SELECT DISTINCT token FROM tokens) AS spellings
      )`;
  const lexemeStream = (input: RawBuilder<unknown>, searchText: SearchText) =>
    sql`(WITH ${vocabulary(searchText(input))} SELECT string_agg(word, ':' ORDER BY n) FROM tokens JOIN vocabulary USING (token))`;
  const checkedPhrases = (query?: TextQuery) => {
    if (
      (query?.kind !== "all" && query?.kind !== "any") ||
      !query.clauses.every((atom) => atom.kind === "phrase")
    ) {
      return [];
    }
    const positional = query.clauses.filter((atom) => !/^(?:[a-zA-Z]+|[0-9]+)$/.test(atom.text));
    return positional.length && query.kind === "any" ? query.clauses : positional;
  };
  const phrasePatterns = (clauses: readonly TextQuery[], searchText: SearchText) =>
    sql`ARRAY(SELECT ':' || nullif(btrim(${lexemeStream(sql`atom.text`, searchText)}, ':?'), '') ||
      CASE WHEN atom.prefix THEN '' ELSE ':' END FROM (
        SELECT * FROM json_to_recordset(${JSON.stringify(clauses)}::json) AS a(text text, prefix boolean)
        LIMIT ${sql.lit(clauses.length)}
      ) AS atom)`;
  const completePhraseMatch = (
    vector: RawBuilder<unknown>,
    source: RawBuilder<unknown>,
    query: TextQuery,
    searchText: SearchText,
  ): RawBuilder<boolean> => {
    if (query.kind === "all" && query.clauses.some((clause) => clause.kind === "any")) {
      const candidate = /* kysely-allow-raw: Word-level candidates leave adjacency to each group's recheck. */ sql<boolean>`${vector} @@ ${tsquery(query, config, searchText, sql`plainto_tsquery`)}`;
      const groups = query.clauses.map((clause) => {
        const group: TextQuery =
          clause.kind === "any" ? clause : { kind: "all", clauses: [clause] };
        return /* kysely-allow-raw: A clause the parser empties stays optional, as in the combined query. */ sql<boolean>`(numnode(${tsquery(group, config, searchText)}) = 0 OR ${completePhraseMatch(vector, source, group, searchText)})`;
      });
      return /* kysely-allow-raw: Each alternative group keeps its own positional recheck. */ sql<boolean>`(${sql.join([candidate, ...groups], sql` AND `)})`;
    }
    const indexed = /* kysely-allow-raw: Native positional predicate. */ sql<boolean>`${vector} @@ ${tsquery(query, config, searchText)}`;
    const clauses = checkedPhrases(query);
    if ((textSearchVersion !== 2 && textSearchVersion !== 3) || !clauses.length) {
      return indexed;
    }
    const candidate = tsquery(query, config, searchText, sql`plainto_tsquery`);
    const aggregate = query.kind === "all" ? sql`bool_and` : sql`bool_or`;
    const document = sql`CASE WHEN ${source} COLLATE "C" !~ '[^a-z0-9[:space:][:punct:]]|[a-z][0-9]|[0-9][a-z]|[a-z0-9]{128}' THEN
        -- The simple dictionary leaves short lowercase ASCII words and integers unchanged.
        -- Hex 20 is a space and cannot straddle two ASCII letter or digit encodings.
        replace(encode(convert_to(btrim(regexp_replace(${source} COLLATE "C", '[^a-z0-9]+', ' ', 'g')), 'UTF8'), 'hex'), '20', ':')
      ELSE ${lexemeStream(source, (raw) => foldSource(searchText(raw)))} END`;
    return /* kysely-allow-raw: Only position-uncertain candidates are rechecked against their source. */ sql<boolean>`(
      ${vector} @@ ${candidate} AND CASE
        WHEN octet_length(${source}) < 255 THEN ${indexed}
        WHEN octet_length(${source}) < 16383 AND ${indexed} THEN true
        WHEN EXISTS (SELECT FROM unnest(${vector}) AS v WHERE cardinality(v.positions) >= 255
                     OR v.positions[cardinality(v.positions)] = 16383) THEN (
          SELECT coalesce(${aggregate}(CASE WHEN strpos(pattern, '?') > 0
            THEN words COLLATE "C" ~ replace(pattern, '?', '[^:]*') ELSE strpos(words, pattern) > 0 END),
            ${sql.lit(query.kind === "all")})
          FROM (SELECT ':' || ${document} || ':' AS words OFFSET 0) AS doc,
               unnest(${phrasePatterns(clauses, searchText)}) AS p(pattern)
        ) ELSE ${indexed} END)`;
  };
  return {
    text,
    vectors,
    diagnostics: [],
    rebuild: () => rebuildPostgresSearch(db, schema, textSearchVersion),
    fullText: Object.keys(text).length
      ? {
          match(index, rawQuery) {
            const query = prepareQuery(rawQuery);
            const column = relation(index, query.kind === "contains" ? index.fields[0] : undefined);
            const searchText = searchTextFor(textSearchVersion, index);
            if (
              index !== text.transcript &&
              query.kind === "any" &&
              query.clauses.length > 128 &&
              query.clauses.every(
                (clause): clause is Extract<TextQuery, { kind: "phrase" }> =>
                  clause.kind === "phrase" && !clause.prefix,
              )
            ) {
              const phrases = query.clauses.map((clause) => clause.text);
              return /* kysely-allow-raw: Bound literal phrases are matched independently against the admitted vector. */ sql<boolean>`EXISTS (SELECT 1 FROM json_array_elements_text(${JSON.stringify(phrases)}::json) AS search_terms(value) WHERE ${column} @@ phraseto_tsquery(${sql.lit(config)}::regconfig, ${searchText(sql`search_terms.value`)}))`;
            }
            if (query.kind === "contains") {
              if (index.postgres?.mode !== "trigram") {
                throw new Error("Contains requires a declared PostgreSQL trigram index");
              }
              const pattern = `%${query.text.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`;
              return /* kysely-allow-raw: PostgreSQL's literal trigram predicate returns boolean. */ sql<boolean>`${column} ILIKE ${pattern} ESCAPE '\\'`;
            }
            if (index === text.transcript) {
              return completePhraseMatch(
                column,
                relation(index, index.fields[0]),
                query,
                searchText,
              );
            }
            return /* kysely-allow-raw: PostgreSQL's tsvector predicate returns boolean. */ sql<boolean>`${column} @@ ${tsquery(query, config, searchText)}`;
          },
          rank(index, query, options) {
            if (query?.kind === "contains") {
              if (index.postgres?.mode !== "trigram") {
                throw new Error("Contains requires a declared PostgreSQL trigram index");
              }
              return {
                value: /* kysely-allow-raw: The admitted extension ranks a bound literal against its declared field. */ sql<number>`${sql.raw(extension)}.word_similarity(${query.text}, ${relation(index, index.fields[0])})`,
                order: "desc",
                toRank: (raw) => raw,
              };
            }
            const column = relation(index);
            const rankFunction =
              options?.postgres?.rank === "frequency" ? sql`ts_rank` : sql`ts_rank_cd`;
            return {
              value: /* kysely-allow-raw: The closed rank choice selects a native numeric function. */ sql<number>`${rankFunction}(${column}, ${requireQuery(index, query)}, ${options?.postgres?.normalization ?? 2})`,
              order: "desc",
              toRank: (raw) => raw,
            };
          },
          snippet(index, field, maxTokens, query, maxChars = 500) {
            if (maxTokens < 2) {
              throw new Error("PostgreSQL snippets require at least two tokens");
            }
            if (!index.fields.includes(field)) {
              throw new Error(`Text index has no field ${field}`);
            }
            const words = Math.max(1, Math.min(48, Math.trunc(maxTokens)));
            const mark = textSearchVersion === 2 || textSearchVersion === 3 ? "@" : "";
            const options = `StartSel='${mark}', StopSel='${mark}', MaxWords=${words}, MinWords=1, MaxFragments=1, FragmentDelimiter=' … '`;
            const chars = Math.max(1, Math.min(500, Math.trunc(maxChars)));
            const column = relation(index, field);
            if (!mark) {
              return /* kysely-allow-raw: The native headline is bounded text from the admitted field. */ sql<string>`left(ts_headline(${sql.lit(config)}::regconfig, ${column}, ${requireQuery(index, query)}, ${options}), ${chars})`;
            }
            const lead = Math.min(32, Math.floor(chars / 4));
            const coverOptions = `StartSel='@', StopSel='@', MinWords=1, MaxWords=${words}, MaxFragments=0`;
            const split = foldSource(sql`regexp_replace(${column}, '[[:punct:]]', ' ', 'g')`);
            const searchText = searchTextFor(textSearchVersion, index);
            const prepared = query && prepareQuery(query);
            const clauses =
              index === text.transcript && prepared
                ? checkedPhrases(
                    prepared.kind === "all"
                      ? {
                          kind: "all",
                          clauses: prepared.clauses.flatMap((clause) =>
                            clause.kind === "any" ? clause.clauses : [clause],
                          ),
                        }
                      : prepared,
                  )
                : [];
            const recovered = clauses.length
              ? sql`CASE WHEN octet_length(normalized) >= 16383 AND NOT
                  (to_tsvector(${sql.lit(config)}::regconfig, fragment) @@ ${tsquery({ kind: "any", clauses }, config, searchText)}) THEN (
                WITH ${vocabulary(sql`normalized`)}, offsets AS (
                  SELECT n, word, length(token) AS width, sum(length(token)) OVER (ORDER BY n)::int AS stop
                  FROM tokens JOIN vocabulary USING (token)
                ), doc AS (
                  SELECT ':' || string_agg(word, ':' ORDER BY n) || ':' AS words,
                    array_agg(int4range(stop - width + 1, stop + 1) ORDER BY n) AS spans
                  FROM offsets WHERE word IS NOT NULL
                ) SELECT ARRAY[greatest(lower(spans[greatest(1, last_word - ${words} + 1)]),
                    -- Each source character can occupy two UTF-16 units in the displayed preview.
                    lower(spans[first_word]) - CASE WHEN upper(spans[last_word]) - lower(spans[first_word])
                      + ${lead} <= ${Math.floor(chars / 2)} THEN ${lead} ELSE 0 END),
                    upper(spans[last_word]), lower(spans[first_word]), upper(spans[last_word])] FROM doc
                  CROSS JOIN LATERAL (SELECT pattern, CASE WHEN strpos(pattern, '?') > 0
                    THEN regexp_instr(words COLLATE "C", replace(pattern, '?', '[^:]*')) ELSE strpos(words, pattern) END AS hit
                    FROM unnest(${phrasePatterns(clauses, searchText)}) AS p(pattern)
                  ) AS found
                  CROSS JOIN LATERAL (SELECT 1 + regexp_count(left(words, hit - 1), ':') AS first_word) AS start_at
                  CROSS JOIN LATERAL (SELECT first_word + least(${words}, regexp_count(rtrim(pattern, ':'), ':')) - 1 AS last_word) AS end_at
                  WHERE hit > 0 ORDER BY hit LIMIT 1
              ) END`
              : sql`NULL::int[]`;
            const posBounds = sql`(SELECT ARRAY[
              pos + greatest(0, length(replace(split_part(marked, cover, 1), '@', '')) - ${lead}),
              pos + length(fragment),
              coalesce(pos + base + nullif(strpos(target, '@'), 0) - 1, 0),
              coalesce(pos + base + nullif(strpos(target, '@'), 0) - 1 + length(split_part(target, '@', 2)), 0)
            ] FROM (SELECT CASE WHEN cover IS NOT NULL AND strpos(marked, cover) > 0 THEN cover ELSE marked END AS target,
              CASE WHEN cover IS NOT NULL AND strpos(marked, cover) > 0
                THEN length(replace(split_part(marked, cover, 1), '@', '')) ELSE 0 END AS base) AS m)`;
            const located = sql`(
              WITH input AS MATERIALIZED (SELECT ${split} AS normalized, ${requireQuery(index, query)} AS q),
              headline AS MATERIALIZED (SELECT normalized, q, ts_headline(${sql.lit(config)}::regconfig,
                normalized, q, ${options}) AS marked FROM input),
              passage AS (SELECT *, replace(marked, '@', '') AS fragment FROM headline),
              located AS MATERIALIZED (
                -- Only trust a literal passage between separators or source edges: the same text
                -- inside a longer word is not the native token occurrence. Otherwise use its marks.
                SELECT passage.*, CASE WHEN (substr(normalized, candidate.pos - 1, 1) ||
                  substr(normalized, candidate.pos + length(fragment), 1)) COLLATE "C" !~ '[^[:space:]]'
                  THEN candidate.pos ELSE 0 END AS pos FROM passage
                CROSS JOIN LATERAL (SELECT strpos(normalized, fragment) AS pos OFFSET 0) AS candidate
              ),
              focus AS MATERIALIZED (SELECT *, ${recovered} AS recovered, CASE WHEN pos = 0 OR length(fragment) > ${chars}
                THEN ts_headline(${sql.lit(config)}::regconfig, CASE WHEN pos = 0 THEN normalized ELSE fragment END,
                  q, ${coverOptions}) END AS cover FROM located),
              bounds AS MATERIALIZED (SELECT coalesce(recovered, CASE WHEN pos > 0 THEN ${posBounds}
              ELSE (
                -- A dropped token can join its neighbors in the headline. Align whole marked words,
                -- including the native cover, before restoring positions in the original field.
                WITH tokens AS MATERIALIZED (
                  SELECT n, length(token) AS width, ts_headline(${sql.lit(config)}::regconfig,
                    token, q, ${"HighlightAll=true, StartSel='@', StopSel='@'"}) AS kept
                  FROM ts_parse('pg_catalog.default', normalized) WITH ORDINALITY AS t(kind, token, n)
                ), selected AS (SELECT CASE WHEN strpos(marked, cover) > 0 THEN marked ELSE cover END AS section),
                span AS (SELECT section, strpos((SELECT string_agg(kept, '' ORDER BY n) FROM tokens), section) AS first FROM selected),
                offsets AS (SELECT sum(width) OVER w AS source_end, width, sum(length(kept)) OVER w AS kept_end
                  FROM tokens WINDOW w AS (ORDER BY n ROWS UNBOUNDED PRECEDING))
                SELECT ARRAY[greatest(min(source_end - width + 1) FILTER (WHERE kept_end >= first),
                    min(source_end - width + 1) FILTER (WHERE kept_end >= first + strpos(section, cover) - 1) - ${lead})::int,
                  (min(source_end) FILTER (WHERE kept_end >= first + length(section) - 1) + 1)::int,
                  coalesce(min(source_end - width + 1) FILTER (WHERE kept_end >= first + strpos(section, cover) - 1 + nullif(strpos(cover, '@'), 0) - 1)::int, 0),
                  coalesce((min(source_end - width + 1) FILTER (WHERE kept_end >= first + strpos(section, cover) - 1 + nullif(strpos(cover, '@'), 0) - 1) + length(split_part(cover, '@', 2)))::int, 0)]
                FROM span, offsets
              ) END) AS span FROM focus)
              SELECT span[1] AS pos, substr(${column}, span[1], least(${chars}, span[2] - span[1])) AS snippet,
                CASE WHEN span[3] >= span[1] THEN span[3] - span[1] END AS match_start,
                CASE WHEN span[3] >= span[1] AND span[4] >= span[3] THEN span[4] - span[1] END AS match_end
              FROM bounds
            )`;
            const excerpt = /* kysely-allow-raw: The native range selects bounded text from the admitted field. */ sql<string>`(SELECT snippet FROM ${located} AS native_excerpt)`;
            if (field === index.fields[0]) {
              nativeLocations.set(excerpt, { index, located });
            }
            return excerpt;
          },
          postgresLocatedSnippet(index, excerpt, lineQuery, maxLines) {
            const column = relation(index, index.fields[0]);
            const searchText = searchTextFor(textSearchVersion, index);
            const lineVector = sql`to_tsvector(${sql.lit(config)}::regconfig, ${foldSource(searchText(sql`line.body`))})`;
            const native = nativeLocations.get(excerpt);
            const located =
              native?.index === index
                ? native.located
                : sql`(
              WITH e AS MATERIALIZED (SELECT ${excerpt} AS snippet)
              SELECT snippet, nullif(strpos(${column}, nullif(snippet, '')), 0) AS pos,
                NULL::int AS match_start, NULL::int AS match_end FROM e)`;
            if (maxLines <= 0) {
              return /* kysely-allow-raw: One bounded native excerpt per selected hit with its first match offsets. */ sql<string>`(SELECT json_build_object('snippet', snippet, 'matchStart', match_start, 'matchEnd', match_end)::text FROM ${located} AS native_excerpt)`;
            }
            return /* kysely-allow-raw: One bounded native excerpt per selected hit; only its matching line ordinals leave the database. */ sql<string>`(
              WITH located AS MATERIALIZED ${located}, passage AS MATERIALIZED (
                SELECT snippet, match_start, match_end, left(${column}, pos - 1) AS preceding,
                       split_part(substr(${column}, pos + length(snippet)), chr(10), 1) AS tail
                FROM located
              )
              SELECT json_build_object('snippet', snippet,
                'matchStart', match_start, 'matchEnd', match_end,
                'firstLine', length(preceding) - length(replace(preceding, chr(10), '')),
                'lines', ARRAY(SELECT line.n - 1 FROM string_to_table(
                  split_part(preceding, chr(10), -1) || snippet || tail, chr(10)
                ) WITH ORDINALITY AS line(body, n)
                CROSS JOIN LATERAL (SELECT ${lineVector} AS vector OFFSET 0) AS parsed_line
                WHERE ${completePhraseMatch(sql`parsed_line.vector`, sql`line.body`, prepareQuery(lineQuery), searchText)}
                ORDER BY line.n LIMIT ${maxLines})
              )::text FROM passage)`;
          },
          identity: (index) =>
            /* kysely-allow-raw: The declared source identity is the native numeric row identity. */ sql<number>`${relation(index, index.postgres!.identity)}`,
          allocatedIdentity() {
            throw new Error("PostgreSQL insert identities must use RETURNING");
          },
        }
      : null,
    vector:
      schema.mode === "keyword-only" || !Object.keys(vectors).length
        ? null
        : bindPostgresVector(db, store, schema),
  };
}

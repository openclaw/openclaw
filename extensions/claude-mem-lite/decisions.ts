// SPDX-License-Identifier: Apache-2.0
// Adapted from Claude-Mem Lite 0.7 for OpenClaw. See THIRD_PARTY_NOTICES.md.
import { extract } from "./capture.js";
import { measurementHints } from "./dimensions.js";
import neighbors from "./neighbors.json" with { type: "json" };
import { Relationships } from "./relationships.js";
import { selectVersions, correction } from "./temporal.js";

// Static, centered BGE word similarities from Claude-Mem Lite 0.7.
// No raw user text, cross-scope statistics, or remote inference at runtime.
const graph: Record<string, Record<string, number>> = neighbors;
const noise = new Set(
  "a an the and or of for in is on to with at from are do did does has have had be been will would should can could tell me us i our my we you your please just give show list what which why when how who was were that this about use uses using prefer preferred like chose choose chosen decided picked selected made make set decision decisions choice choices change changes changed current currently latest now today new newest last previously previous prior before old originally original first initially initial came both all history timeline then still again project remember remind".split(
    " ",
  ),
);
const words = (s: string) =>
  s
    .toLowerCase()
    .replace(/[’']s\b/g, "")
    .match(/[\p{L}\p{N}_+-]+/gu) ?? [];
const unique = (tokens: string[]) => [...new Set(tokens)];
function stems(w: string) {
  if (w.length < 5) {
    return w;
  }
  return w.replace(/ies$/, "y").replace(/(?<!s)s$/, "");
}

// Prefer explicit grammatical roles to expansion of isolated ambiguous words.
// Related query phrases can retrieve a field but never define its identity.
const roles: [RegExp, string][] = [
  [
    /\b(?:db|database|dbms|datastore|data store|storage engine|persistent records|persistent data|persistence layer)\b/i,
    "database datastore storage",
  ],
  [
    /\b(?:where|hosted|location|region|server location|hosting city|located)\b/i,
    "region location city",
  ],
  [/\b(?:venue|where .*meet(?:ing)?|gather|meeting place|held at)\b/i, "venue"],
  [
    /\b(?:queue|message (?:broker|bus)|event bus|asynchronous events|messaging system)\b/i,
    "queue bus broker",
  ],
  [/\b(?:ship|go live|release|deploy|launch)\b/i, "shipping release launch"],
  [/\b(?:language|written in|coded in)\b/i, "language"],
  [/\b(?:toolkit|library|framework|built with)\b/i, "framework library"],
  [/\b(?:invoice in|currency|denominated|money)\b/i, "currency"],
  [/\b(?:price|budget|how much|cost|spending|spend)\b/i, "cost price budget"],
  [/\b(?:due|deadline|due date)\b/i, "deadline due"],
  [/\b(?:contact|poc|reach out|in touch)\b/i, "contact"],
  [/\b(?:lead|owns?|responsib\w*|in charge|ownership)\b/i, "owner lead responsible"],
  [/\b(?:coordinat\w+|organiz\w+|organis\w+)\b/i, "coordinator organizer"],
  [/\b(?:colour|color|hue|shade|palette)\b/i, "color colour"],
  [/\b(?:typeface|typography|font)\b/i, "font"],
  [/\b(?:revise\w*|edit\w*|proofread\w*)\b/i, "editor"],
  [/\b(?:file type|format|receive a copy|delivered as)\b/i, "format"],
  [/\b(?:start|begins?|kick off|kicks off)\b/i, "start opening"],
  [/\b(?:eat\w*|food|meal|catering)\b/i, "meal food"],
  [/\b(?:how many|capacity|seats|fit)\b/i, "capacity"],
  [/\b(?:courier|carrier|transports?|delivers?)\b/i, "carrier courier"],
  [/\b(?:warehouse|inventory|stockroom)\b/i, "warehouse"],
  [/\b(?:packaging|wrap\w*|packed)\b/i, "packaging"],
  [/\b(?:cutoff|orders? arrive|last (?:date|time))\b/i, "cutoff"],
  [/\b(?:suppl\w+|vendor|procurement)\b/i, "supplier vendor"],
  [/\b(?:backups?|snapshots?)\b/i, "backup"],
  [/\b(?:frequency|how often|cadence|interval)\b/i, "interval frequency"],
  [/\b(?:support|assistance|service level)\b/i, "support"],
  [/\b(?:tier|level|support plan)\b/i, "tier level"],
  [/\b(?:alert\w*|notifications?|notify)\b/i, "notification alert"],
];

export function parse(text: string, learn = true) {
  const parsed = extract(learn ? correction(text) : text);
  if (!parsed) {
    return;
  }
  const { key, value } = parsed;
  const literal = unique(words(key).filter((t) => !noise.has(t)));
  if (!literal.length || !value.trim() || value.length > 140) {
    return;
  }
  const prefix = key.match(/^(?:[\p{Lu}\d][\p{L}\p{N}_-]*\s+)+(?=\p{Ll})/u);
  const parts = prefix ? unique(words(prefix[0]).filter((t) => !noise.has(t))) : [];
  const count =
    literal.length > 1 && /^\p{Lu}/u.test(key)
      ? Math.min(literal.length - 1, Math.max(1, parts.length))
      : 0;
  const entity = count ? literal.slice(0, count).join(" ") : undefined;
  const field = literal.slice(count);
  return {
    text,
    entity,
    field,
    literal,
    value: value.trim().toLowerCase(),
    key: literal.join(" "),
  };
}

type Fact = NonNullable<ReturnType<typeof parse>>;
export type Timeline = Map<string, Fact[]>;
const graphs = new WeakMap<Timeline, Relationships<Fact>>();
export function record(index: Timeline, fact: Fact) {
  const chain = index.get(fact.key) ?? [];
  if (chain.at(-1)?.value !== fact.value) {
    chain.push(fact);
  }
  index.set(fact.key, chain);
  const links = graphs.get(index) ?? new Relationships<Fact>();
  links.add(chain);
  graphs.set(index, links);
}

function related(a: string, b: string) {
  if (!Object.hasOwn(graph, a) || !Object.hasOwn(graph, b)) {
    return 0;
  }
  return Math.max(graph[a]?.[b] ?? 0, graph[b]?.[a] ?? 0) / 100;
}

export function recallNotes(
  index: Timeline,
  q: string,
  options: { adaptive?: boolean; relations?: boolean } = {},
) {
  const via = options.relations === false ? undefined : graphs.get(index)?.lookup(q);
  if (via) {
    return via;
  }
  const adaptive = options.adaptive !== false;
  const literal = unique(words(q).filter((t) => !noise.has(t)));
  if (!literal.length) {
    return [];
  }
  const queryWords = " " + words(q).join(" ") + " ";
  const exact = new Set(literal),
    stemmed = new Set(literal.map(stems));
  const hints = new Set(roles.filter(([re]) => re.test(q)).flatMap(([, s]) => s.split(" ")));

  const measure = measurementHints(q);
  const multi = /\b(?:and|both|compare|versus|vs|each|between)\b|,/i.test(q);
  const ranked = [];
  for (const chain of index.values()) {
    const fact = chain.at(-1);
    if (!fact) {
      continue;
    }
    if (fact.entity && !queryWords.includes(" " + fact.entity + " ")) {
      continue;
    }
    // Only field evidence may be approximate. Require the literal entity even
    // for fuzzy matches and require stronger signals for unqualified facts.
    let weight = 0,
      raw = 0,
      best = 0;
    for (const field of fact.field) {
      let similarity = 0;
      if (exact.has(field)) {
        similarity = 1;
        raw++;
      } else if (stemmed.has(stems(field))) {
        similarity = 0.95;
      } else if (hints.has(field)) {
        similarity = 0.88;
      } else if (fact.entity) {
        for (const term of literal) {
          if (term === fact.entity) {
            continue;
          }
          similarity = Math.max(similarity, related(field, term));
        }
      }
      best = Math.max(best, similarity);
      weight += similarity;
    }
    const coverage = weight / fact.field.length;
    const full = raw === fact.field.length;
    const phrase = q.toLowerCase().includes(fact.field.join(" "));
    // Strong entity + field matches survive unrelated modifiers. Do not fill
    // the context budget with weaker matches when a single setting is sought.
    if (!fact.entity && !full) {
      continue;
    }
    if (!fact.entity && fact.literal.length === 1 && literal.length > 1) {
      continue;
    }
    // Two independent weak signals can justify a second look when
    // the subject is exact. A lone semantic neighbor needs stronger support.
    const dimension = fact.entity ? measure(fact.field, fact.value) : 0;
    const supported =
      adaptive &&
      fact.entity &&
      best >= 0.42 &&
      coverage >= 0.35 &&
      (raw > 0 || weight - best >= 0.28);
    if (
      !dimension &&
      !supported &&
      (best < (adaptive ? 0.56 : 0.53) ||
        (coverage < 0.52 && !(best >= 0.86 && fact.field.length === 2)))
    ) {
      continue;
    }
    const lexical = coverage * 0.56 + best * 0.29 + Number(full) * 0.09 + Number(phrase) * 0.06;
    const score = Math.max(lexical, dimension + Math.min(0.08, coverage * 0.1));
    ranked.push({ chain, score, fact });
  }
  ranked.sort((a, b) => b.score - a.score || b.fact.field.length - a.fact.field.length);
  if (
    adaptive &&
    !multi &&
    ranked[0] &&
    ranked[1] &&
    ranked[0].score < 0.7 &&
    ranked[0].score - ranked[1].score < 0.06
  ) {
    return [];
  }
  // Prefer exact attributes over a loosely related measurement elsewhere in the question.
  if (ranked.some((r) => r.score >= 0.94)) {
    for (let i = ranked.length - 1; i >= 0; i--) {
      const candidate = ranked[i];
      if (!candidate) {
        continue;
      }
      if (
        candidate.score < 0.94 &&
        candidate.fact.entity &&
        measure(candidate.fact.field, candidate.fact.value) &&
        !candidate.fact.field.some((w) => exact.has(w))
      ) {
        ranked.splice(i, 1);
      }
    }
  }
  const selected: typeof ranked = [];
  for (const match of ranked) {
    const top = selected[0];
    if (top) {
      if (
        !multi ||
        match.score < Math.max(adaptive ? 0.47 : 0.6, top.score - (adaptive ? 0.46 : 0.32))
      ) {
        continue;
      }
      if (
        selected.some(
          (x) =>
            x.fact.entity === match.fact.entity &&
            match.fact.field.some((t) => x.fact.field.includes(t)),
        )
      ) {
        continue;
      }
    }
    selected.push(match);
    if (selected.length === 3) {
      break;
    }
  }
  // Round-robin across entities before adding extra versions from any one.
  const lists = selected.map((x) => {
    // A field name such as "last name" or "previous address" is not itself a time request.
    const terms = x.fact.field.join(" ");
    const intent = q.toLowerCase().replace(/\blast name\b/g, "surname");
    return selectVersions(
      x.chain,
      terms.includes(" ") ? intent.replaceAll(terms, "attribute") : intent,
    );
  });
  const result: string[] = [];
  for (let i = 0; i < 3; i++) {
    for (const chain of lists) {
      const item = chain[i];
      if (item) {
        result.push(item.text);
      }
    }
  }
  return result.slice(0, 3);
}

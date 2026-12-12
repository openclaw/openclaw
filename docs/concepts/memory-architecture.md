---
summary: "End-to-end architecture of OpenClaw memory: tiers, provenance, recall lanes, the user model, and standing intents"
title: "Memory architecture"
sidebarTitle: "Memory architecture"
read_when:
  - You want the complete picture of how OpenClaw memory works end to end
  - You want to understand why memory behaves differently for trusted and untrusted content
  - You are deciding which memory surface a new feature or plugin should write to
---

Memory Core, OpenClaw's default memory plugin, uses plain files and one SQLite
index, organized into tiers with different trust levels, write rules, and injection behavior. This
page explains the whole system: what gets written where, how content earns its
way into long-term memory, how recall works on every turn, and how the system
defends itself against junk and poisoning.

Other selected memory plugins can own their storage and save pre-compaction
context through their tools. Their flush receives the source turn's memory
audience and sandbox state; the file and backfill pipeline below describes
Memory Core. See [Automatic memory flush](/concepts/memory#automatic-memory-flush).

If you want task-oriented guides instead, start with
[Memory overview](/concepts/memory), [Dreaming](/concepts/dreaming),
[Active memory](/concepts/active-memory),
[User model](/concepts/user-model), and
[Standing intents](/concepts/standing-intents).

## Design principles

Five rules shape everything below:

1. **No hidden state.** The model only remembers what is written to files in
   the agent workspace. Every memory surface is inspectable and editable with
   a text editor.
2. **Writing is the hard part.** Retrieval over notes files is competitive
   with far heavier designs; what degrades memory systems is unreliable
   write-time curation. Long-horizon evaluations consistently show that what
   was written matters more than how it is indexed (LongMemEval,
   arXiv:2410.10813). OpenClaw therefore moves curation off the busy reply
   path and into a dedicated background pass.
3. **The write path is the security boundary.** Content-level scanning of
   memory cannot catch poisoned facts reliably, so OpenClaw enforces
   provenance at write time and gates promotion structurally instead of
   trying to detect bad memories later.
4. **Fixed checks, model judgment inside them.** Scoring, thresholds,
   eligibility, matching, and lifecycle use fixed code rules. The language
   model is used where language judgment is genuinely needed, always inside
   bounds that fixed code rules enforce.
5. **Failures never block replies.** Every memory step in the reply path has
   a timeout, a fallback, or both. A memory subsystem that is down degrades
   recall quality; it never eats a turn.

## The tier model

| Tier         | Surface                                                 | Written by                                          | Injected                                               |
| ------------ | ------------------------------------------------------- | --------------------------------------------------- | ------------------------------------------------------ |
| Instructions | `AGENTS.md` and workspace instruction files             | Human only                                          | Always, at session start                               |
| Curated core | `MEMORY.md`, `USER.md`                                  | Direct user request                                 | At session start when provenance is eligible; budgeted |
| Episodic     | `memory/YYYY-MM-DD.md` daily notes, session transcripts | Agent during work; memory flush; transcript capture | On recall; not at session start                        |
| Prospective  | Standing intents (SQLite) and cron jobs                 | `intent` tool; scheduled tasks                      | Only when a trigger fires                              |
| Review       | `DREAMS.md`, dreaming reports                           | Retained output and explicit backfill               | Never; for human reading                               |

The boundary that matters most is between the **curated core** and the
**episodic** tier. Curated files are small, normally in context when their
provenance is eligible, and written only through gated consolidation. Episodic
files are large, append-friendly, and retrieved through search tools or
Active Memory rather than loaded at session start. With
`memory.search.rememberAcrossConversations` enabled and Active Memory on,
relevant excerpts from the same agent's other recognized private conversations
can inform reply context before generation. See
[Remember across conversations](/concepts/active-memory/enabling#remember-across-conversations)
for eligibility and privacy boundaries. Nothing crosses from episodic to curated
without passing the promotion gates described below.

## Provenance: every memory knows where it came from

Every entry in the memory index carries provenance metadata stored as SQLite
columns the model cannot write through prose:

- **Origin class** is a closed set: `owner` (typed by the owner in a trusted
  channel), `agent` (derived by the agent from owner content), `untrusted`
  (derived from external content such as web pages, tool output, or non-owner
  participants in group chats), and `system` (runtime instructions such as heartbeat
  prompts and cron preambles).
- **Session kind** records whether the source session was interactive, cron,
  heartbeat, or a sub-agent run.
- **Observed timestamp and supersession key** date each fact and identify its
  lineage so newer observations can supersede older ones instead of
  accumulating beside them.

Classification is conservative: content whose provenance cannot be determined
is treated as `untrusted` if externally derived and `system` if it contains runtime instructions.
It is never defaulted to `owner`.

Two hygiene rules use this metadata to stop the classic failure modes of
always-on agents, where production audits have found the overwhelming
majority of auto-captured memories to be restatements of runtime instructions, heartbeat
noise, and recall feedback loops:

- **Session-kind gating.** Cron, heartbeat, and sub-agent sessions do not
  produce durable memory candidates. They can write task artifacts, but
  nothing they emit is eligible for promotion.
- **Recall-loop prevention.** Content that was injected into context from
  memory (bootstrap files, search results, recalled transcript excerpts) is
  structurally marked and never re-extracted as a new memory. A fact recalled
  one hundred times stays one fact.

Beyond per-chunk trust metadata, automatic session ingestion records source
sessions for its staged entries. Consolidation carries those origins forward,
so `openclaw memory forget` can remove tracked entries derived from selected
sessions and exclude those session IDs from future ingestion. Separately,
admission policy can exclude matching sources from session backfill.
Neither control covers every workspace write or retained copy; see the
coverage, retained-data boundaries, and operator workflow in
[Memory provenance and deletion](/concepts/memory-provenance).

## Trust boundaries and limits

Workspace memory files are inside the operator trust boundary: any process
that can edit them already controls the agent workspace, so handwritten notes
remain promotion-eligible without extra authentication. Session provenance is
classified from the sender, while a memory flush records the least-trusted
class for the whole file; trusted lines in a downgraded file intentionally lose
promotion eligibility so untrusted content cannot ride a trusted file hash.

Content origin also propagates within a turn. A tool result or execution error
with a network marker taints the rest of the turn. Subsequent assistant messages
carry the taint, and memory classification treats them as `untrusted` even in
an owner turn. A local file read adds no taint of its own.

A new user turn starts with fresh provenance. A follow-up that steers an active
run keeps that run's taint for tracked file writes.
See [Freeform edits and quarantine](/concepts/memory-provenance#freeform-edits-and-quarantine)
for the tools that affect writes to `MEMORY.md` and `USER.md`.

## The write path

Agents write curated memories and daily notes through the normal file tools.
Pre-compaction flush saves unwritten context into daily notes. Explicit session
backfill imports retained history with provenance and duplicate protection.
Stock OpenClaw does not automatically consolidate or promote those notes.

Session indexing coalesces transcript notifications over a five-second window.
The background worker reads appended events since its last retained snapshot;
rewrites and resets rebuild that snapshot. Each source publication batches new
chunks, embeddings, and search metadata in one transaction, retaining unchanged
chunks. A completed turn becomes searchable when that background pass finishes,
normally after the coalescing window plus embedding time. Searches made earlier
can still see the previous index.

## Retired Dreaming

The bundled background consolidation pipeline has been removed. Existing
transcripts, notes, and promoted memories remain intact. See
[Dreaming retirement](/concepts/dreaming) for the one-time output choice.

## Recall: two lanes

Recall is split by cost. The default lane is rule-based and adds no
latency; the escalation lane runs a real sub-agent and is reserved for turns
that need it.

### Lane 1: always on, zero model calls

Three mechanisms run on eligible turns with no model involvement:

- **Bootstrap injection.** When a memory runtime is selected, `MEMORY.md` and
  `USER.md` load at session start only when that runtime classifies their
  provenance as eligible. Ineligible, missing, or unsupported classifications
  are omitted from automatic context but remain available through explicit
  memory tools. With no selected memory runtime, bootstrap behavior is unchanged.
  Eligible files refresh per turn within budgets so long-lived sessions pick up
  consolidation results without restarting.
- **Ranked search.** `memory_search` scores hybrid relevance multiplied by
  an exponential recency decay (30-day half-life) and an importance
  multiplier. Importance (1 to 10) is assigned once at write time by
  writers that already have a model in the loop; entries without it rank
  neutrally. Retrieval ranked by recency, importance, and relevance needs
  no query-time model call when importance is scored at write time — the
  design result established by Generative Agents (arXiv:2304.03442).
- **Trigger injection.** Writers can attach short trigger phrases to
  entries describing when they are relevant. Each inbound message runs a
  fast lexical and vector prefilter against those triggers; entries that
  match strongly (score at or above 0.65) are injected as a compact hidden
  context block, at most three per turn.

Writers store both signals as trailing comments on the same `MEMORY.md` or
`USER.md` entry line:

```markdown
- Keep the gateway on loopback. <!-- trigger: gateway setup, network safety --> <!-- importance: 9 -->
```

Trigger phrases are comma- or semicolon-separated. A trigger word matches a
whole word of the message; a word containing CJK (Han, Hiragana, Katakana,
or Hangul) matches anywhere in the message, because Chinese and Japanese do
not separate words with spaces and Korean attaches particles to words.
One-character words are ignored. Importance is an integer from 1 to 10. When
either annotation is absent, the index keeps its column `NULL`, so older
entries remain neutral and never become trigger candidates until a writer
adds metadata.

Auto-injection is restricted to the curated tier. Entries from `MEMORY.md`
and `USER.md` qualify; daily notes and transcripts never auto-inject,
regardless of match strength. They remain reachable only through the
explicit search tools or the escalation lane. This restriction is a
security property, not a tuning choice: it keeps unvetted content out of
the prompt on ordinary turns.

### Lane 2: escalation

The blocking recall sub-agent from [Active memory](/concepts/active-memory)
is the deep lane: a real agent turn that can search and read across
conversation history, including cross-conversation transcript recall where
`rememberAcrossConversations` allows it. By default it runs only when two
fixed conditions hold:

1. The message shows recall intent: explicit references to the past,
   temporal phrasing, or direct questions about prior decisions or
   conversations.
2. Lane 1 produced no strong hit.

Temporal and multi-hop questions are exactly where flat retrieval is
weakest (LongMemEval, arXiv:2410.10813), so the expensive lane spends its
latency where it plausibly buys recall quality. `mode: "always"` restores
unconditional pre-reply recall; `mode: "off"` disables the lane.

## Project-scoped memory

Repository work adds a second retrieval boundary alongside provenance. When a
turn runs inside a Git repository with `memory-core` selected, memory written by
that work carries a trailing project annotation:

```markdown
- Use the release helper for package validation. <!-- project: github.com/openclaw/openclaw -->
```

The identity comes from the normalized `origin` remote, so ordinary clones and
linked worktrees of the same repository converge on one key. Forks intentionally
remain separate because their remotes name different repositories. A repository
without an `origin` uses its absolute root path instead. The resolved identity is
cached for the process lifetime; semicolons are escaped so one key cannot become
multiple list entries, and recall never starts Git once per message.

Project scope changes ranking and automatic injection without partitioning the
files. Each session keeps up to four recently active repository keys in
most-recent-first order. Preparing a repository moves its key to the front and
evicts the least-recent key beyond that cap. This set is ephemeral runtime
state: it is not persisted or restored, so a new session or process starts with
an empty set. The current repository identity remains a separate prepared fact
used for write annotations; new repository-specific memories receive only that
current key, not the whole active set. OpenClaw passes that key to memory prompt
sections as `projectKey`, and `memory-core` owns the instruction that asks the
agent to add the annotation. Other memory providers receive the same key but get
no annotation instruction from core, so they can store project scope in their
own format. Ranked search boosts entries from any
repository in the active set, mildly demotes entries from another repository,
and leaves untagged memory neutral. Trigger injection is stricter: a tagged
entry is eligible only while every project key on that entry is in the active
set. Each full turn also gets a compact, separately budgeted project-memory
block built from curated entries for the active repositories. All retained keys
have the same boost; recency only controls promotion and eviction. `USER.md` and
standing intents remain user-level and are never project-scoped.

This matters most for a many-repository worker: a build workaround learned in
one codebase should not silently steer work in another. In one continuous
repository session, the annotation is mostly invisible; ranking and bootstrap
refresh preserve the same learned context across compaction. A
session that moves to another repository keeps both repositories active until
recency eviction, while a sub-agent derives its own active set rather than
inheriting its parent's. A session that starts outside a repository retains the
previous global behavior; leaving a repository does not clear keys already
active in that session.

The boundary follows the same research result as the rest of recall: selective,
query-relevant context outperforms indiscriminate history as sessions and
corpora grow (LongMemEval, arXiv:2410.10813). Project identity is therefore a
rule-based eligibility and ranking signal, not another model judgment or a
new configuration surface.

## The user model

`USER.md` is a separate curated file for the user model: stable
preferences, communication style, relationships, active projects. It exists
apart from `MEMORY.md` because preference adherence and fact recall fail
differently. Benchmarks show that models stop applying a preference that is
merely present in context after a handful of turns, while restating the
relevant directive near the query restores adherence better than heavier
retrieval or self-critique machinery (PrefEval, ICLR 2025).

The format contract follows from that evidence:

- Entries are imperative directives: "Always", "Never", "Prefer" — not
  observations about what the user once said.
- Each entry carries status metadata: date observed, active or superseded.
- Updates supersede in place. A changed preference rewrites the directive;
  it never appends a contradicting one, because append-only preference
  history reliably causes models to answer from the stale value.

See [User model](/concepts/user-model) for the full contract.

## Standing intents: prospective memory

Remembering to act is a different faculty from remembering facts, and
storing intentions as prose in a memory file is the least reliable design
available: prospective recall degrades sharply with context length even
while retrospective recall stays near perfect, and models cannot be trusted
to re-infer cancellation (TriggerBench, arXiv:2606.23459; ProEvent-class
event benchmarks). OpenClaw therefore compiles intentions out of the model:

- **Time-based intents** ("remind me Friday") become cron jobs via
  [scheduled tasks](/automation/cron-jobs) at the moment they are uttered.
- **Event-based intents** ("when the release comes up, mention the
  changelog") go into a per-agent SQLite table via the `intent` tool, with
  machine-checkable trigger fields: keywords, an optional trigger
  embedding, channel and sender scope, expiry, fire budget, cooldown.
  Every inbound message runs a rule-based prefilter against armed
  intents; a hit injects the intent as hidden context for the reply. No
  model call happens in the matching path.
- **Aspirations** that cannot be compiled stay in Markdown, tagged with
  review dates for later review.

Lifecycle is explicit state — pending, armed, fired, done, cancelled,
expired — and anti-nagging is structural: default cooldown of 24 hours, a
default budget of 3 fires, expiry after 90 days, and at most 3 intents
injected per turn. See [Standing intents](/concepts/standing-intents).

## The security model

Memory is the persistence layer an injection attack wants: plant an
instruction once, have it re-injected forever. Memory poisoning is a
recognized attack class (OWASP Agentic Applications ASI06; memory injection
research such as MINJA, arXiv:2503.03704), and detection-based defenses
measure poorly. OpenClaw defends structurally:

- **Unforgeable provenance.** Origin labels live in SQLite columns written
  by classification code, never parsed out of memory text. Prose claiming
  to be from the owner does not make it owner content.
- **Quarantine by tier.** Untrusted-origin content can be stored, indexed,
  and explicitly searched, but it is structurally barred from the curated
  core and from auto-injection. The only paths into the prompt for
  untrusted content are explicit tool calls and the escalation lane, both
  of which wrap results in untrusted-content framing.
  Tracked file writes preserve their provenance and forgetting boundaries.
  Retiring Dreaming does not relax existing recall or user-data access policies.

## Configuration map

Memory architecture is mostly convention over configuration; these are the
knobs that exist:

| Concern                         | Where                                                           | Reference                                                     |
| ------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------- |
| Session admission exclusions    | `plugins.entries.memory-core.config.memoryPolicy`               | [Provenance & deletion](/concepts/memory-provenance)          |
| Search providers, hybrid tuning | `memory.search`                                                 | [Memory config](/reference/memory-config)                     |
| Escalation lane mode, scope     | `plugins.entries.active-memory`                                 | [Active memory](/concepts/active-memory)                      |
| Cross-conversation recall       | `agents.entries.<id>.memory.search.rememberAcrossConversations` | [Active memory](/concepts/active-memory)                      |
| Flush behavior                  | `agents.defaults.compaction.memoryFlush`                        | [Memory overview](/concepts/memory)                           |
| Memory plugin selection         | `plugins.slots.memory`                                          | [Builtin](/concepts/memory-builtin), [Plugins](/tools/plugin) |

## Related

- [Memory overview](/concepts/memory)
- [Memory provenance and deletion](/concepts/memory-provenance)
- [Dreaming](/concepts/dreaming)
- [Active memory](/concepts/active-memory)
- [User model](/concepts/user-model)
- [Standing intents](/concepts/standing-intents)
- [Memory search](/concepts/memory-search)
- [Memory configuration reference](/reference/memory-config)

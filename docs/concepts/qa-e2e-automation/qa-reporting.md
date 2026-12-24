---
doc-schema-version: 1
summary: "QA report and evidence artifacts, the scorecard gap report, and the judged character-eval report."
read_when:
  - You are reading a QA report or evidence file
  - You need the character-eval judged report format
title: "QA reporting"
---

## Reporting

Every `qa suite` run writes three artifacts for the selected scenarios:

- `qa-suite-report.md`: what worked, what failed, and what stayed blocked.
- `qa-suite-summary.json`: the same results as JSON.
- `qa-evidence.json`: the executed scenarios, coverage IDs, and results. Runs started with `qa run --qa-profile` also include the profile scorecard summary.

Scenarios with `execution.kind: vitest` or `playwright` also write per-scenario
logs. Scenarios with `execution.kind: script` run the producer at
`execution.path` through `node --import tsx` and import the `qa-evidence.json` it
writes. `${outputDir}` and `${scenarioId}` are expanded in `execution.args`.

When a flow scenario fails, the failed step also lists Gateway log findings from
that scenario, such as a channel `final reply failed` line behind a wait timeout.
If the Gateway exits unexpectedly, the report shows its exit code, signal, and
recent logs.

### Find scenarios

```bash
pnpm openclaw qa coverage
pnpm openclaw qa coverage --json
pnpm openclaw qa coverage --match <query>
```

`--match` searches scenario metadata, docs and code refs, coverage IDs, plugins,
and provider requirements, then prints matching `qa suite --scenario ...`
commands. Coverage output helps you find scenarios. It does not prove that they
ran, and it does not replace a required gate.

### Runtime parity results

Parity reports show `pass`, `fail`, `skip`, or `missing` for each runtime. A
tracked `known-harness-gap` skip can still pass when the paired runtime passes.
Unexpected skips, and pairs where both runtimes were skipped, fail the gate.

<a id="scheduled-instances-and-retained-observations" />

### Repeated and retried scenarios

Each scheduled run of a scenario is a separate instance, even when the names
match. An instance with a null result recorded nothing; it did not pass. Retries
keep the earlier attempts for inspection, and the selected attempt alone sets the
report counts and coverage.

### Explicit proof requirements

Taxonomy profiles can declare `proofRequirements`: an owner, an acceptance
reference, a required or advisory obligation, a retry policy (`selected-attempt`
or `all-recorded-attempts`), and the accepted source, runtime, package, protocol,
account, or proof class. One receipt must satisfy a whole alternative; facts from
separate observations cannot be combined.

A required assertion that is missing or incomplete is unqualified. A known
identity mismatch is stale. Advisory requirements are diagnostic only.

### Scorecard gap report

Inspect an existing artifact without starting QA:

```bash
pnpm openclaw qa coverage --evidence path/to/qa-evidence.json
pnpm openclaw qa coverage --evidence path/to/qa-evidence.json --json --output gaps.json
```

The report lists every active taxonomy coverage ID, including unmapped and
secondary-only entries. `--evidence` cannot be combined with `--tools`,
`--summary`, or `--match`.

Qualification needs an explicit required declaration and complete passing
assertions in one passing attempt. Without a required declaration it stays
`UNKNOWN`. Gap and `UNKNOWN` results do not change scores, release requirements,
or the exit status. See [Maturity scorecard](/maturity/scorecard).

<a id="evidence-previews" />

### Confidence and replay reports

`qa jsonl-replay` writes a transcript inventory with `status: "not-executed"`. It
does not start a runtime or measure drift, so `qa confidence-report` treats it as
`unknown`.

A JSONL replay lane counts toward confidence only with `status: "executed"`, a
user-turn count for every transcript, and matching drift results for both
runtimes. A report with no replayed user turns stays `unknown`.

### Character and style evaluation

Run the same scenario across several live models and write a judged Markdown
report:

```bash
pnpm openclaw qa character-eval \
  --model openai/gpt-5.6-luna,thinking=medium,fast \
  --model openai/gpt-5.2,thinking=xhigh \
  --model openai/gpt-5,thinking=xhigh \
  --model anthropic/claude-opus-4-8,thinking=high \
  --model anthropic/claude-sonnet-4-6,thinking=high \
  --model zai/glm-5.1,thinking=high \
  --model moonshot/kimi-k2.5,thinking=high \
  --model google/gemini-3.1-pro-preview,thinking=high \
  --judge-model openai/gpt-5.6-sol,thinking=xhigh,fast \
  --judge-model anthropic/claude-opus-4-8,thinking=high \
  --blind-judge-models \
  --concurrency 16 \
  --judge-concurrency 16
```

Those models and judges are also the defaults when you pass no `--model` or
`--judge-model`. The command runs local QA Gateway processes, not Docker. The
judges rank the transcripts by naturalness, vibe, and humor, not by speed.

Set the persona through `SOUL.md`, then use ordinary user turns such as chat,
workspace help, and small file tasks. Do not tell the candidate model that it is
being evaluated.

| Flag                                      | Default                                                                               | Purpose                                                                                |
| ----------------------------------------- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `--model <ref>[,options]`                 | The list above                                                                        | Candidate model. Options: `thinking=<level>`, `fast`, `no-fast`, `fast=<bool>`.        |
| `--judge-model <ref>[,options]`           | The two judges above                                                                  | Judge model.                                                                           |
| `--thinking <level>`                      | `high`; `medium` for GPT-5.6 Luna; `xhigh` for older OpenAI eval refs that support it | Fallback thinking level for candidates.                                                |
| `--model-thinking <provider/model=level>` | -                                                                                     | Compatibility form of `thinking=<level>`.                                              |
| `--fast`                                  | On for OpenAI candidates                                                              | Force fast mode for every candidate.                                                   |
| `--blind-judge-models`                    | Off                                                                                   | Hide candidate names from the judges. The report maps rankings back to the real names. |
| `--concurrency`, `--judge-concurrency`    | `16`                                                                                  | Parallel runs. Lower them when provider limits or local load make results noisy.       |

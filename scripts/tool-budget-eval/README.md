# Tool-budget evaluation handoff

This branch is an experimental handoff, not a product change. The full benchmark has **not** completed runtime qualification. Source and offline checks are not results.

## Start on the destination machine

From this branch’s checkout:

```sh
python3 scripts/tool-budget-eval/run.py
```

Prerequisites: a dedicated Linux machine provisioned with at least 16 GiB RAM; Git, Python 3.10+, pnpm 12.15.0, Node 24.16+ within 24.x or 26.1+, Chromium’s OS libraries, and an authorized `OPENAI_API_KEY` in the environment. Protected-egress placeholders and inherited proxy/CA settings are supported. Never put keys in this repository or the command line. `OPENAI_BASE_URL` may select an authorized HTTPS endpoint; it defaults to the OpenAI API. The launcher downloads pinned Chromium when needed, but does not sudo-install OS packages. `WARM_EVAL_CHROME` may identify an installed executable.

The command runs **on the machine where invoked**. It does not allocate Crabboxes, schedule work, modify a running Gateway, or retry the matrix automatically. Default execution incurs model usage. Run one instance per machine because the recovered fixture uses fixed loopback ports.

The RAM fix measures `/proc/meminfo` directly and applies available cgroup memory limits. It requires 15 GiB usable memory, allowing kernel overhead on a 16 GiB VM. It never reads or requires optional lease telemetry.

## Fixed experiment

- Source: `caca0c9d67e59d84106ff0c2b41ffb27a476693e`, main at the original task’s start.
- Budgets: 0, 8,000 and 13,000 bytes. Only the source-owned always-loaded byte constant changes in a separate worktree. Plugin metadata stays unchanged.
- Models: `gpt-5.4-mini` and `gpt-6.2-sol`; native OpenClaw runtime, low thinking, structured Tool Search, no Code Mode and no fallback.
- Two repetitions: 300 trials over 25 **new** Knowledge questions, plus 72 trials over the three recovered warm tasks in warm59/warm146. The old Knowledge question text was not recovered; its earlier count of 25 meant five question types repeated five times.
- 120 primer turns are accounted separately. Original warm prompts, data, deterministic chunks and answers are retained. The complete old submission driver was unavailable, so this driver is reconstructed.

The launcher creates an isolated worktree at the frozen source, installs dependencies there, builds each arm once, seeds separate synthetic vaults, qualifies real Knowledge/Browser operations, then runs the paired plans. It preserves caller temporary-directory and proxy settings. Setup subprocesses do not receive the model key.

The setup controller has operator access to its disposable Gateway. During measured turns Knowledge writes are disabled, and participants have no shell, file, configuration or oracle-reading tools. This is not an adversarial security evaluation.

## Reports and limits

The launcher prints its unique directory under `.openclaw/tmp/tool-budget-*` and retains:

- `results.csv`: answers, correctness, first tools, requests, tokens, cost estimates, validity and evidence paths.
- `primers.csv`: separate primer measurements.
- `summary.txt`: counts and limitations.
- Raw provider captures, histories, source/build fingerprints, publication receipts and private oracles in isolated controller directories.

Actual provider declarations must show zero, four or all eight marked Knowledge tools. A patched constant is not exposure proof. Invalid accounting/treatment stops a block; genuine wrong answers remain observations. Captures allow up to 20 model requests per turn. Setup has a 45-minute phase deadline and model execution a 90-minute deadline, excluding dependency installation.

Prices and model metadata are dated snapshots with upstream sources in the bundled JSON. Missing billing counters or prices remain unknown. Review evidence attribution before drawing a quality or cost conclusion.

Interruptions stop owned subprocess groups and preserve partial evidence. The result directory and worktree are retained. Use `git worktree remove` only after preserving results and confirming no process uses it. Inspect original publication receipts before recovering an interrupted seed; never replace its request ID.

## Offline checks

```sh
python3 scripts/tool-budget-eval/run.py --check
```

This checks syntax, asset hashes, plan/grader/accounting controls and the RAM parser. It makes no model calls, creates no Gateway/browser/lease and does not build OpenClaw. After deliberately changing helpers or fixtures, regenerate checksums with `python3 scripts/tool-budget-eval/refresh-inputs.py`. Do not alter pinned source-manifest hashes to hide a mismatch.

No end-to-end rerun was performed for this handoff. Runtime setup, provider schemas and full matrix completion remain unverified.

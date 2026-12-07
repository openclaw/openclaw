# Local-model whole-turn qualification

This opt-in workload compares two real OpenClaw builds on one Linux GPU host. It
uses complete Gateway turns, ordinary visible text events, actual filesystem
tools, and native llama.cpp acceptance logs. It does not configure draft flags.

Prepare an isolated measurement directory and a `prepared-builds.json` file with
`baseline` and `draft` entries. Each entry supplies `root` (built checkout),
`command` and `args` (CLI launcher), `configPath`, `stateDir`, `workspace`, `home`,
and `source` (recorded commit/tree identity). Both configurations select the
pinned Muse Glimmer 30B recipe, share the same model cache and native CUDA binary,
and use separate state, workspaces, and router presets.

Run the candidate’s real managed setup first and retain its confirmation and
resulting preset. The baseline uses the documented custom-managed-server route
with that same binary but a target-only preset. Do not manufacture the candidate
preset: missing automatic draft selection must fail qualification. The source
builds, model hashes, setup, hardware, and driver must be recorded separately.

For the initial Linux/L40S qualification, `prepare-builds.py` can build two
exclusive, task-owned checkouts and run both real CLI setup flows. It declines
main’s managed-setup confirmation and accepts the candidate’s model/runtime
download confirmation only when the matching companion is offered. This can
download roughly 19 GB of model/runtime files, in addition to build dependencies.
Do not point it at another person’s checkout or normal OpenClaw state. Both
checkouts must be clean. Pin the candidate tree as well as its commit so a source
transport’s carrier commit cannot mislabel the bytes being built. Preparation
rejects dirty or mismatched sources before building and checks them afterward.

```sh
DRAFT_BASE_COMMIT=<main-sha> DRAFT_CANDIDATE_COMMIT=<candidate-sha> DRAFT_CANDIDATE_TREE=<candidate-tree-sha> python3 /path/to/checkout/scripts/bench-local-models/prepare-builds.py /path/to/main /path/to/candidate /path/to/measurement
```

The host needs Node.js and pnpm matching the checkouts, Python, a working NVIDIA
driver, and enough memory/disk for the recipe and both builds. Keep the generated
state private; the producer records redacted confirmations and setup evidence.

From the measurement directory:

```sh
node /path/to/checkout/scripts/bench-local-models/bench.mjs
```

The workload contains six families, five task variants, and two repetitions per
arm: 120 measured turns. Arm order is counterbalanced; each turn uses a fresh
session. Startup/warm-up turns are recorded separately. Existing model parameters
remove output caps, and every task request and natural completion is verified.
A passive loopback proxy records request shape; a FIFO collects native logs
without letting separate model processes truncate each other’s evidence.

`results/answers-blind.json` contains answers, protected-file/code checks, and
saved implementations without arm or timing labels. Review and lock that file
before opening `answer-map.json` or timing results. Preserve bad answers and
ambiguous outcomes; do not retry them into passes.

Record acceptance thresholds before running. The initial qualification requires
at least 20% median turn-time improvement in four of six families, including two
multi-tool families, with no family median more than 10% slower. Quality requires
no draft-only critical error and no higher substantive failure count overall or
within a family. Report median, p95, spread, first-text time, resource observations,
and limitations. This finite workload cannot prove general quality equivalence.

The native process paths must be inside the measurement directory. The workload
stops its Gateways, collectors, and matching native processes on completion. The
caller owns the test machine and must release it immediately afterward. Raw
state/configuration can contain credentials; retain only redacted evidence.

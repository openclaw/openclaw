# Recovering a saved command answer

An SDK reader could learn that a command had finished without receiving its answer. The answer was still in history. [OpenClaw #228572](https://github.com/openclaw/openclaw/pull/228572) fixed attribution of new direct replies in the same physical chat. [The landed change](https://github.com/openclaw/openclaw/commit/652780671000868b20ed4fb29b73f62d42c5a38f) did not loosen SDK matching or assign ownership to old, untagged replies.

## What failed

[Study job](https://github.com/openclaw/openclaw/actions/runs/50577312337/job/156062508331) · [Study inputs](https://github.com/openclaw/openclaw/blob/61db0da2067b7bc9cd71af2c1953cd94e1a4b606/scripts/qa/chaos-claw/sdk-recovery-search.patch) · [Observed results](finding/sdk.json)

The authors chose one no-agent `/whoami` command, a modeled acceptance, a fixed ledger and observation window, and the exact-byte check. The study used stock transcript components in memory, a public SDK reader and a simulated peer. It did not run a deployed Gateway.

1. In `sdk.json`, compare `source.answerDigest` with the completed output in `live.traces[0]`. The control received all 64 committed bytes.
2. Inspect `live.decisions[0]`. The planner derived just one eligible action from the successful delivery: `m1`. The command was unchanged. Only the live final was absent in `live.traces[1]`.
3. Wait and history responses arrived at ticks 4 and 5. At tick 5, the SDK reported completion with no output and reason `reply_not_found` in the record. The answer was absent, not a successful empty string. The sole failure in `result.json` was the final contract assertion at 467:87, not a timeout.
4. The fresh replay matched. Restoring the final restored the answer. This first contradiction stopped the search; a second omission was not performed.

This is a fixed-input, lineage-guided counterexample inspired by [MOLLY, section 4](https://people.ucsc.edu/~palvaro/molly.pdf). The experiment demonstrated a reproducible product discrepancy. It did not demonstrate independent workflow discovery, a choice between competing actions, adaptive replanning on this path, exhaustive coverage or production frequency.

## What passed

[Qualification job](https://github.com/openclaw/openclaw/actions/runs/50582128902/job/156077446657) · [Regression and fix](https://github.com/openclaw/openclaw/commit/622a8dd9589f148029a790615454b157eb5972ac) · [Observed results](qualification/after.json)

The separate Gateway test delivered the command normally, checked the saved answer in SQLite and passed the real wait and history results to the unchanged recovery helper. `before.json` shows the expected failure at 127:5. `after.json` shows eight passes, including retries, conflicts, mirror ownership, aborts and generic injection. `static.json` shows successful format, lint and type checks. The same formatted test ran on both trees in `layout.json`. This verifies the fix under normal delivery, not a second discovery or a live disconnect on the fixed version.

## Provenance

The [combined framework job](https://github.com/openclaw/openclaw/actions/runs/50558715581/job/156004117456) verified tree `e676058718b3d2e309cfd95151f25825adfd3353`. Its [planner](https://github.com/openclaw/openclaw/blob/61db0da2067b7bc9cd71af2c1953cd94e1a4b606/scripts/qa/chaos-claw/lineage-planner.ts) matches the study planner byte for byte. The SDK adapter and results are separate from the framework draft.

The original ZIPs are not part of this commit. [Finding](finding/) and [qualification](qualification/) contain every original text member unchanged. Check each raw file against the corresponding member digest below. The archive digests refer to the original Actions downloads, not to a newly created ZIP.

Planner SHA-256: `0c880d68b2b96dd5d143df6f167de2e80a1a804c943b084797370b3ebfc74501`

### Finding: [run 50577312337, job 156062508331](https://github.com/openclaw/openclaw/actions/runs/50577312337/job/156062508331)

Result: **failure**. [Harness 61db0da2](https://github.com/openclaw/openclaw/commit/61db0da2067b7bc9cd71af2c1953cd94e1a4b606) on [stock e28aa7b1](https://github.com/openclaw/openclaw/commit/e28aa7b15650592553816b82877489d2a56efe2e).

Original artifact 17346476450 (3,547 bytes). ZIP SHA-256: 1d93ac5375018ed68900e6495cfb38fa4ac53c33ea615f4d5cfa60eebff79323

```text
SHA-256                                                           Bytes  Member
c80be5e104c452fe9c162af6cb0c866347f42e29e7b1bc58d56b904257ca1835     90  changed
4355a46b19d348dc2f57c046f8ef63d4538ebb936000f3c9ee954a27460dd865      2  exit
0cc48e093665217d345a6c09358d9acf3c4019d760bbba50763831f06dd2e043    222  harness.sha256
6d3175fceee1a8d4c510bae35fc32edb4df70fc5b78ae588ed74d6e467774a78    105  job
cfa627a9f08859c4210d37672544b8a5cfa4e9a9caf5e00bb4818133a7ae6d8d    107  planner.sha256
0ca9fd54bb16dadcaa2e2c7dd96c29da76d8c3a055816fe34db40acd91f6d140     41  product
a2eafd49e37fb90c26ba3ede66ca505a53e60ba78be84f3c9c5b5e50dc95c151    211  result.json
6cd822e259df4d3c151f02d95f2c1500791c839c133d7677e2e27680e850f259  13891  sdk.json
acef86da48c0e2d4f6f0ac8b0125ebe3dfd4895f8331d8a6f81d11cf6f3501f8    112  suite.sha256
```

### Qualification: [run 50582128902, job 156077446657](https://github.com/openclaw/openclaw/actions/runs/50582128902/job/156077446657)

Result: **success**. [Harness 011d3299](https://github.com/openclaw/openclaw/commit/011d32991dd403a2559e59aba2aa589ff9b6875b) on [stock 9194f9a7](https://github.com/openclaw/openclaw/commit/9194f9a749e49a26fb5f39f00759ff9dd99a419a).

Original artifact 17348133378 (2,762 bytes). ZIP SHA-256: 8660981cbb72abca056a5e0205e8676e398be8ea9b4422718b557b84e554b252

```text
SHA-256                                                           Bytes  Member
b2a2e3c7253000f11d671555f973814a70e65e2727e43c8020272bc355d32ae0   1686  after.json
7f25ab48acb2e84e0262ab596d684d06238da3888f3c4934a744458d8b6e4928    550  before.json
6079922b16237b9f4fc8ee14002f4c2f2c96d25c9507a391271e055ca331c31a     42  changed
a5507da8868ac5c689062decc472f7baf6bb7d6c544fad57a560d8800aa7ce1f     41  checked
9a271f2a916b0b6ee6cecb2426f0b3206ef074578be55d9bc94f6f3fe3ab86aa      2  exit
af014d0f066b95c984a7a61704e5e15a849dff4337f2806046ec8d5f838ea6ef    223  harness.sha256
c7218fb01a3154ded2bdb8dd79e79eb3c0989130e6b1a3880203c22a2a13dd4a    105  job
e51b4812780872528f022596f0cd77043c7fb09c0082a4f7a79a42cba21981f0    328  layout.json
99be0d9a4f869f4ded233f574886d762e5ff52918476090cb0580699abfc590b     41  product
da51fd7736d2e6bda3ad17bdac9161d9b4f58de1715889baba1906b6a765b9fb    223  static.json
bd74febfb49bb650810a0cdc5e608187c4fd6993d54c31619478f1cf58dc4b40     82  trees
```

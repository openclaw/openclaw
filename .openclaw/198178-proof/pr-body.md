Closes #198178

## What Problem This Solves

Running vLLM or SGLang setup again replaces a saved model output limit such as 8192 with 32768. It also resets a saved context window and, through non-interactive setup, drops other model rows and provider settings. A smaller server can reject the resulting request.

The issue's [released-version SGLang reproduction](https://github.com/openclaw/openclaw/issues/198178#issuecomment-6991672599) confirms the saved-config and outgoing-request change against a real server. The independent reproduction below uses a local stand-in.

## User Impact

Rerunning either provider's setup keeps the selected model's saved `contextWindow` and `maxTokens`, unless the caller explicitly supplies replacements.

- Other model rows are retained in their existing order.
- Provider `maxTokens`, `timeoutSeconds`, and `headers` are retained, as are other saved provider fields not explicitly replaced by setup.
- Setup still writes its selected `baseUrl`, `api`, and `apiKey`.
- First-time setup and adding a new model still use today's defaults: context window 128000 and output limit 32768. Adding a model does not remove existing rows or inherit another row's limits.

No configuration migration or new option is required. Limits already overwritten by an earlier setup run cannot be recovered automatically; restore those pins once.

## Why This Change Was Made

The shared `buildOpenAICompatibleSelfHostedProviderConfig` owns both interactive and non-interactive setup for vLLM and SGLang. It already resolves the saved provider and matching model for reasoning metadata. Reuse that lookup for each limit with **explicit caller value → saved row value → generated default** precedence, then update only the selected row in a copy of the saved model list.

This follows LM Studio's saved-row-before-synthesized-limit principle without changing the existing new-model default behavior to use a provider-wide cap. There is no per-provider copy in either extension.

Simplification: retain the single existing owner and replace destructive reconstruction with an in-place-position row update in the returned configuration. Production delta: +21/−18 lines; regression-test delta: +145/−29 lines, including extending the existing first-setup test to both providers.

## Evidence

Base: `bd5b024bdeee50055afac1bcc17865df9e29c1a8`.

**Real CLI, isolated state, local OpenAI-compatible stand-in, both providers:**
- Started with provider `maxTokens: 4096`, `timeoutSeconds: 1234`, a saved header, the `served-model` row at `contextWindow: 128000 / maxTokens: 8192`, and a second model.
- Ran the issue's non-interactive onboard command, activated the printed staged profile, then ran `openclaw infer model run --local --agent main --prompt "Say hi"`.
- Before: with a 65536-token stand-in, activation succeeded but both activation and subsequent inference sent `max_completion_tokens: 32768`; the provider cap, timeout, header, and second row were removed.
- Before, smaller-server control: a 16384-token stand-in rejected activation's 32768 request with HTTP 400; the active saved configuration remained unchanged.
- After: on that 16384-token stand-in, activation and subsequent inference both succeeded with `max_completion_tokens: 8192`. The cap, timeout, header, and second row all survived.
- Cross-version state: repeated the successful after flow using the same isolated profiles first exercised by npm release **2026.11.5 (e13cf15)**. Both providers retained 8192 through the candidate setup and inference.

**Regression and static checks:**
- Eight regression cases failed against the original builder for the intended saved-state losses.
- Final focused run: **53 setup/discovery tests + 20 prompt-prefix stability tests passed**. Saved non-default context windows (200000), independent explicit overrides, both setup entry points, first setup, and new model IDs are covered.
- Command: `RAYON_NUM_THREADS=4 pnpm test src/plugins/provider-self-hosted-setup.test.ts src/plugins/provider-self-hosted-setup.interactive.test.ts src/agents/agent-tools.prefix-stability.test.ts --maxWorkers=1`.
- Final two-file setup/discovery shard: 5.06 s total; the complete command including cold prefix compilation: 98.20 s. CI time is not yet available.
- Core production typecheck and plugin-platform test typecheck passed. Targeted lint, format check, and `git diff --check` passed.
- Bound Auto Review completed with no findings at its configured **P0-only** scope.

<details>
<summary>Proof limits and environment observations</summary>

No real GPU server was used for this patch's independent proof. Interactive setup is covered through its production prompt/configuration entry point, not a terminal login recording. The CLI runs were local-only, without a running Gateway; activation saved and verified the route but warned that a live Gateway refresh could not be confirmed.

The source CLI built successfully after regenerating a pre-existing stale launcher-config artifact locally. That unrelated generated change was restored and is not included here.

An initial unconstrained compiler run exhausted worker-thread capacity. The final check used bounded compiler concurrency and the repository's pinned Bun runtime. A separate Node-runtime run passed 52 tests but hit the unchanged discovery test's exact 2500 ms timeout assertion (actual remaining budget about 2343 ms). The isolated test on unchanged main passed; this timing-sensitive observation is not claimed fixed by the PR. The final pinned-runtime suite passed without changing discovery or its assertions.

Latest stable was checked as 2026.12.3, but its temporary installation was refused by the environment's package-age cutoff. That policy was left intact; cross-version proof uses the issue's 2026.11.5 release instead.

</details>

Contributor credit: fix requested and scoped by @anmol0b; original report by @masatohoshino and released SGLang reproduction by @blexibot.

## Work sessions

Linked for team reference; these sessions aren’t public.

- [Discussion, implementation and verification](https://team.openclaw.ai/chat/roboclaw/~key/dashboard/90685ccf-4c40-42a5-a0b9-fde36a036671)

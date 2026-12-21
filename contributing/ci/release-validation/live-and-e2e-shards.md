---
summary: "Named live and E2E shards in the release live/E2E child workflow"
read_when:
  - You are rerunning a failed live or E2E shard
  - You need the shard names for a manual one-shot run
title: "Live and E2E shards"
sidebarTitle: "Live and E2E shards"
---

The named live and E2E shards the release live/E2E child runs, and what each shard covers. Part of the [Release validation workflows](../release-validation.md) index.

## Live and E2E shards

Each live or end-to-end shard is a [QA Lab scenario](https://docs.openclaw.ai/concepts/qa-e2e-automation/command-surface). QA Lab owns release membership in `extensions/qa-lab/src/release-profiles.ts`. Each scenario declares its runner, credentials and time limit. The release profile selects taxonomy coverage, live and repository scenarios, candidate Docker groups, and package lanes. The same dependency-free definitions are verified before frozen admission and used after installation. Do not add suite lists to workflow matrices or profile tags to individual scenarios.

Beta uses the Crabline taxonomy driver; its live and Docker soak partitions require an explicit request. Stable and extended stable use the stable profile. Full retains its exhaustive suites rather than substituting stable smoke checks. FRV runs the conditional fifth UI shard through QA Lab only when supported by the target. Focused reruns do not attest an entire profile.

The release live/E2E child runs one job per selected scenario and uploads its QA evidence, including the names of skipped tests.

Native live scenarios:

- `native-live-src-agents` (agents, auto-reply, decisions, LLM, and skills) and `native-live-src-agents-zai-coding`
- `native-live-src-gateway-core`
- provider-filtered `native-live-src-gateway-profiles` jobs
- `native-live-src-gateway-backends`
- `native-live-src-infra`
- `native-live-test`
- `native-live-extensions-a-k`
- `native-live-extensions-l-n`
- `native-live-extensions-moonshot`
- `native-live-extensions-openai`
- `native-live-extensions-o-z-other`
- `native-live-extensions-xai`
- split media audio/video shards and provider-filtered music shards
- `live-cache` (prompt-cache checks)

Repository scenarios:

- `repo-e2e-gateway-1` through `repo-e2e-gateway-4`
- `repo-e2e-ui-1` through `repo-e2e-ui-4`
- `repo-e2e-agent-plugin-gateway`
- `openshell-e2e`

That keeps the same file coverage while making slow live provider failures easier to rerun and diagnose. The aggregate `native-live-src-gateway`, `native-live-extensions-o-z`, `native-live-extensions-media`, and `native-live-extensions-media-music` shard names remain valid with `node scripts/test-live-shard.mjs <shard>`.

### Z.AI credentials

Configure two Actions secrets in `openclaw/openclaw` under **Settings → Secrets and variables → Actions**:

- `ZAI_API_KEY`: a Standard API key with funded API balance or an applicable usage bundle. General model, gateway, and media checks use this key; `Z_AI_API_KEY` remains its legacy alias.
- `ZAI_CODING_API_KEY`: a Personal or Team Coding Plan key with an active subscription and available quota. Only `native-live-src-agents-zai-coding` uses this secret, mapped to `ZAI_API_KEY` before live profile hydration.

The selected Coding Plan shard fails with a setup error if `ZAI_CODING_API_KEY` is missing; it never falls back to the standard key. `Z_AI_API_KEY` is not a separate Coding Plan credential. Callers using an explicit reusable-workflow secret map must forward `ZAI_CODING_API_KEY`; callers using `secrets: inherit` need no mapping change. See [Z.AI's key management guide](https://docs.z.ai/devpack/notice/api-key-management) for key types and billing.

### Native live execution

Stable/full release validation includes the configless `agent exec --auth-env-only` Code Mode smoke in `native-live-test`. The test runner builds the runtime before starting workers. The smoke copies that built distribution outside the source checkout, applies the package's plugin exclusions, and reuses installed dependencies. It supplies only `OPENAI_API_KEY` to a fresh CLI environment, runs `openai/gpt-5.6-luna` without a runtime override, and verifies Code Mode engagement, nested tool calls, and an exact read-to-write artifact. This proves built-distribution behavior; Package Acceptance owns tarball installation proof. The shard requires passing evidence from this test; a missing key or skipped test cannot satisfy the release gate.

Gateway-profile shards and shards containing the image-tool provider or OpenAI plugin live tests prepare the `sourcePerformance` build profile before starting Vitest. This supplies executable provider and agent runtime artifacts without building declarations or the Control UI. Provider requests, assertions, and test deadlines remain unchanged; gateway diagnostic environment settings apply only to gateway-profile shards. Cold source-plugin Jiti import cost remains a separate performance follow-up, not live provider latency.

Stable/full release runs explicitly enable OpenAI AgentSession repeated compaction in `native-live-src-agents` with `OPENCLAW_LIVE_OPENAI_COMPACTION=1` and `OPENCLAW_LIVE_OPENAI_COMPACTION_FULL=0`. This uses the bounded 48k context profile and requires multiple compactions plus durable-marker recall. Manual shard runs retain the explicit opt-in; once enabled, a skipped compaction test fails the shard's pass-evidence gate. The separate 922k full-context stress profile remains a manual opt-in.

The native live media shards run in `ghcr.io/openclaw/openclaw-live-media-runner:ubuntu-24.04`, built by the `Live Media Runner Image` workflow. That image preinstalls `ffmpeg` and `ffprobe`; media jobs only verify the binaries before setup. Keep Docker-backed live suites on normal Blacksmith runners — container jobs are the wrong place to launch nested Docker tests.

Release and scheduled live checks forward `KIE_API_KEY`, `NOVITA_API_KEY`, and `PIXVERSE_API_KEY` to the media workflow and its isolated live profile. Configure those repository secrets to exercise their video plugins; missing credentials do not qualify the selected full-release coverage.

Docker-backed live model/backend scenarios use a separate shared live-test image per selected commit. `QA Lab Live Suites` builds that image once and shares it as a workflow artifact, then the Docker live model, provider-sharded gateway, CLI backend, ACP bind, and Codex harness shards run with `OPENCLAW_SKIP_DOCKER_BUILD=1`. Gateway Docker shards carry explicit script-level `timeout` caps below the workflow job timeout so a stuck container or cleanup path fails fast instead of consuming the whole release-check budget. If those shards rebuild the full source Docker target independently, the release run is misconfigured and will waste wall clock on duplicate image builds.

## Frozen native clients against candidate source

The iOS and Android release E2E workflows accept a frozen published client
(`client_sha` and `client_release_tag`) separately from candidate Gateway source
(`target_sha`) and the workflow/harness revision. Source selection does not grant
the candidate access to the qualification checkout or its evidence.

Candidate dependency installation, runtime build, Gateway startup, and CLI calls
use the same platform isolation owner. Linux uses a nonroot Docker container with
a private volume and scoped network rules; macOS uses a private unprivileged UID
and a default-deny Seatbelt profile. The qualification harness retains native
client execution, provider fixtures, and authoritative result files outside that
boundary. Only synthetic runtime configuration and provider access cross it.
Each workflow first runs a hostile synthetic source through the production
install/build/runtime path and requires protected evidence, private runtime state,
provider connectivity, and cleanup checks to pass. A setup or cleanup failure is
a failed qualification, not successful isolation.

These lanes require their existing Linux Docker or macOS native runner. They do
not silently fall back to same-user execution. macOS uses `sandbox-exec` as an
additional restriction around UID separation; this is not a claim that it is a
supported general-purpose Apple sandbox API. Candidate diagnostics are untrusted;
the resulting proof attests independently observed compatibility, not honest
internal implementation by arbitrary candidate code.

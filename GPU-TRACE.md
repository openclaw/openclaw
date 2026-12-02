# iPhone Mermaid GPU kill: local trace handoff

This is a diagnostic branch, not a proposed fix. It uses the screenshot workload from main at `81afa76d4d50b82da93d8978a08ef478b2d188a0`. It does not change the renderer, the chat assertions, scheduling policy, or either watchdog. No AWS, release credentials, App Store upload, or CI dispatch is involved.

## Run

Use a disposable worktree. From a local clone with the upstream repository as `origin`:

```sh
git fetch origin refs/heads/bench/ios-mermaid-gpu-trace-210556
git worktree add --detach ../ios-mermaid-gpu-trace FETCH_HEAD
cd ../ios-mermaid-gpu-trace
bash scripts/ios-gpu-handoff.sh
```

If `origin` is a fork, use `https://github.com/openclaw/openclaw.git` in the fetch command instead. The launcher prints the **absolute output directory** and an exact `tail -n 8` command. The test runs detached with `nohup caffeinate -i`. A short look at `run.log` is enough. Its terminal line is `GPU_TRACE_DONE exit=N`. Read the preceding verdict and `window.txt`: exit 0 alone does not mean a kill occurred. For a preflight without launching anything, add `--check`.

**Target:** Apple Silicon, **iPhone 18 Pro Max**, **iOS 27.2 simulator runtime**. The incident used **Xcode 27.1**. The kit also accepts **Xcode 27.2**: 27.1 matched the CI build toolchain, not a requirement of the thread sampler or thread-state instrument. A 27.2 run is a toolchain variant, not an exact CI replay. The launcher records the selected Xcode version/build. If iOS 27.0 is installed alongside 27.2, it stays unused; the device and runtime identifiers are pinned. Use Xcode Settings to install the iOS 27.2 runtime and watchOS SDK (the iPhone build embeds the Watch app). No pre-created simulator is needed. Select the full Xcode with `DEVELOPER_DIR` if necessary (e.g. `export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer`). Complete Xcode first launch and normal Developer Tools/Instruments permission prompts for your terminal before detaching. No sudo or SIP changes. Shut down any other simulators yourself when safe.

**Ruby via mise:** leave Apple's system Ruby alone. The iOS Gemfile pins Ruby 4.0.7; the lockfile pins Bundler 4.0.23. With mise installed, set them up once:

```sh
mise install ruby@4.0.7
mise exec ruby@4.0.7 -- gem install bundler -v 4.0.23 --no-document
```

Then run `bash scripts/ios-gpu-handoff.sh --check` followed by `bash scripts/ios-gpu-handoff.sh`. If the active Ruby is wrong, the launcher finds the already-installed 4.0.7 with `mise where`. Its bin directory stays on PATH in the detached worker; shell activation and global mise settings are not required. Explicit `mise exec ruby@4.0.7 -- bash scripts/ios-gpu-handoff.sh` also works. If the correct Ruby is already on PATH, mise is optional.

Have Node 24.22.1 (CI version), pnpm 12.15.0, Python 3.9+, rustup with its cargo shim, and zstd on PATH. The launcher installs the repo-pinned XcodeGen, SwiftFormat, SwiftLint and Fastlane bundle under this worktree, selects the pinned Watch Rust toolchain, and installs the renderer's frozen dependencies. First use requires network. Rustup and package-manager caches can outlive the checkout. No live Gateway or provider account is needed.

**First, prove export cheaply.** The detached worker compiles a tiny iOS simulator executable and runs it with `simctl spawn --standalone` on its own disposable, unbooted iPhone device. It records two seconds from that PID using `Thread Activity` when listed, otherwise the installed `Thread State Trace` or `Thread States` instrument (no System Trace template), then exports the TOC and scheduler table. The probe repeatedly sleeps and wakes. Success requires positive-duration **runnable** and **blocked/waiting** intervals for the same thread of the attached PID. Running, preempted, and unresolved states cannot substitute. `smokeIntervals` in the log identifies the PID, TID, and one measured duration in nanoseconds for each state. Look for `SCHEDULER_EXPORT_OK` and the summary in `smoke-sched.log`. Failure stops here, before building OpenClaw or booting anything. To run just this check, use `bash scripts/ios-gpu-handoff.sh --smoke`. This is an export test, not a Mermaid reproduction.

**Then one trial, not eight.** The normal command proceeds to one two-job app build and one booted iPhone 18 Pro Max running the original four screenshot cases. During the chat case the recorder attaches only to a single WebKit GPU PID verified by the sampler against the owned simulator. No PID means no recording, not a fallback to all host processes. The recording is limited to 12 seconds, not 245. A late attach can miss a short-lived GPU. The simulator is shut down and deleted before export. `GPU_KILL_MATCHED` still requires stack and scheduler evidence overlapping the same kill; `NO_MATCH_IN_1` means just this trial; `PROBE_INCOMPLETE` is not evidence against the bug. There is no automatic retry.

**Resource and stop behavior.** Start with at least **24 GiB free disk** and normal macOS memory pressure. A supervisor checks the worktree, log and temp volumes and stops at **16 GiB free disk** or non-normal memory pressure, including during build/export. The recorder also watches a **1.5 GiB soft growth budget** and applies a per-file limit to its own process tree. These are sampled stop conditions, not a reservation or a guarantee that macOS cannot enter warning. Peak RAM and wall time on an 18 GiB-free Mac are unmeasured; the full run still includes a clean build. Use the printed `touch "…/STOP"` command for a controlled stop; wait for `GPU_TRACE_DONE exit=N` before removing the checkout.

## Read the result

Look under the printed `~/Library/Logs/OpenClawGPUTrace/run-…` directory:

1. **Identify the incident.** `gpu-NN-match.log` must have a nonempty `matched` array: the app PID from `testReleaseChatScreenshot`, the relevant renderer job's JS return, WebKit's explicit unresponsive-GPU termination decision (with GPU PID), and the subsequent render watchdog. A missing diagram, timeout alone, or GPU event from another app launch is not a match. Times are Unix epoch seconds; `kill` is the _decision_, not the kernel exit timestamp. The known [incident](https://github.com/openclaw/openclaw/actions/runs/46830603683/job/143287029739) yields app 24983, GPU 25256, JS→kill 3.542 s.
2. **Read the right thread.** `window.txt` clips exported scheduler intervals to `[js, kill]` for that GPU PID and lists the kernel thread IDs from overlapping stack chunks. `gpu-NN-threads.log` contains thread states/CPU deltas and PID-scoped sampled call trees (about one second per chunk). The sampler resolves symbols after acquisition and allows up to 30 seconds total for each report. The reported acquisition interval runs from the first poll that saw sampling begin through the last poll that still saw it in progress. A delayed completion notice cannot extend that interval. `at` records when the report was processed. Identify the main/IPC-serving thread from its stack and kernel TID; do not add up times across unrelated GPU worker threads. Sample chunks are weighted call trees, not a chronological list of frames. Do not equate process-local serial IDs with scheduler TIDs.
3. **Runnable but not serviced:** scheduler evidence for that same TID shows it became runnable/ready and stayed off-core for most of the window, with little actual running time. The wakeup, transitions, duration coverage and matching stack must support that interpretation. A runnable sample or 0% host idle alone proves neither starvation nor its cause.
4. **Blocked:** the relevant thread spends the window waiting or uninterruptible, and repeated overlapping stacks show the outstanding synchronous IPC, fence, or driver wait. An idle Mach receive or worker semaphore is normal by itself. Name a driver or IPC dependency only if its call path is visible. If the thread is mostly **on-core**, that is neither runnable starvation nor a blocked wait; inspect the hot frames instead.
5. **Inconclusive is a valid result.** Check `gpu-NN-sched.log` for trace clock anchors, scheduler rows, missing TIDs, omitted rows, unknown states and export status. Check gaps, truncation, permissions and PID lifetime in `gpu-NN-threads.log`. `running-or-runnable` snapshots or near-zero CPU deltas do not distinguish states. The kit intentionally deletes the raw capture. A clock offset too coarse to align the interval, a missing PID or an unobserved interval means no verdict.

**What to return:** `window.txt`, the matching `gpu-NN-{match,sched,threads,recorder,observer}.log` files, and `simulator-cleanup.json`, or just `smoke-{sched,recorder}.log` and the last eight lines of `run.log` if the export check stopped the run. Review logs before sharing. Do not publish raw xcresults. No data is uploaded.

**Cleanup.** The recorder writes its `.trace` into the trial’s private directory; both record and export use that directory as their working directory and `TMPDIR`. The kit removes its own scratch tree. It does not change the Darwin per-user temp or cache paths. `getconf DARWIN_USER_TEMP_DIR` identifies shared storage to monitor, not a directory the kit owns. The bundle and raw spools are disposable on success, failure or controlled stop. In the shared temp directory only new files observed open for writing by the recorder group are eligible for deletion, and only if their filesystem identity still matches. If another new spool cannot be attributed, the capture fails and names it in the recorder log rather than deleting somebody else's trace. No cleanup sweeps existing `instruments*.ktrace` files. The 419 GB from the old kit is **not** automatically removed. After a hard kill or power loss inspect the run's private scratch, recorder log, raw-file manifest (if present) and owned simulator UDIDs before removing anything. The output directory and package-manager caches survive the run.

**Portable checks:** `ruby test/scripts/ios-gpu-trials.rb` and `python3 test/scripts/test_ios_gpu_trace.py` exercise one-trial verdicts, matched-window selection and raw-spool ownership. They do not substitute for the live export gate on the selected Xcode.

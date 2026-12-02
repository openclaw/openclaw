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

**Target:** Apple Silicon, **iPhone 18 Pro Max**, **iOS 27.2 simulator runtime**. The incident used **Xcode 27.1**. The kit also accepts **Xcode 27.2**: 27.1 matched the CI build toolchain, not a requirement of the thread sampler or System Trace. A 27.2 run is a toolchain variant, not an exact CI replay. The launcher records the selected Xcode version/build. If iOS 27.0 is installed alongside 27.2, it stays unused; the device and runtime identifiers are pinned. Use Xcode Settings to install the iOS 27.2 runtime and watchOS SDK (the iPhone build embeds the Watch app). No pre-created simulator is needed. Select the full Xcode with `DEVELOPER_DIR` if necessary (e.g. `export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer`). Complete Xcode first launch and normal Developer Tools/Instruments permission prompts for your terminal before detaching. No sudo or SIP changes. Shut down any other simulators yourself when safe.

**Ruby via mise:** leave Apple's system Ruby alone. The iOS Gemfile pins Ruby 4.0.7; the lockfile pins Bundler 4.0.23. With mise installed, set them up once:

```sh
mise install ruby@4.0.7
mise exec ruby@4.0.7 -- gem install bundler -v 4.0.23 --no-document
```

Then run `bash scripts/ios-gpu-handoff.sh --check` followed by `bash scripts/ios-gpu-handoff.sh`. If the active Ruby is wrong, the launcher finds the already-installed 4.0.7 with `mise where`. Its bin directory stays on PATH in the detached worker; shell activation and global mise settings are not required. Explicit `mise exec ruby@4.0.7 -- bash scripts/ios-gpu-handoff.sh` also works. If the correct Ruby is already on PATH, mise is optional.

Have Node 24.22.1 (CI version), pnpm 12.15.0, Python 3.9+, rustup with its cargo shim, and zstd on PATH. The launcher installs the repo-pinned XcodeGen, SwiftFormat, SwiftLint and Fastlane bundle under this worktree, selects the pinned Watch Rust toolchain, and installs the renderer's frozen dependencies. First use requires network. Rustup and package-manager caches can outlive the checkout. No live Gateway or provider account is needed.

**Repetitions and cost:** one clean build, then **up to 8 serial trials**, a fresh iPhone for each. Each trial uses the four standard release screenshot tests in the original XCTest session, not a synthetic GPU hang. Recording starts before capture, and stops after the chat case when its end is visible in the log. Stop on the first matched kill, missing evidence, or the eight-trial limit. A finite batch cannot guarantee a kill. If eight properly instrumented trials pass, rerun the same command for another batch; it writes a new output directory and rebuilds. Investigate an instrumentation failure before repeating it.

**Planning estimate, not a benchmark:** allow **40–75 minutes** for all eight with prerequisites installed (less on an early match; a cold toolchain or package download can add substantially). The [four-trial unprofiled comparison](https://github.com/openclaw/openclaw/actions/runs/46842392435/job/143326037449) took 19m14s inside the lane, including a 185s build, on a five-CPU Mac with **14 GiB total RAM**. That is host capacity, not peak use. Budget **24 GB unified memory** for a comfortable local run with Instruments; the traced peak is **not measured**. Allow about **30 GB free disk after Xcode and the runtimes are installed** as a planning allowance, not a measured minimum. The recorder checks a 2 GiB free-space floor and a 1.5 GiB soft trace-size cap per trial. Reruns accumulate local evidence.

## Read the result

Look under the printed `~/Library/Logs/OpenClawGPUTrace/run-…` directory:

1. **Identify the incident.** `gpu-NN-match.log` must have a nonempty `matched` array: the app PID from `testReleaseChatScreenshot`, the relevant renderer job's JS return, WebKit's explicit unresponsive-GPU termination decision (with GPU PID), and the subsequent render watchdog. A missing diagram, timeout alone, or GPU event from another app launch is not a match. Times are Unix epoch seconds; `kill` is the _decision_, not the kernel exit timestamp. The known [incident](https://github.com/openclaw/openclaw/actions/runs/46830603683/job/143287029739) yields app 24983, GPU 25256, JS→kill 3.542 s.
2. **Read the right thread.** `window.txt` clips exported scheduler intervals to `[js, kill]` for that GPU PID and lists the kernel thread IDs from overlapping stack chunks. `gpu-NN-threads.log` contains thread states/CPU deltas and PID-scoped sampled call trees (about one second per chunk). Identify the main/IPC-serving thread from its stack and kernel TID; do not add up times across unrelated GPU worker threads. Sample chunks are weighted call trees, not a chronological list of frames. Do not equate process-local serial IDs with scheduler TIDs.
3. **Runnable but not serviced:** scheduler evidence for that same TID shows it became runnable/ready and stayed off-core for most of the window, with little actual running time. The wakeup, transitions, duration coverage and matching stack must support that interpretation. A runnable sample or 0% host idle alone proves neither starvation nor its cause.
4. **Blocked:** the relevant thread spends the window waiting or uninterruptible, and repeated overlapping stacks show the outstanding synchronous IPC, fence, or driver wait. An idle Mach receive or worker semaphore is normal by itself. Name a driver or IPC dependency only if its call path is visible. If the thread is mostly **on-core**, that is neither runnable starvation nor a blocked wait; inspect the hot frames instead.
5. **Inconclusive is a valid result.** Check `gpu-NN-sched.log` for trace clock anchors, scheduler rows, missing TIDs, omitted rows, unknown states and export status. Check gaps, truncation, permissions and PID lifetime in `gpu-NN-threads.log`. `running-or-runnable` snapshots or near-zero CPU deltas do not distinguish states. If a matched or incomplete trial produced a raw trace, `gpu-NN-PRIVATE.trace` can be opened locally in Instruments: select **System Trace**, the GPU PID and relevant TID; zoom to the recorded JS→kill interval. Compare CPU residency with runnable and blocked intervals; a long gap in collection is not a long wait. A clock offset too coarse to align the interval means no verdict. Exporter compatibility with the installed Xcode is checked at run time.

**What to return:** `window.txt`, the matching `gpu-NN-{match,sched,threads,recorder,observer}.log` files, and `simulator-cleanup.json`, or the first incomplete trial's logs. Review before sharing. The raw System Trace contains **whole-host activity**: keep it private; do not post it or the raw xcresult to a public issue. No data is uploaded automatically.

**Cleanup:** the existing lane shuts down and deletes each device it creates, including on capture failure; observers stop and temporary traces are removed except for retained local diagnostic evidence. Verify the shutdown/delete events in `simulator-cleanup.json`. On external interruption inspect `owned-simulators.txt` and `xcrun simctl list devices`; clean up only those recorded UDIDs still present, not all devices. The detached process must be finished before removing the worktree. Preserve the output directory until you have the evidence you want; it lives outside the checkout. Remove the disposable worktree and the private output when finished. The run's Fastlane snapshot cache is inside its output directory, not your normal Fastlane cache.

**Verification before handoff:** offline replay of the original xcresult and renderer trace matched its app PID, GPU PID and JS→kill interval. The launcher, Fastlane wiring and Python probes were syntax-checked. On Linux, a controlled preflight with simulated Xcode/simctl output accepted 27.1 and 27.2, refused a 27.0-only simulator inventory, and carried a real mise-installed Ruby 4.0.7 and Bundler 4.0.23 into a detached preflight. The four previous hosted control/load trials did not use these profilers. A live stack/scheduler capture on Apple Silicon, peak memory and tracing overhead remain unverified.

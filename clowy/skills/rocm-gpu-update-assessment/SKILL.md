---
name: rocm-gpu-update-assessment
description: When assessing AMD GPU, ROCm, amdgpu, or Ollama update requests, separate system tooling from bundled runtimes and prove whether an update is warranted.
---

# ROCm GPU update assessment

For GPU/NPU purchase, M.2 expansion, or external-GPU questions, follow `references/accelerator-slot-assessment.md` first; establish the physical interface and inference backend before recommending hardware. Use the runtime procedure below for an installed AMD/Ollama stack.

1. Check the Ollama API before inspecting containers or processes, because a healthy API is the direct proof that the service is available regardless of how it is launched.
   - Run: curl -fsS --max-time 5 http://127.0.0.1:11434/api/tags
   - Check: require HTTP success and record the returned model names; distinguish API availability from provider-routing or model-selection problems.

2. Identify the host, kernel, GPU PCI IDs, and architecture before changing packages, because device identity and kernel support determine which stack can be updated safely.
   - Run: uname -a; lspci -nnk | grep -A3 -Ei "vga|display|amd|advanced micro devices"; cat /sys/module/amdgpu/version 2>/dev/null || true
   - Check: record the kernel, amdgpu binding, PCI IDs, and GPU architecture such as gfx1200.

3. Inspect the application runtime separately from system ROCm, because Ollama or another application may ship its own HIP/ROCm libraries.
   - Run: ollama -v 2>&1; readlink -f /usr/local/bin/ollama; systemctl cat ollama 2>/dev/null; find /usr/local/lib/ollama -maxdepth 2 -type f 2>/dev/null | grep -E "hip|rocm|ggml" | head -80
   - Check: distinguish bundled libraries from packages managed by apt and confirm whether the model is GPU-offloaded.

4. Inspect available package updates without modifying the system, because a normal upgrade may only update diagnostic tools.
   - Run: apt-cache policy rocm-smi rocm-core rocm-hip-runtime amdgpu-dkms linux-generic linux-image-generic; apt list --upgradable 2>/dev/null | grep -Ei "rocm|amdgpu|hip|hsa|llvm|linux-image|linux-modules|ollama"
   - Check: report installed version, candidate version, repository origin, and whether an update is actually available.

5. Verify runtime health before attributing performance concerns to an old stack, because successful offload rules out many driver failures.
   - Run: ollama ps; journalctl -u ollama --no-pager -n 200 | grep -Ei "ROCm|HIP|GPU|offload|unsupported|fallback|error"
   - Check: require explicit GPU processing, successful ROCm device discovery, full or expected layer offload, and no unsupported or CPU-fallback errors.

6. Distinguish a loaded idle runner from a stuck inference before stopping anything, because Ollama keeps the model server resident after successful requests.
   - Run: ps -C llama-server -o pid,stat,etime,%cpu,%mem,rss,wchan:24,cmd; curl -fsS --max-time 3 http://127.0.0.1:11434/api/ps; journalctl -u ollama --since "30 sec ago" --no-pager
   - Check: correlate the runner PID with recent HTTP 200 completion and "all slots are idle"; sample the PID for several seconds and inspect GPU activity and logs before considering termination.

7. Treat a stale rocm-smi name or version as a monitoring limitation unless independent evidence shows a runtime problem, because applications can use a newer bundled backend.
   - Check: compare rocm-smi --showdriverversion --showproductname with the application library paths and logs; do not infer Ollama backend version from rocm-smi alone.

8. Do not add an AMD ROCm repository or replace amdgpu during an assessment, because that changes the host stack and can conflict with a bundled application runtime.
   - First capture package policy, current service configuration, and a reproducible baseline benchmark.
   - Only proceed after explicit approval, a rollback path, and a post-update verification plan exist.

9. Benchmark before and after any approved change using the same model, prompt, context, concurrency, and warm-up, because throughput claims require controlled comparison.
   - Record tokens per second, load time, GPU utilization, VRAM use, temperature, errors, and whether offload remains intact.
   - Check: repeat enough runs to distinguish normal variance from a real regression or improvement.

10. Return a concise decision with three parts: what is updateable, what the application actually uses, and whether evidence justifies change; document commands, versions, and verification results without storing credentials.

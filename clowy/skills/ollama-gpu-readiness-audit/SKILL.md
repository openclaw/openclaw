---
name: ollama-gpu-readiness-audit
description: When assessing Ollama on Linux with NVIDIA, Intel Arc, or mixed GPUs, audit drivers and runtime prerequisites read-only and give a safe enablement sequence.
---

# Ollama GPU readiness audit

1. Confirm the target host and SSH route from current user context, then run only read-only checks until the user approves installation; this preserves existing workloads and avoids surprise driver changes.
2. On the target, record OS/kernel, CPU/RAM, Ollama binary/service/API, GPUs and bound kernel drivers with `cat /etc/os-release; uname -r; lscpu; free -h; command -v ollama; ollama --version; systemctl is-active ollama; curl -fsS --max-time 2 http://127.0.0.1:11434/api/version; lspci -nnk | grep -EA4 'VGA compatible controller|3D controller|Display controller'`; treat missing Ollama as a separate CPU-install prerequisite, not a GPU failure.
3. For NVIDIA, check `nvidia-smi`, `/dev/nvidia*`, kernel driver binding, Secure Boot and `ubuntu-drivers devices`; compare the installed/proposed driver with the current Ollama GPU-support documentation and the GPU's compute capability before recommending a driver. Require a reboot and live post-reboot probe after driver changes.
4. For Intel Arc, check `/dev/dri`, bound `i915`/`xe` driver, Vulkan loader and ICD files under `/usr/share/vulkan/icd.d`; compare with Ollama's current Vulkan documentation. Do not infer Vulkan readiness from PCI detection alone.
5. For mixed-vendor systems, report NVIDIA/CUDA and Intel/Vulkan paths separately; do not claim one Ollama instance can use both simultaneously until a local inference and per-device utilization test proves it. Prefer testing each backend independently, then evaluate a separate local endpoint if co-residency is uncertain.
6. Before any installation, inspect distro package candidates, kernel headers, disk space, service ownership and whether the needed sudo is interactive; give a bounded install/reboot plan and wait for explicit approval. Never silently install proprietary drivers, alter BIOS/kernel settings, or expose Ollama on the LAN.
7. Verify only by evidence after approved setup: direct loopback API response, `ollama ps` showing the model processor split, backend logs and per-GPU utilization. Keep the endpoint loopback-bound unless the user explicitly requests network service; document exact host, GPU/backend, live result and remaining limits without secrets.

---
name: openclaw-local-decision-model
description: When enabling local OpenClaw Decision models, configure and verify CPU-only ONNX inference and test its quality and resources.
---

# Procedure

1. Inspect OpenClaw and current provider state: `openclaw --version`; `openclaw plugins list`; `openclaw config get agents.defaults.decisionModel --json`.
2. Check and install the official provider: `npm view @openclaw/onnx version --json`; `openclaw plugins install @openclaw/onnx`; `openclaw onnx models`.
3. Prefer `gliclass-edge-v3.0`, because its pinned download is about 135 MB and it supports choice, score, and boolean evaluations. Run `openclaw onnx download gliclass-edge-v3.0` and `openclaw onnx verify gliclass-edge-v3.0`.
4. Keep inference CPU-only and resident in RAM by setting `plugins.entries.onnx.config.threads=2`, `plugins.entries.onnx.config.maxLoadedModels=1`, and `agents.defaults.decisionModel=onnx/gliclass-edge-v3.0` through `openclaw config set`.
5. Run `openclaw onnx probe gliclass-edge-v3.0` before use, because the probe verifies model loading and all supported answer types.
6. Test representative `decision_evaluate` cases for routing, urgency, and boolean judgments, because a successful probe does not prove task-specific quality; inspect probabilities and false classifications.
7. Measure the worker with `ps -eo pid,comm,%cpu,%mem,rss,args | grep -E 'onnx|inference.worker'`, because CPU-only inference still consumes RAM.
8. Never use this classifier alone for destructive, security-critical, or irreversible actions, because it is a fast filter rather than a general reasoning model.
9. Record model path, CPU limits, probe, latency, memory, and quality caveats in the Obsidian infrastructure vault.

## Preferences

- Keep Decision inference on CPU in RAM and separate from Ollama GPU inference.
- Do not change the primary chat model or Ollama fallback when configuring the Decision role.
- Keep actions gated by normal evidence and confirmation when a wrong classification could cause harm.

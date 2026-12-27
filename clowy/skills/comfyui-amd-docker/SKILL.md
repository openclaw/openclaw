---
name: comfyui-amd-docker
description: When deploying ComfyUI for local AMD logo/image generation, create a persistent ROCm Docker stack, disable public tunnels, and verify HTTP/GPU health.
---

# ComfyUI AMD Docker

Use this procedure when a local ComfyUI container is requested on an AMD ROCm host.

1. Inspect Docker, Compose, free port, storage, and device nodes before pulling an image, because the ROCm image is multi-gigabyte and GPU pass-through must be known first.

   docker --version
   docker compose version
   ss -ltn '( sport = :8188 )'
   df -h /home/brain
   ls -l /dev/kfd /dev/dri
   getent group video
   getent group render

2. Use an AMD-capable ROCm image and verify its runtime generation before pulling a multi-gigabyte image, because older bundled ROCm/PyTorch builds can expose the GPU while failing at HIP kernels. For newer AMD cards, prefer a current ROCm/PyTorch base and build ComfyUI on top of it; record the exact image digest and PyTorch/ROCm versions.

3. Create a dedicated directory with persistent data and bind ComfyUI only to the requested private host address, because models, workflows, and outputs must survive container recreation.

   services:
     comfyui:
       build:
         context: .
         dockerfile: Dockerfile
       image: clowy-comfyui:rocm7.0.2
       container_name: comfyui
       restart: unless-stopped
       ports:
         - "<lan-ip>:8188:8188"
       environment:
         AUTO_UPDATE: "false"
         COMFYUI_ARGS: "--listen 0.0.0.0"
         ROCR_VISIBLE_DEVICES: "1"
         CF_QUICK_TUNNELS: "false"
       devices:
         - /dev/kfd:/dev/kfd
         - /dev/dri:/dev/dri
       group_add:
         - "44"
         - "993"
       security_opt:
         - seccomp=unconfined
       volumes:
         - ./data:/workspace

   Keep the complete /dev/dri hierarchy mounted for ROCm KFD discovery and use ROCR_VISIBLE_DEVICES or HIP_VISIBLE_DEVICES to select the target GPU logically; hard-mounting only one card/render node can make ROCm report no HIP GPUs. Resolve group_add numerically from the host instead of using group names.

4. Disable Cloudflare Quick Tunnels through the image environment, because this stack should remain private; use CF_QUICK_TUNNELS=false and SUPERVISOR_NO_AUTOSTART=quicktunnel. Do not replace Supervisor configuration with a read-only bind mount, because image initialization edits it in place and can cause restart loops.

5. Do not bind-mount a replacement Supervisor config into the image, because image initialization edits its config in place and a read-only mount causes restart loops and unresolved user variables.

6. Pull and start the stack, then verify the container and private HTTP endpoint.

   docker compose pull --quiet
   docker compose up -d
   docker compose ps
   curl -sS -o /dev/null -w '%{http_code}\n' http://<lan-ip>:8188/
   docker exec comfyui supervisorctl status

   Treat HTTP 302 to the protected login as a healthy web result; do not disable authentication merely to obtain HTTP 200.

7. Verify ROCm from the ComfyUI virtual environment and confirm no tunnel process is running.

   docker exec comfyui /opt/environments/python/comfyui/bin/python -c 'import torch; print(torch.__version__, torch.version.hip, torch.cuda.is_available(), torch.cuda.device_count()); print(torch.cuda.get_device_name(0) if torch.cuda.is_available() else "no device")'
   docker exec comfyui pgrep -af cloudflared || true

   Expect a ROCm torch build with torch.cuda.is_available() == True; record the detected GPU but do not assume both cards are exposed merely because the host has two GPUs.

8. Before downloading a requested model, inspect existing checkpoints and workflows, compare viable formats for the installed ComfyUI nodes and available GPU memory, and check the license; choose a compatible format that avoids unnecessary custom nodes. Store large model files on the designated persistent model volume, preserve any existing fallback copy when changing mounts, then verify the file size/checksum, ComfyUI model discovery, and a completed render. Document the model source/license, workflow, output path, and verification in the repository or relevant Obsidian note.

9. For a logo revision, use an English-only positive/negative prompt and Img2Img with the approved reference image, because text-only generation may lose required identity details such as the keyboard, lock symbol, and envelope backpack. Upload the reference through /upload/image before queueing the workflow, verify the returned filename in the LoadImage node, and wait for the prompt history to report outputs.

10. Verify transparency from the output PNG's actual alpha channel instead of trusting a prompt. If the generator returns RGB or a wrong background, restore the approved reference alpha mask in a separate post-process, then verify RGBA mode, image dimensions, alpha extrema, and SHA-256 before using the asset.

11. Restore the requested GPU mode after any CPU fallback render and verify HTTP health, visible GPU count, target GPU architecture, and absence of public tunnel processes.

12. For a ComfyUI tutorial-style LoRA experiment, use the exact graph `CheckpointLoaderSimple → LoraLoader → CLIPTextEncode/KSampler`, keep LoRA strengths conservative (start around 0.05–0.28), and record the model license and SHA-256, because strong style adapters can erase mascot-specific objects.

13. For a true Text2Image test, use `EmptyLatentImage`, set `denoise=1.0`, and remove `LoadImage`/`VAEEncode` reference nodes; use an English-only detailed positive and negative prompt and compare the result separately before replacing an approved Img2Img asset.

14. Do not publish passwords, web tokens, model credentials, or private tunnel URLs in chat, logs, repositories, MEMORY.md, or Obsidian.

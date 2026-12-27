---
name: coral-edge-tpu-inference
description: When using a Google Coral USB accelerator for local image classification, initialize the device, use a compatible isolated runtime, and prove Edge TPU inference.
---

# Coral Edge TPU inference

1. Inspect the device read-only before installing anything because Coral exposes different USB IDs during DFU and normal runtime.
   - Run `lsusb` and record `1a6e:089a` as DFU/bootloader and `18d1:9302` as initialized Coral runtime.
   - Confirm USB 3.x topology with `lsusb -t`; do not infer readiness from USB presence alone.

2. Prefer an isolated Docker runtime because the host may not have a working Coral package repository and host changes are unnecessary for a first proof.
   - Pass the USB tree with `--privileged --device=/dev/bus/usb`.
   - Mount the test image read-only at exactly `/data/oc_chat_logo.png`.
   - Do not change ComfyUI, GPU services, or mining devices during the Coral test.

3. Use Python 3.8 with `tflite-runtime==2.7.0`, `libusb-1.0-0`, NumPy below 2, and the Google `libedgetpu` 2022-10-24 x86_64 runtime because this combination successfully invoked the Coral model.
   - Avoid the stale Python 3.11/TFLite 2.14 image for acceptance; it can allocate the graph but fail at invoke with `EdgeTpuDelegateForCustomOp`.
   - Do not depend on the PyPI `pycoral` package's `pycoral.utils` modules; use `tflite_runtime.interpreter.Interpreter` with `load_delegate('/usr/local/lib/libedgetpu.so.1', {'device':'usb'})`.

4. Prove inference rather than delegate loading because allocation alone is insufficient.
   - Allocate tensors, resize the image to the model input, call `invoke()`, read the output tensor, and print `delegate_ok=true` only after successful invocation.
   - Record input/output tensor shapes and a bounded top-label result.
   - The accepted proof used MobileNet-v1 Edge TPU, input `[1,224,224,3]`, output `[1,1001]`, and an OC_CHAT logo classification.

5. Use the canonical accepted image and invocation for every acceptance run because stale images can emit misleading Python 3.11/Pillow errors.
   - Build `Dockerfile.coral-test` from `python:3.8-slim`.
   - Pin `tflite-runtime==2.7.0`, `libusb-1.0-0`, NumPy below 2, and the Google `libedgetpu` 2022-10-24 x86_64 runtime.
   - Tag the result `local-coral-classifier:direct-runtime`.
   - Run exactly: `docker run --rm --privileged --device=/dev/bus/usb -v <image>:/data/oc_chat_logo.png:ro local-coral-classifier:direct-runtime`.
   - Verify `docker image inspect` reports Python 3.8 before the run; do not accept `local-coral-classifier:test` or `local-coral-classifier:pycoral` as proof.

6. If the device returns to `1a6e:089a`, treat it as DFU state and ask for a physical unplug/replug before firmware or reset work because an unprivileged USB reset may fail with `No such device found`.

7. For OpenClaw integration, a MobileNet class label is not OCR or general image understanding. Before configuring a media CLI globally, check the installed version's media routing: successful preprocessing can replace the original image with text, while a vision-capable reply model may bypass preprocessing. Keep a classifier supplemental unless its output meets the requested task. Verify automatic use with a representative attachment: confirm the Coral actually ran and the ordinary vision path still receives the original when needed. A standalone container test proves neither.

8. Document the USB IDs, runtime versions, exact Docker invocation, model, input/output shapes, inference result, and unresolved gaps in the relevant Obsidian note without storing credentials or private data.

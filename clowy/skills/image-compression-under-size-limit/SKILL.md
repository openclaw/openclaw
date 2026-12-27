---
name: image-compression-under-size-limit
description: When an attached image must fit a byte limit, locate the media file, preserve orientation, compress with a temporary Sharp install, and verify the output size.
---

# Compress an image under a byte limit

1. Locate the actual inbound media file before editing it, because chat attachments may not use the visible filename. Use:
   `find /home/brain/.openclaw/media/inbound /tmp /mnt/data -type f \( -iname '*.jpg' -o -iname '*.jpeg' -o -iname '*.png' -o -iname '*.webp' \) -mmin -30 | head -30`
   Confirm the candidate with `file` and record its dimensions without storing personal image metadata.

2. Prefer an available image encoder; if none is available, install Sharp only into `/tmp/openclaw-image-tools`, because system packages and the workspace should remain unchanged. If installation is blocked, do not assume Sharp is available: check for another local encoder and use a thumbnailer only if its output format and dimensions can be verified.

3. Preserve EXIF orientation, resize only when needed, and iterate compression until the output is at or below the requested byte limit. With Sharp, use `rotate()`, progressive JPEG, mozjpeg, and descending quality; write to `/home/brain/.openclaw/media/outbound/<descriptive-name>.<actual-extension>`. For any encoder, make the extension match the actual encoded format—renaming a PNG to `.jpg` does not convert it.

4. Verify the result before sending it:
   `file /home/brain/.openclaw/media/outbound/<name>.jpg`
   `stat -c '%s %n' /home/brain/.openclaw/media/outbound/<name>.jpg`
   Require size <= the requested limit and confirm the output is a readable image.

5. Send only the verified output path as an image attachment, and report the final dimensions and byte size. Do not retain or document personal image content unless explicitly requested.

## Standing preferences

- Keep the original file unchanged.
- Preserve aspect ratio and correct EXIF orientation.
- Never claim a size limit was met without checking the output byte count.
- Do not expose image metadata, secrets, or local paths beyond what is needed to deliver the attachment.

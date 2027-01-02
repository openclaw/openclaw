---
summary: "Why a generated image or PDF was not delivered to chat"
title: "Media and attachments"
read_when:
  - A skill produced a file but nothing was sent
---

## Media and attachments

<AccordionGroup>
  <Accordion title="My skill generated an image/PDF, but nothing was sent">
    The agent must attach the file, not just mention its path in text. To test the channel, send the file yourself:

    ```bash
    openclaw message send --target +15555550123 --message "Here you go" --media /path/to/file.png
    ```

    Then check that:

    - The channel supports media and the target is allowed.
    - The file is within the [size limits](/nodes/images#limits-and-errors).
    - The file type is supported: images, audio, video, PDF, Office documents, archives (gzip, ZIP, tar, 7z), EPUB files with a bounded archive directory, and text files such as Markdown, TXT, JSON, and YAML.
    - The path is allowed. With `tools.fs.workspaceOnly=true`, only workspace, media, and sandbox files can be sent.

    By default (`tools.fs.workspaceOnly=false`), the agent can attach any supported file that it can read. OpenClaw does not scan files or archives for secrets. Keep sensitive files where the agent cannot read them, or set `tools.fs.workspaceOnly=true`.

  </Accordion>
</AccordionGroup>

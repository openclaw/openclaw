import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";

export default definePluginEntry({
  id: "document-extract",
  name: "Document Extraction",
  description: "Extract text and fallback page images from local document attachments.",
  register() {},
});

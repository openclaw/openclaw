import type { Server } from "node:http";

export function createDocsPreviewServer(directory: string): Promise<Server>;

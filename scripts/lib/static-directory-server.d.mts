import type { Server } from "node:http";

export function createStaticDirectoryServer(directory: string): Promise<Server>;

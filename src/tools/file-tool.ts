import * as fs from 'fs/promises';
import { PathTraversalGuard } from '../security/path-guard';

/**
 * Secure file operations for AI agents
 * All paths validated against sandbox escape attacks
 */
export class FileTool {
  private pathGuard: PathTraversalGuard;
  
  constructor(sandboxRoot: string) {
    this.pathGuard = new PathTraversalGuard(sandboxRoot);
  }
  
  /**
   * Read file with path traversal protection
   */
  async readFile(userPath: string): Promise<string> {
    const safePath = this.pathGuard.validateReadPath(userPath);
    return fs.readFile(safePath, 'utf-8');
  }
  
  /**
   * Write file with path traversal protection
   */
  async writeFile(userPath: string, content: string): Promise<void> {
    const safePath = this.pathGuard.validateWritePath(userPath);
    return fs.writeFile(safePath, content, 'utf-8');
  }
  
  /**
   * List directory with path traversal protection
   */
  async listDir(userPath: string): Promise<string[]> {
    const safePath = this.pathGuard.validateReadPath(userPath);
    const stat = await fs.stat(safePath);
    if (!stat.isDirectory()) {
      throw new Error(`Not a directory: ${userPath}`);
    }
    return fs.readdir(safePath);
  }
  
  /**
   * Delete file with path traversal protection
   */
  async deleteFile(userPath: string): Promise<void> {
    const safePath = this.pathGuard.validateReadPath(userPath);
    return fs.unlink(safePath);
  }
}

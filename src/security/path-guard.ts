import * as path from 'path';
import * as fs from 'fs';

/**
 * Security guards for AI agent tool execution
 * Prevents path traversal and command injection attacks
 */

export class PathTraversalGuard {
  constructor(private sandboxRoot: string) {
    // Normalize sandbox root
    this.sandboxRoot = path.resolve(sandboxRoot);
  }

  /**
   * Validate and sanitize user-provided path
   * @throws Error if path escapes sandbox or uses symlinks to escape
   */
  validatePath(userPath: string): string {
    // Resolve to absolute path within sandbox
    const resolved = path.resolve(this.sandboxRoot, userPath);
    
    // Check if resolved path is within sandbox (prevent ../ attacks)
    if (!resolved.startsWith(this.sandboxRoot + path.sep) && resolved !== this.sandboxRoot) {
      throw new Error(`Path traversal detected: '${userPath}' escapes sandbox '${this.sandboxRoot}'`);
    }
    
    // Check for symlinks pointing outside sandbox
    try {
      const real = fs.realpathSync(resolved);
      if (!real.startsWith(this.sandboxRoot + path.sep) && real !== this.sandboxRoot) {
        throw new Error(`Symlink escape detected: '${userPath}' resolves to '${real}' outside sandbox`);
      }
      return real;
    } catch (e: any) {
      // File doesn't exist yet (ENOENT), that's OK for write operations
      if (e.code === 'ENOENT') {
        return resolved;
      }
      throw e;
    }
  }

  /**
   * Validate path for read operations (must exist)
   */
  validateReadPath(userPath: string): string {
    const safePath = this.validatePath(userPath);
    if (!fs.existsSync(safePath)) {
      throw new Error(`File not found: ${userPath}`);
    }
    return safePath;
  }

  /**
   * Validate path for write operations (parent must exist)
   */
  validateWritePath(userPath: string): string {
    const safePath = this.validatePath(userPath);
    const parentDir = path.dirname(safePath);
    if (!fs.existsSync(parentDir)) {
      throw new Error(`Parent directory does not exist: ${parentDir}`);
    }
    return safePath;
  }
}

export class CommandInjectionGuard {
  // Dangerous shell metacharacters and patterns
  private dangerousPatterns = [
    /[;&|`$]/,              // Shell metacharacters (;, &, |, `, $)
    /\$\{.*\}/,             // Variable expansion ${VAR}
    /\$\((.*)\)/,           // Command substitution $(cmd)
    /\\x[0-9a-f]{2}/i,      // Hex escapes \x41
    /\\u[0-9a-f]{4}/i,      // Unicode escapes \u0041
    /\\[0-7]{1,3}/,         // Octal escapes \101
    /\n|\r/,                // Newlines (can break command structure)
  ];

  /**
   * Validate command string for injection attempts
   * @throws Error if dangerous patterns detected
   */
  validateCommand(cmd: string, allowedCommands: string[] = []): void {
    // Check for dangerous patterns
    for (const pattern of this.dangerousPatterns) {
      if (pattern.test(cmd)) {
        throw new Error(`Command injection detected: '${cmd}' contains dangerous pattern matching ${pattern}`);
      }
    }
    
    // Whitelist check (if provided)
    if (allowedCommands.length > 0) {
      const baseCmd = cmd.trim().split(/\s+/)[0];
      if (!allowedCommands.includes(baseCmd)) {
        throw new Error(`Command not whitelisted: '${baseCmd}' (allowed: ${allowedCommands.join(', ')})`);
      }
    }
  }

  /**
   * Parse command into safe array format (no shell interpolation)
   */
  parseCommand(cmd: string): { command: string; args: string[] } {
    this.validateCommand(cmd);
    const parts = cmd.trim().split(/\s+/);
    return {
      command: parts[0],
      args: parts.slice(1)
    };
  }
}

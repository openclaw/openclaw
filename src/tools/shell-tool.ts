import { execFile } from 'child_process';
import { promisify } from 'util';
import { CommandInjectionGuard } from '../security/path-guard';

const execFileAsync = promisify(execFile);

/**
 * Secure shell execution for AI agents
 * Prevents command injection via whitelist + safe exec
 */
export class ShellTool {
  private cmdGuard: CommandInjectionGuard;
  private allowedCommands: string[];
  
  constructor(allowedCommands: string[] = ['ls', 'cat', 'grep', 'find', 'echo', 'head', 'tail', 'wc']) {
    this.cmdGuard = new CommandInjectionGuard();
    this.allowedCommands = allowedCommands;
  }
  
  /**
   * Execute command with injection protection
   * Uses execFile (not exec) to avoid shell interpolation
   */
  async execute(cmd: string): Promise<{ stdout: string; stderr: string }> {
    // Validate command against injection patterns and whitelist
    this.cmdGuard.validateCommand(cmd, this.allowedCommands);
    
    // Parse into command + args array (no shell)
    const { command, args } = this.cmdGuard.parseCommand(cmd);
    
    // Use execFile (safe) instead of exec (vulnerable to injection)
    try {
      const result = await execFileAsync(command, args, {
        timeout: 30000,  // 30s timeout
        maxBuffer: 1024 * 1024,  // 1MB buffer
        shell: false  // Explicitly disable shell
      });
      
      return {
        stdout: result.stdout,
        stderr: result.stderr
      };
    } catch (error: any) {
      throw new Error(`Command execution failed: ${error.message}`);
    }
  }
  
  /**
   * Execute with streaming output (for long-running commands)
   */
  executeStream(cmd: string, onStdout: (data: string) => void, onStderr: (data: string) => void): void {
    this.cmdGuard.validateCommand(cmd, this.allowedCommands);
    const { command, args } = this.cmdGuard.parseCommand(cmd);
    
    const { spawn } = require('child_process');
    const child = spawn(command, args, { shell: false });
    
    child.stdout.on('data', (data: Buffer) => onStdout(data.toString()));
    child.stderr.on('data', (data: Buffer) => onStderr(data.toString()));
    
    child.on('error', (err: Error) => {
      throw new Error(`Spawn failed: ${err.message}`);
    });
  }
}

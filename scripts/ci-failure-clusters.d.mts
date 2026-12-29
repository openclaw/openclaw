type GitHubResponse = {
  status: number | null;
  stdout: Buffer;
  stderr: Buffer;
  error?: NodeJS.ErrnoException;
};

export function scan(
  start: string,
  end: string,
  options?: {
    request?: (route: string) => GitHubResponse;
    wait?: (milliseconds: number) => Promise<unknown>;
    print?: (line: string) => void;
    warn?: (line: string) => void;
  },
): Promise<number>;

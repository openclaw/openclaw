#define _GNU_SOURCE
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static long long micros(struct timeval value) {
  return (long long)value.tv_sec * 1000000 + value.tv_usec;
}

int main(int argc, char **argv) {
  if (argc != 4 || (strcmp(argv[2], "-b") && strcmp(argv[2], "-B"))) {
    fputs("usage: sandbox-template-git-checkout <directory> -b|-B <revision>\n", stderr);
    return 2;
  }
  // Unprivileged observers may lose permission to open /proc/<pid>/io at exit.
  // Hold the child until the parent has the descriptor, then read it at exit.
  int gate[2];
  if (pipe(gate)) {
    perror("pipe");
    return 1;
  }
  struct timespec start, end;
  if (clock_gettime(CLOCK_MONOTONIC, &start) != 0) return 1;
  pid_t child = fork();
  if (child == -1) {
    perror("fork");
    return 1;
  }
  if (!child) {
    close(gate[1]);
    char unused;
    ssize_t n;
    do {
      n = read(gate[0], &unused, 1);
    } while (n == -1 && errno == EINTR);
    close(gate[0]);
    if (n != 0) _exit(126);
    if (dup2(STDERR_FILENO, STDOUT_FILENO) == -1) _exit(126);
    execlp("git", "git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
           "-C", argv[1], "checkout", "--quiet", argv[2],
           "openclaw-template", argv[3], (char *)NULL);
    perror("git checkout");
    _exit(127);
  }

  close(gate[0]);
  char path[64], counters[1024];
  snprintf(path, sizeof(path), "/proc/%d/io", child);
  FILE *file = fopen(path, "r");
  if (!file) perror("opening checkout I/O counters");
  close(gate[1]);

  // Reaping releases the counters. Always reap even after an incomplete read.
  siginfo_t info;
  int ready;
  do {
    ready = waitid(P_PID, child, &info, WEXITED | WNOWAIT);
  } while (ready == -1 && errno == EINTR);
  if (ready != 0) perror("waitid");
  size_t size = file && ready == 0 ? fread(counters, 1, sizeof(counters), file) : 0;
  if (file) {
    if (!feof(file) || ferror(file)) size = 0;
    fclose(file);
  }

  struct rusage usage;
  int status;
  while (wait4(child, &status, 0, &usage) == -1) {
    if (errno == EINTR) continue;
    perror("wait4");
    return 1;
  }
  if (clock_gettime(CLOCK_MONOTONIC, &end) != 0) return 1;
  if (WIFSIGNALED(status)) return 128 + WTERMSIG(status);
  if (!WIFEXITED(status)) return 1;
  if (WEXITSTATUS(status)) return WEXITSTATUS(status);
  if (!size) {
    fputs("Missing or incomplete checkout I/O counters\n", stderr);
    return 1;
  }
  long long elapsed = (long long)(end.tv_sec - start.tv_sec) * 1000000000 + end.tv_nsec - start.tv_nsec;
  printf("%lld %lld %lld\n", elapsed / 1000, micros(usage.ru_utime), micros(usage.ru_stime));
  return fwrite(counters, 1, size, stdout) != size || fflush(stdout) == EOF;
}

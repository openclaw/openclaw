

#define _GNU_SOURCE
#include <dlfcn.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>
#include <sys/syscall.h>

extern void *__libc_malloc(size_t);
extern void *__libc_calloc(size_t, size_t);
extern void *__libc_realloc(void *, size_t);
static unsigned long calls, bytes;
static pid_t owner;
static int emitted;

static void account(size_t n) {
  pid_t pid = getpid();
  if (owner != pid) { owner = pid; calls = bytes = 0; emitted = 0; }
  calls++;
  bytes += n;
}
void *malloc(size_t n) { account(n); return __libc_malloc(n); }
void *calloc(size_t n, size_t s) { account(n * s); return __libc_calloc(n, s); }
void *realloc(void *p, size_t n) { account(n); return __libc_realloc(p, n); }
static void emit(void) {
  if (owner != getpid() || emitted++) return;
  const char *p = getenv("OPENCLAW_ALLOC_LOG");
  if (!p) return;
  char buffer[160];
  int length = snprintf(buffer, sizeof(buffer), "{\"calls\":%lu,\"bytes\":%lu}\n", calls, bytes);
  int fd = open(p, O_WRONLY | O_CREAT | O_APPEND, 0600);
  if (fd >= 0) { write(fd, buffer, length); close(fd); }
}
__attribute__((destructor)) static void finish(void) { emit(); }
int execve(const char *p, char *const args[], char *const env[]) {
  int (*next)(const char *, char *const[], char *const[]) = dlsym(RTLD_NEXT, "execve");

  emit();
  return next(p, args, env);
}


void _exit(int code) {
  emit();
  syscall(SYS_exit_group, code);
  __builtin_unreachable();
}



pid_t vfork(void) { return fork(); }

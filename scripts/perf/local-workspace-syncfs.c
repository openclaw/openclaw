#define _GNU_SOURCE
#include <errno.h>
#include <unistd.h>

int syncfs_errno(int fd) {
  return syncfs(fd) == 0 ? 0 : errno;
}

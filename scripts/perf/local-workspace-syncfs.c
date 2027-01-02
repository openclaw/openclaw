extern int syncfs(int fd);
extern int *__errno_location(void);

int syncfs_errno(int fd) {
  return syncfs(fd) == 0 ? 0 : *__errno_location();
}

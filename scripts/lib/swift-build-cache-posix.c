#if defined(__APPLE__)
#define _DARWIN_C_SOURCE
#else
#define _POSIX_C_SOURCE 200809L
#endif
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <node_api.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static napi_value system_error(napi_env env, int error) {
  napi_value message, exception, number;
  napi_create_string_utf8(env, strerror(error), NAPI_AUTO_LENGTH, &message);
  napi_create_error(env, NULL, message, &exception);
  napi_create_int32(env, -error, &number);
  napi_set_named_property(env, exception, "errno", number);
  napi_throw(env, exception);
  return NULL;
}

// Names arrive as raw directory-entry bytes. Each operation is relative to its
// held directory, so a component must not be able to change the starting point.
static char *component(napi_env env, napi_value value) {
  void *bytes;
  size_t size;
  if (napi_get_buffer_info(env, value, &bytes, &size) != napi_ok || size == 0 ||
      size == SIZE_MAX || memchr(bytes, '\0', size) ||
      memchr(bytes, '/', size) || (size == 1 && !memcmp(bytes, ".", 1)) ||
      (size == 2 && !memcmp(bytes, "..", 2))) {
    napi_throw_type_error(env, NULL, "Expected a single filename component");
    return NULL;
  }
  // The mounted filesystem determines its name limit. Pass the complete entry
  // to openat.
  char *name = malloc(size + 1);
  if (!name) {
    system_error(env, ENOMEM);
    return NULL;
  }
  memcpy(name, bytes, size);
  name[size] = '\0';
  return name;
}

static napi_value open_at(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value args[3], result;
  int32_t directory = -1, flags = 0;
  napi_get_cb_info(env, info, &argc, args, NULL, NULL);
  napi_get_value_int32(env, args[0], &directory);
  napi_get_value_int32(env, args[2], &flags);
  char *name = component(env, args[1]);
  if (!name)
    return NULL;

  int fd = openat(directory, name, flags | O_CLOEXEC | O_NOFOLLOW, 0644);
  int error = errno;
  free(name);
  if (fd < 0)
    return system_error(env, error);
  napi_create_int32(env, fd, &result);
  return result;
}

static napi_value read_directory(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value arg, entries;
  int32_t directory = -1;
  napi_get_cb_info(env, info, &argc, &arg, NULL, NULL);
  napi_get_value_int32(env, arg, &directory);
  int owned = dup(directory);
  if (owned < 0)
    return system_error(env, errno);
  DIR *stream = fdopendir(owned);
  if (!stream) {
    int error = errno;
    close(owned);
    return system_error(env, error);
  }

  napi_create_array(env, &entries);
  uint32_t index = 0;
  for (;;) {
    errno = 0;
    struct dirent *entry = readdir(stream);
    if (!entry) {
      int error = errno;
      closedir(stream);
      return error ? system_error(env, error) : entries;
    }
    if (!strcmp(entry->d_name, ".") || !strcmp(entry->d_name, ".."))
      continue;
    napi_value name;
    napi_create_buffer_copy(env, strlen(entry->d_name), entry->d_name, NULL,
                            &name);
    napi_set_element(env, entries, index++, name);
  }
}

static napi_value restore_time(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2], result;
  int32_t fd = -1;
  int64_t ns;
  bool lossless;
  napi_get_cb_info(env, info, &argc, args, NULL, NULL);
  napi_get_value_int32(env, args[0], &fd);
  if (napi_get_value_bigint_int64(env, args[1], &ns, &lossless) != napi_ok ||
      !lossless || ns < 0) {
    napi_throw_range_error(env, NULL, "Invalid input timestamp");
    return NULL;
  }
  // Hashing may have updated atime. Only the mtime of this verified inode
  // belongs to the cache.
  struct timespec times[2] = {{0, UTIME_OMIT},
                              {ns / 1000000000, ns % 1000000000}};
  if (futimens(fd, times) < 0)
    return system_error(env, errno);
  napi_get_undefined(env, &result);
  return result;
}

static napi_value finish_temporary(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value args[3], result;
  int32_t directory = -1;
  napi_get_cb_info(env, info, &argc, args, NULL, NULL);
  napi_get_value_int32(env, args[0], &directory);
  char *temporary = component(env, args[1]);
  if (!temporary)
    return NULL;
  char *destination = argc == 3 ? component(env, args[2]) : NULL;
  if (argc == 3 && !destination) {
    free(temporary);
    return NULL;
  }
  int status = destination
                   ? renameat(directory, temporary, directory, destination)
                   : unlinkat(directory, temporary, 0);
  int error = errno;
  free(temporary);
  free(destination);
  if (status < 0)
    return system_error(env, error);
  napi_get_undefined(env, &result);
  return result;
}

static napi_value initialize(napi_env env, napi_value exports) {
  napi_property_descriptor methods[] = {
      {"openAt", NULL, open_at, NULL, NULL, NULL, napi_default, NULL},
      {"readDirectory", NULL, read_directory, NULL, NULL, NULL, napi_default,
       NULL},
      {"restoreTime", NULL, restore_time, NULL, NULL, NULL, napi_default, NULL},
      {"finishTemporary", NULL, finish_temporary, NULL, NULL, NULL,
       napi_default, NULL},
  };
  napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]),
                         methods);
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, initialize)

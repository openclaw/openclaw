#include <algorithm>
#include <csignal>
#include <cstdint>
#include <cstdio>
#include <dlfcn.h>
#include <exception>
#include <functional>
#include <iostream>
#include <optional>
#include <regex>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>
#ifdef __APPLE__
#include <mach/mach_time.h>
#else
#include <time.h>
#endif

namespace parallels {
using Handle = void*;
using Result = int32_t;
using UInt = uint32_t;
using Clock = std::function<uint64_t()>;
constexpr uint64_t Millisecond = 1000000;
constexpr UInt MaxTimeout = 2147483647;
constexpr UInt CleanupTimeout = 5000;
volatile std::sig_atomic_t interrupted = 0;

struct Interrupted : std::runtime_error {
  Interrupted() : std::runtime_error("interrupted") {}
};

uint64_t monotonicNanoseconds() {
  // Match Node's libuv hrtime clock, including sleep on Darwin, so process
  // startup cannot reset the absolute command deadline supplied by Node.
#ifdef __APPLE__
  mach_timebase_info_data_t timebase;
  if (mach_timebase_info(&timebase) != KERN_SUCCESS) throw std::runtime_error("monotonic clock unavailable");
  return mach_continuous_time() * timebase.numer / timebase.denom;
#else
  timespec value;
  if (clock_gettime(CLOCK_MONOTONIC, &value) != 0) throw std::runtime_error("monotonic clock unavailable");
  return uint64_t(value.tv_sec) * 1000000000 + value.tv_nsec;
#endif
}

std::string sdkError(const std::string& operation, Result code) {
  char value[11];
  std::snprintf(value, sizeof(value), "0x%08x", static_cast<UInt>(code));
  return operation + ": SDK error " + value;
}

void checked(Result code, const char* operation) {
  if (code != 0) {
    throw std::runtime_error(sdkError(operation, code));
  }
}

struct JobError : std::runtime_error {
  Result code;
  explicit JobError(Result value) : std::runtime_error(sdkError("job operation", value)), code(value) {}
};

// These are the installed binary's private C signatures, including its integer
// event selector. The Node entry admits only the already-verified CLI digests.
#define PARALLELS_API(X) \
  X(Result, PrlApi_InitEx, UInt, int, UInt, UInt) \
  X(Result, PrlApi_Deinit) \
  X(Result, PrlHandle_Free, Handle) \
  X(Result, PrlSrv_Create, Handle*) \
  X(Result, PrlLoginParams_Create, Handle*) \
  X(Result, PrlLoginParams_SetFlags, Handle, UInt) \
  X(Handle, PrlSrv_LoginLocalWithParams, Handle, Handle) \
  X(Handle, PrlSrv_Logoff, Handle) \
  X(Handle, PrlSrv_GetVmConfig, Handle, const char*, UInt) \
  X(Handle, PrlVm_TerminalConnect, Handle, UInt) \
  X(Result, PrlVm_TerminalDisconnect, Handle) \
  X(Handle, PrlVm_LoginInGuest, Handle, const char*, const char*, UInt) \
  X(Handle, PrlVmGuest_Logout, Handle, UInt) \
  X(Result, PrlApi_CreateStringsList, Handle*) \
  X(Result, PrlStrList_AddItem, Handle, const char*) \
  X(Handle, PrlVmGuest_RunProgram, Handle, const char*, Handle, Handle, UInt, int, int, int) \
  X(Result, PrlJob_Wait, Handle, UInt) \
  X(Result, PrlJob_GetRetCode, Handle, Result*) \
  X(Result, PrlJob_GetResult, Handle, Handle*) \
  X(Result, PrlResult_GetParam, Handle, Handle*) \
  X(Result, PrlJob_GetEvent, Handle, Handle*) \
  X(Result, PrlEvent_GetParamByName, Handle, UInt, Handle*) \
  X(Result, PrlEvtPrm_ToUint32, Handle, UInt*)

struct Api {
  void* library;
#define DECLARE(result, name, ...) result (*name)(__VA_ARGS__);
  PARALLELS_API(DECLARE)
#undef DECLARE
  explicit Api(const char* path) : library(dlopen(path, RTLD_NOW | RTLD_LOCAL)) {
    if (!library) {
      throw std::runtime_error("SDK unavailable");
    }
    try {
#define LOAD(result, name, ...) \
      name = reinterpret_cast<decltype(name)>(dlsym(library, #name)); \
      if (!name) throw std::runtime_error("SDK entry unavailable: " #name);
      PARALLELS_API(LOAD)
#undef LOAD
    } catch (...) {
      dlclose(library);
      throw;
    }
  }
  Api(const Api&) = delete;
  Api& operator=(const Api&) = delete;
  ~Api() { dlclose(library); }
};
#undef PARALLELS_API

struct Options {
  uint64_t deadline;
  UInt parameter;
  bool windows;
  bool currentUser;
  std::string vm;
  std::vector<std::string> command;
};

Options options(uint64_t deadline, UInt parameter, bool windows, std::vector<std::string> args) {
  if (args.size() < 3 || args[0] != "exec") {
    throw std::runtime_error("SDK route supports only exec VM [--current-user] COMMAND...");
  }
  if (args[1].empty() || args[1][0] == '-') {
    throw std::runtime_error("SDK route requires a VM name or UUID before command options");
  }
  bool current = args[2] == "--current-user";
  auto start = args.begin() + (current ? 3 : 2);
  if (start == args.end() || (!start->empty() && (*start)[0] == '-')) {
    throw std::runtime_error("SDK route requires a command; only --current-user is supported");
  }
  return {deadline, parameter, windows, current, args[1], {start, args.end()}};
}

class GuestSdk {
  Api& api;
  Clock now;
  uint64_t deadline;
  UInt parameter;
  bool closing = false;
  std::vector<std::function<void()>> resources;
public:
  std::exception_ptr cleanupError;
  std::optional<UInt> exitCode;

  GuestSdk(Api& api, uint64_t deadline, UInt parameter, Clock now)
      : api(api), now(std::move(now)), deadline(deadline), parameter(parameter) {}

  void initialize() {
    checked(api.PrlApi_InitEx(0xb0000, 0, 0, 0), "InitEx");
    resources.push_back([this] { checked(api.PrlApi_Deinit(), "PrlApi_Deinit"); });
  }

  void close() {
    closing = true;
    deadline = now() + CleanupTimeout * Millisecond;
    while (!resources.empty()) {
      auto release = std::move(resources.back());
      resources.pop_back();
      try {
        release();
      } catch (...) {
        if (!cleanupError) cleanupError = std::current_exception();
      }
    }
  }

  Handle own(Handle handle) {
    if (!handle) throw std::runtime_error("SDK returned an invalid handle");
    resources.push_back([this, handle] { checked(api.PrlHandle_Free(handle), "PrlHandle_Free"); });
    return handle;
  }

  template <typename Function, typename... Args>
  Handle output(const char* name, Function function, Args... args) {
    Handle handle = nullptr;
    checked(function(args..., &handle), name);
    return own(handle);
  }

  UInt remaining() {
    if (interrupted && !closing) throw Interrupted();
    auto current = now();
    if (current >= deadline) throw std::runtime_error("SDK command budget exhausted");
    auto value = deadline - current;
    return static_cast<UInt>(std::min<uint64_t>(value / Millisecond + (value % Millisecond != 0), MaxTimeout));
  }

  void wait(Handle job) {
    auto waited = api.PrlJob_Wait(job, remaining());
    if (interrupted && !closing) throw Interrupted();
    checked(waited, "PrlJob_Wait");
    Result code = 0;
    checked(api.PrlJob_GetRetCode(job, &code), "PrlJob_GetRetCode");
    if (code) throw JobError(code);
  }

  void finish(Handle job) { wait(own(job)); }

  Handle result(Handle job) {
    finish(job);
    auto value = output("PrlJob_GetResult", api.PrlJob_GetResult, job);
    return output("PrlResult_GetParam", api.PrlResult_GetParam, value);
  }

  template <typename Function, typename... Args>
  void cleanupJob(Function function, Args... args) {
    Handle job = function(args...);
    if (!job) throw std::runtime_error("SDK returned an invalid cleanup job");
    try {
      wait(job);
    } catch (...) {
      checked(api.PrlHandle_Free(job), "PrlHandle_Free");
      throw;
    }
    checked(api.PrlHandle_Free(job), "PrlHandle_Free");
  }

  Handle connect(const std::string& name) {
    auto server = output("PrlSrv_Create", api.PrlSrv_Create);
    auto login = output("PrlLoginParams_Create", api.PrlLoginParams_Create);
    checked(api.PrlLoginParams_SetFlags(login, 4), "LoginParams_SetFlags");
    finish(api.PrlSrv_LoginLocalWithParams(server, login));
    resources.push_back([this, server] { cleanupJob(api.PrlSrv_Logoff, server); });
    std::string identifier = name;
    if (std::regex_match(name, std::regex("[0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}"))) {
      identifier = "{" + name + "}";
    }
    Handle vm;
    try {
      vm = result(api.PrlSrv_GetVmConfig(server, identifier.c_str(), 0x1800));
    } catch (const JobError& error) {
      if (identifier == name || error.code != -105) throw;
      vm = result(api.PrlSrv_GetVmConfig(server, name.c_str(), 0x1000));
    }
    finish(api.PrlVm_TerminalConnect(vm, 0));
    resources.push_back([this, vm] {
      checked(api.PrlVm_TerminalDisconnect(vm), "PrlVm_TerminalDisconnect");
    });
    return vm;
  }

  Handle loginGuest(Handle vm, bool current) {
    auto selector = current ? "4a5533a7-31c6-4d7a-a400-1f330dc57a9d" : "531582ac-3dce-446f-8c26-dd7e3384dcf4";
    auto guest = result(api.PrlVm_LoginInGuest(vm, selector, nullptr, 0));
    resources.push_back([this, guest] { cleanupJob(api.PrlVmGuest_Logout, guest, 0); });
    return guest;
  }

  int run(Handle guest, const Options& input) {
    auto args = output("PrlApi_CreateStringsList", api.PrlApi_CreateStringsList);
    auto env = output("PrlApi_CreateStringsList", api.PrlApi_CreateStringsList);
    std::string command = input.command[0];
    for (size_t i = 1; i < input.command.size(); ++i) {
      if (input.windows) {
        checked(api.PrlStrList_AddItem(args, input.command[i].c_str()), "PrlStrList_AddItem");
      } else {
        command += " " + input.command[i];
      }
    }
    remaining();
    auto job = api.PrlVmGuest_RunProgram(guest, command.c_str(), args, env,
                                        0xb808 | (input.currentUser ? 0x20000 : 0), 0, 1, 2);
    finish(job);
    auto event = output("PrlJob_GetEvent", api.PrlJob_GetEvent, job);
    auto value = output("PrlEvent_GetParamByName", api.PrlEvent_GetParamByName, event, parameter);
    UInt code = 0;
    checked(api.PrlEvtPrm_ToUint32(value, &code), "exit code");
    exitCode = code;
    if (input.windows && code > 255) {
      char status[11];
      std::snprintf(status, sizeof(status), "0x%08x", code);
      std::cerr << "[parallels-exec] Windows guest exit code " << status << "\n";
    }
    return static_cast<int>(input.windows ? std::min(code, UInt(255)) : code & 255);
  }
};

int execute(const char* library, const Options& input, Clock now = monotonicNanoseconds) {
  if (now() >= input.deadline) throw std::runtime_error("SDK command budget exhausted");
  Api api(library);
  GuestSdk sdk(api, input.deadline, input.parameter, now);
  std::exception_ptr failure;
  int code = 125;
  try {
    sdk.initialize();
    auto vm = sdk.connect(input.vm);
    auto guest = sdk.loginGuest(vm, input.currentUser);
    code = sdk.run(guest, input);
  } catch (...) {
    failure = std::current_exception();
  }
  // Cleanup drains jobs without clearing the signal latch. An interrupt during
  // result extraction or cleanup must still determine the command outcome.
  sdk.close();
  if (interrupted) failure = std::make_exception_ptr(Interrupted());
  if (sdk.cleanupError) {
    if (failure || (sdk.exitCode && *sdk.exitCode != 0)) {
      try {
        std::rethrow_exception(sdk.cleanupError);
      } catch (const std::exception& error) {
        std::cerr << "[parallels-exec] cleanup failed: " << error.what() << "\n";
      }
    } else {
      failure = sdk.cleanupError;
    }
  }
  if (failure) std::rethrow_exception(failure);
  return code;
}

int report(const std::function<int()>& operation) {
  int code = 125;
  try {
    return operation();
  } catch (const Interrupted& error) {
    code = 130;
    std::cerr << "[parallels-exec] " << error.what() << "\n";
  } catch (const std::exception& error) {
    std::cerr << "[parallels-exec] " << error.what() << "\n";
  }
  std::cerr << "[parallels-exec] FAILED (exit " << code << ")\n";
  return code;
}
}

int main(int argc, char** argv) {
  return parallels::report([&] {
    if (argc == 2 && std::string(argv[1]) == "--self-check") return 0;
    if (argc < 8) throw std::runtime_error("invalid native client arguments");
    auto number = [](const char* text) {
      std::string value(text);
      if (!std::regex_match(value, std::regex("[0-9]+"))) {
        throw std::runtime_error("invalid native client arguments");
      }
      return std::stoull(value);
    };
    if (std::string(argv[4]) != "windows" && std::string(argv[4]) != "posix") {
      throw std::runtime_error("invalid native client arguments");
    }
    auto parameter = number(argv[2]);
    if (parameter > parallels::MaxTimeout) throw std::runtime_error("invalid native client arguments");
    auto input = parallels::options(number(argv[3]), static_cast<parallels::UInt>(parameter), std::string(argv[4]) == "windows",
                                    std::vector<std::string>(argv + 5, argv + argc));
    std::signal(SIGINT, [](int) { parallels::interrupted = 1; });
    return parallels::execute(argv[1], input);
  });
}

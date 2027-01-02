#define main parallels_native_main
#include "../../scripts/e2e/parallels/parallels-exec.cpp"
#undef main
#include <cassert>
#include <map>
#include <set>
#include <sstream>
#include <unistd.h>

using parallels::Handle;
using parallels::Result;
using parallels::UInt;
using Outcome = std::map<std::string, Result>;

struct Resource {
  std::string kind;
  std::string operation;
  Outcome outcome;
  bool waited = false;
};

struct FakeSdk {
  UInt exitCode = 0;
  UInt parameter = 0x13e;
  std::string failure;
  bool stream = false;
  bool initialized = false;
  bool interrupt = false;
  bool waitForInterrupt = false;
  std::string interruptAt;
  bool disconnectFailure = false;
  uint64_t now = 100000 * parallels::Millisecond;
  std::map<Handle, Resource> handles;
  std::set<Handle> freed;
  std::vector<std::string> events;
  std::vector<Outcome> outcomes;
  std::vector<std::pair<std::string, UInt>> lookups;
  std::vector<std::pair<std::string, UInt>> waits;
  std::vector<std::string> arguments;
  std::string program;
  std::string selector;
  UInt flags = 0;

  void call(const std::string& name) {
    assert(initialized);
    events.push_back(name);
  }
  Resource& live(Handle handle, const std::string& kind = "") {
    assert(handles.count(handle) && !freed.count(handle));
    auto& value = handles.at(handle);
    assert(kind.empty() || value.kind == kind);
    return value;
  }
  Handle create(const std::string& kind, const std::string& operation = "", Outcome outcome = {}) {
    auto handle = reinterpret_cast<Handle>(handles.size() + 1);
    handles.emplace(handle, Resource{kind, operation, std::move(outcome)});
    return handle;
  }
  Result output(Handle* out, const std::string& kind, const std::string& operation = "", Outcome outcome = {}) {
    *out = create(kind, operation, std::move(outcome));
    return 0;
  }
  Resource& completed(Handle handle) {
    auto& value = live(handle, "job");
    assert(value.waited);
    return value;
  }
  size_t count(const std::string& name) const {
    return std::count(events.begin(), events.end(), name);
  }
  void released() const {
    assert(!initialized && handles.size() == freed.size());
  }
} fake;

extern "C" {
Result PrlApi_InitEx(UInt version, int mode, UInt flags, UInt reserved) {
  assert(version == 0xb0000 && mode == 0 && flags == 0 && reserved == 0);
  fake.events.push_back("init");
  if (fake.failure == "init") return 1;
  fake.initialized = true;
  return 0;
}
Result PrlApi_Deinit() {
  fake.call("deinit");
  assert(fake.handles.size() == fake.freed.size());
  fake.initialized = false;
  if (fake.interruptAt == "deinit") parallels::interrupted = 1;
  return 0;
}
Result PrlHandle_Free(Handle handle) {
  fake.call("free");
  fake.live(handle);
  fake.freed.insert(handle);
  return 0;
}
Result PrlSrv_Create(Handle* out) {
  fake.call("server");
  return fake.output(out, "server");
}
Result PrlLoginParams_Create(Handle* out) {
  fake.call("login-params");
  return fake.output(out, "login");
}
Result PrlLoginParams_SetFlags(Handle handle, UInt flags) {
  fake.call("login-flags");
  fake.live(handle, "login");
  assert(flags == 4);
  return 0;
}
Handle PrlSrv_LoginLocalWithParams(Handle server, Handle login) {
  fake.call("host-login");
  fake.live(server, "server");
  fake.live(login, "login");
  return fake.create("job", "host-login");
}
Handle PrlSrv_GetVmConfig(Handle server, const char* name, UInt flags) {
  fake.call("lookup");
  fake.live(server, "server");
  assert(flags == 0x1800 || flags == 0x1000);
  auto index = fake.lookups.size();
  fake.lookups.emplace_back(name, flags);
  return fake.create("job", "vm", index < fake.outcomes.size() ? fake.outcomes[index] : Outcome{});
}
Handle PrlVm_TerminalConnect(Handle vm, UInt flags) {
  fake.call("terminal");
  fake.live(vm, "vm");
  assert(flags == 0);
  return fake.create("job", "terminal");
}
Handle PrlVm_LoginInGuest(Handle vm, const char* selector, const char* password, UInt flags) {
  fake.call("guest-login");
  fake.live(vm, "vm");
  fake.selector = selector;
  assert(!password && flags == 0);
  assert(fake.selector == "531582ac-3dce-446f-8c26-dd7e3384dcf4" ||
         fake.selector == "4a5533a7-31c6-4d7a-a400-1f330dc57a9d");
  return fake.create("job", "guest");
}
Result PrlApi_CreateStringsList(Handle* out) {
  fake.call("strings");
  return fake.output(out, "strings");
}
Result PrlStrList_AddItem(Handle list, const char* value) {
  fake.call("argument");
  fake.live(list, "strings");
  fake.arguments.emplace_back(value);
  return 0;
}
Handle PrlVmGuest_RunProgram(Handle guest, const char* command, Handle args, Handle env,
                           UInt flags, int in, int out, int err) {
  fake.call("run");
  fake.live(guest, "guest");
  fake.live(args, "strings");
  fake.live(env, "strings");
  assert((flags == 0xb808 || flags == 0x2b808) && in == 0 && out == 1 && err == 2);
  fake.program = command;
  fake.flags = flags;
  if (fake.stream) {
    char buffer[4096];
    ssize_t size;
    while ((size = read(in, buffer, sizeof(buffer))) > 0) {
      ssize_t offset = 0;
      while (offset < size) {
        auto written = write(out, buffer + offset, size - offset);
        assert(written > 0);
        offset += written;
      }
    }
    assert(size == 0);
    assert(write(err, "guest-stderr\n", 13) == 13);
  }
  return fake.create("job", "run");
}
Result PrlJob_Wait(Handle handle, UInt timeout) {
  fake.call("wait");
  auto& value = fake.live(handle, "job");
  assert(timeout >= 1 && timeout <= parallels::MaxTimeout);
  fake.waits.emplace_back(value.operation, timeout);
  if (fake.waitForInterrupt && value.operation == "run") {
    std::cout << getpid() << "\n" << std::flush;
    while (!parallels::interrupted) pause();
  }
  fake.now += 250 * parallels::Millisecond;
  if (fake.interrupt && value.operation == "run") {
    parallels::interrupted = 1;
    return 1;
  }
  if (fake.failure == "wait-" + value.operation) return 1;
  if (value.outcome["wait"]) return value.outcome["wait"];
  value.waited = true;
  return 0;
}
Result PrlJob_GetRetCode(Handle handle, Result* out) {
  fake.call("retcode");
  auto& value = fake.completed(handle);
  *out = value.outcome["job"] ? value.outcome["job"] : fake.failure == value.operation;
  return value.outcome["retcode"];
}
Result PrlJob_GetResult(Handle handle, Handle* out) {
  fake.call("result");
  auto& value = fake.completed(handle);
  if (fake.failure == "result-" + value.operation) return 1;
  if (value.outcome["result"]) return value.outcome["result"];
  return fake.output(out, "result", value.operation, value.outcome);
}
Result PrlResult_GetParam(Handle handle, Handle* out) {
  fake.call("param");
  auto& value = fake.live(handle, "result");
  if (fake.failure == "param-" + value.operation) return 1;
  if (value.outcome["param"]) return value.outcome["param"];
  return fake.output(out, value.operation);
}
Result PrlJob_GetEvent(Handle handle, Handle* out) {
  fake.call("event");
  assert(fake.completed(handle).operation == "run");
  return fake.output(out, "event");
}
Result PrlEvent_GetParamByName(Handle handle, UInt parameter, Handle* out) {
  fake.call("exit-param");
  fake.live(handle, "event");
  assert(parameter == fake.parameter);
  return fake.output(out, "exit");
}
Result PrlEvtPrm_ToUint32(Handle handle, UInt* out) {
  fake.call("exit-code");
  fake.live(handle, "exit");
  *out = fake.exitCode;
  if (fake.interruptAt == "exit") parallels::interrupted = 1;
  return 0;
}
Handle PrlVmGuest_Logout(Handle guest, UInt flags) {
  fake.call("logout");
  fake.live(guest, "guest");
  assert(flags == 0);
  if (fake.interruptAt == "logout") parallels::interrupted = 1;
  return fake.create("job", "logout");
}
Result PrlVm_TerminalDisconnect(Handle vm) {
  fake.call("disconnect");
  fake.live(vm, "vm");
  return fake.disconnectFailure ? 2 : fake.failure == "disconnect";
}
Handle PrlSrv_Logoff(Handle server) {
  fake.call("logoff");
  fake.live(server, "server");
  return fake.create("job", "logoff");
}
}

std::pair<int, std::string> invoke(std::vector<std::string> args = {"exec", "Synthetic VM", "/bin/true"},
                                 bool windows = false, UInt timeout = 1800000) {
  parallels::interrupted = 0;
  std::ostringstream error;
  auto previous = std::cerr.rdbuf(error.rdbuf());
  auto code = parallels::report([&] {
    return parallels::execute(nullptr, parallels::options(fake.now + timeout * parallels::Millisecond, fake.parameter, windows, args),
                              [] { return fake.now; });
  });
  std::cerr.rdbuf(previous);
  fake.released();
  return {code, error.str()};
}

int main(int argc, char** argv) {
  if (argc > 2 && std::string(argv[1]) == "--native") return parallels_native_main(argc - 1, argv + 1);
  if (argc == 2 && std::string(argv[1]) == "clock") {
    std::cout << parallels::monotonicNanoseconds() << "\n";
    return 0;
  }
  if (argc == 2 && std::string(argv[1]) == "signal") {
    fake.waitForInterrupt = true;
    auto deadline = std::to_string(parallels::monotonicNanoseconds() + 10000 * parallels::Millisecond);
    std::vector<std::string> arguments{"318", deadline, "posix", "exec", "VM", "true"};
    std::vector<char*> native{argv[0], nullptr};
    for (auto& argument : arguments) native.push_back(argument.data());
    auto code = parallels_native_main(static_cast<int>(native.size()), native.data());
    fake.released();
    std::cout << "cleanup complete\n";
    return code;
  }
  if (argc == 2) {
    bool windows = std::string(argv[1]) == "windows";
    fake.parameter = windows ? 0x13d : 0x13e;
    fake.exitCode = windows ? 256 : 7;
    fake.stream = true;
    return parallels::report([&] {
      auto code = parallels::execute(nullptr, parallels::options(fake.now + 10000 * parallels::Millisecond, fake.parameter, windows,
          {"exec", "Synthetic VM", "synthetic-cat"}), [] { return fake.now; });
      fake.released();
      return code;
    });
  }
  assert(invoke() == std::make_pair(0, std::string{}));
  auto event = [](const std::string& name) {
    return std::find(fake.events.begin(), fake.events.end(), name) - fake.events.begin();
  };
  assert(event("logout") < event("disconnect") && event("disconnect") < event("logoff"));
  assert(fake.events.back() == "deinit");
  assert((fake.waits == std::vector<std::pair<std::string, UInt>>{
    {"host-login", 1800000}, {"vm", 1799750}, {"terminal", 1799500}, {"guest", 1799250},
    {"run", 1799000}, {"logout", 5000}, {"logoff", 4750}}));

  const std::string uuid = "12345678-aBcD-1234-AbCd-123456789aBc";
  for (const auto& name : {std::string("Synthetic VM"), uuid, "{" + uuid + "}"}) {
    for (bool current : {false, true}) {
      fake = {};
      std::vector<std::string> args{"exec", name};
      if (current) args.push_back("--current-user");
      args.push_back("whoami");
      assert(invoke(args).first == 0);
      assert((fake.lookups == std::vector<std::pair<std::string, UInt>>{
        {name == uuid ? "{" + name + "}" : name, 0x1800}}));
      assert(fake.selector == (current ? "4a5533a7-31c6-4d7a-a400-1f330dc57a9d" : "531582ac-3dce-446f-8c26-dd7e3384dcf4"));
      assert(fake.flags == (current ? 0x2b808 : 0xb808));
    }
  }
  for (Result second : {0, -105}) {
    fake = {};
    fake.outcomes = {{{"job", -105}}, {{"job", second}}};
    assert(invoke({"exec", uuid, "true"}).first == (second ? 125 : 0));
    assert((fake.lookups == std::vector<std::pair<std::string, UInt>>{{"{" + uuid + "}", 0x1800}, {uuid, 0x1000}}));
    assert(fake.count("run") == (second ? 0 : 1));
    auto first = std::find(fake.events.begin(), fake.events.end(), "lookup");
    auto confirmed = std::find(first + 1, fake.events.end(), "retcode");
    auto retried = std::find(first + 1, fake.events.end(), "lookup");
    assert(confirmed < retried);
  }
  for (const Outcome& outcome : std::vector<Outcome>{
      {{"wait", -105}}, {{"retcode", -105}, {"job", -105}}, {{"result", -105}},
      {{"param", -105}}, {{"job", 1}}}) {
    fake = {};
    fake.outcomes = {outcome};
    assert(invoke({"exec", uuid, "true"}).first == 125);
    assert(fake.lookups.size() == 1 && fake.count("terminal") == 0 && fake.count("run") == 0);
  }
  for (const auto& name : {std::string("Synthetic VM"), "{" + uuid + "}", uuid + "\n",
                          std::string("g2345678-abcd-1234-abcd-123456789abc"),
                          std::string("12345678abcd1234abcd123456789abc")}) {
    fake = {};
    fake.outcomes = {{{"job", -105}}};
    assert(invoke({"exec", name, "true"}).first == 125);
    assert((fake.lookups == std::vector<std::pair<std::string, UInt>>{{name, 0x1800}}));
    assert(fake.count("run") == 0);
  }
  for (const auto& [command, expected] : std::vector<std::pair<std::vector<std::string>, std::string>>{
      {{"/bin/sh -c 'printf \"quoted value\"; exit 7'"}, "/bin/sh -c 'printf \"quoted value\"; exit 7'"},
      {{"/bin/printf", "'%s\\n'", "'two words'", "''", "'$HOME;literal'", "'café'"},
       "/bin/printf '%s\\n' 'two words' '' '$HOME;literal' 'café'"},
      {{"/bin/echo", "", "already\\ escaped"}, "/bin/echo  already\\ escaped"}, {{""}, ""}}) {
    fake = {};
    std::vector<std::string> args{"exec", "VM"};
    args.insert(args.end(), command.begin(), command.end());
    assert(invoke(args).first == 0);
    assert(fake.program == expected && fake.arguments.empty());
  }
  fake = {};
  fake.parameter = 0x13d;
  fake.exitCode = 23;
  std::vector<std::string> arguments{"/d", "/s", "/c", "\"C:\\Program Files\\Synthetic\\tool.cmd\" \"two words\""};
  std::vector<std::string> args{"exec", "VM", "--current-user", "cmd.exe"};
  args.insert(args.end(), arguments.begin(), arguments.end());
  assert(invoke(args, true) == std::make_pair(23, std::string{}));
  assert(fake.program == "cmd.exe" && fake.arguments == arguments);
  for (const auto& [status, hexadecimal] : std::vector<std::pair<UInt, std::string>>{
      {256, "0x00000100"}, {0xc0000142, "0xc0000142"}, {0xffffffff, "0xffffffff"}}) {
    fake = {};
    fake.parameter = 0x13d;
    fake.exitCode = status;
    auto result = invoke({"exec", "VM", "powershell.exe", "-EncodedCommand", "fixture"}, true);
    assert(result.first == 255 && result.second == "[parallels-exec] Windows guest exit code " + hexadecimal + "\n");
    assert(fake.count("run") == 1);
  }
  for (const auto& bad : std::vector<std::vector<std::string>>{
      {"exec", "VM", "--user", "synthetic-secret"}, {"exec", "--user", "synthetic-secret", "true"},
      {"exec", "VM", "--current-user", "--password", "synthetic-secret"},
      {"exec", "VM", "--current-user"}, {"start", "VM"}}) {
    fake = {};
    auto result = invoke(bad);
    assert(result.first == 125 && result.second.find("synthetic-secret") == std::string::npos);
    assert(fake.events.empty());
  }
  for (const auto& failure : {"init", "host-login", "vm", "result-vm", "param-vm", "terminal", "guest", "result-guest", "param-guest"}) {
    fake = {};
    fake.failure = failure;
    assert(invoke().first == 125);
    assert(fake.count("run") == 0 && fake.count("logout") == 0);
  }
  for (const auto& failure : {"run", "wait-run"}) {
    fake = {};
    fake.failure = failure;
    assert(invoke().first == 125);
    assert(fake.count("run") == 1 && fake.count("event") == 0);
  }
  for (UInt code : {0, 7}) {
    for (const auto& failure : {"", "logout", "disconnect", "logoff", "wait-logout"}) {
      fake = {};
      fake.exitCode = code;
      fake.failure = failure;
      auto result = invoke();
      assert(result.first == (code || fake.failure.empty() ? int(code) : 125));
      if (code && !fake.failure.empty()) {
        assert(result.second.find("cleanup failed") != std::string::npos);
        assert(result.second.find("FAILED") == std::string::npos);
      }
    }
  }
  fake = {};
  fake.failure = "run";
  fake.disconnectFailure = true;
  auto failed = invoke();
  assert(failed.first == 125);
  assert(failed.second.find("cleanup failed: PrlVm_TerminalDisconnect: SDK error 0x00000002") != std::string::npos);
  assert(failed.second.find("job operation: SDK error 0x00000001") != std::string::npos);
  fake = {};
  assert(invoke({"exec", "VM", "true"}, false, 0).first == 125);
  assert(fake.events.empty());
  fake = {};
  assert(invoke({"exec", "VM", "true"}, false, 1000).first == 125);
  assert(fake.count("run") == 0 && fake.count("logout") == 1);
  fake = {};
  assert(invoke({"exec", "VM", "true"}, false, parallels::MaxTimeout).first == 0);
  assert(fake.waits.front().second == parallels::MaxTimeout);
  fake = {};
  fake.interrupt = true;
  auto interrupted = invoke();
  assert(interrupted.first == 130 && interrupted.second == "[parallels-exec] interrupted\n[parallels-exec] FAILED (exit 130)\n");
  assert(fake.count("run") == 1 && fake.count("logout") == 1);
  for (UInt code : {0, 7}) {
    for (const auto& stage : {"exit", "logout", "deinit"}) {
      fake = {};
      fake.exitCode = code;
      fake.interruptAt = stage;
      auto late = invoke();
      assert(late.first == 130 && late.second == "[parallels-exec] interrupted\n[parallels-exec] FAILED (exit 130)\n");
      assert(fake.count("run") == 1 && fake.count("logout") == 1 && fake.count("deinit") == 1);
      assert(fake.waits[fake.waits.size() - 2].first == "logout" && fake.waits.back().first == "logoff");
    }
  }
  std::cout << "native SDK contracts passed\n";
}

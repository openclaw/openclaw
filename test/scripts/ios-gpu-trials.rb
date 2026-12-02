# Run with ruby test/scripts/ios-gpu-trials.rb. Exercise one Fastlane trial with
# synthetic XCTest and probe results. All output stays in the temporary directory.
require "minitest/autorun"

module UI
  def self.message(message); end
  def self.important(message); ($messages ||= []) << message; end
  def self.user_error!(message); raise message; end
end
def default_platform(*); end
def desc(*); end
def private_lane(*); end
def platform(*); yield; end
def lane(name, &block); $screenshots = block if name == :screenshots; end
load File.expand_path("../../apps/ios/fastlane/Fastfile", __dir__)

def repo_root; $scratch; end
def ios_root; File.join($scratch, "ios"); end
def prepare_screenshot_project(*); end
def require_idle_screenshot_simulators!; end
def sh(*); end
def run_screenshot_xcodebuild!(*)
  products = File.join(ios_root, "build/SnapshotDerivedData/Build/Products")
  FileUtils.mkdir_p(products)
  FileUtils.touch(File.join(products, "fixture.xctestrun"))
end
def with_screenshot_simulator(*)
  $trial += 1
  yield("fixture-#{$trial}")
ensure
  $cleanups << $trial
end

def capture_release_ios_screenshots!(**)
  raise "XCTest teardown failed" unless $result == :complete
end

# Supply profiler output at the same file boundary as the worker processes.
def fixture_observer(_python, _script, _command, _udid, scratch, sampled, _live, **)
  FileUtils.mkdir_p(File.join(scratch, "scheduler-private/host.trace"))
  ready = {event: "ready"}.to_json + "\n"
  File.write(File.join(scratch, "scheduler-status.jsonl"), ready)
  File.write(sampled, ready)
  fork { exit! 0 }
end

def system(_python, _script, command, *arguments)
  if command == "export"
    selected = JSON.parse(File.read(arguments.last))["matched"].last if $result == :matched
    File.write(arguments[-2], {event: "summary", hasStacks: $result != :incomplete, coveredMatch: selected}.to_json)
    return $result != :incomplete
  end
  raise "unexpected command #{command}" unless command == "match"
  matched = $result == :matched ? [{pid: 43, js: 1, kill: 4}] : []
  chat = $result != :complete ? "failed" : "passed"
  File.write(arguments.last, {chat: chat, chatPids: [42], consoleSources: ["chat-xcresult"], matched: matched}.to_json)
  !matched.empty?
end

class GPUTraceTrialsTest < Minitest::Test
  def test_one_simulator_and_no_retained_raw_trace_for_every_verdict
    [:incomplete, :matched, :complete].each do |result|
      Dir.mktmpdir do |dir|
        $scratch, $trial, $result, $messages, $cleanups = dir, 0, result, [], []
        ENV["OPENCLAW_GPU_TRACE_DIR"] = dir
        Process.stub(:spawn, method(:fixture_observer)) do
          if result == :incomplete
            assert_match(/PROBE_INCOMPLETE/, assert_raises(RuntimeError) { $screenshots.call({}) }.message)
          else
            $screenshots.call({})
            assert_includes $messages, (result == :matched ? "GPU_KILL_MATCHED" : "NO_MATCH_IN_1")
          end
        end
        assert_equal [1], $cleanups
        assert_empty Dir.glob(File.join(dir, "**", "*.trace"))
      end
    end
  ensure
    ENV.delete("OPENCLAW_GPU_TRACE_DIR")
  end
end

# Run with ruby test/scripts/ios-gpu-trials.rb. Exercise the Fastlane batch with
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
  raise "XCTest teardown failed" if $trial == 1 || $trial == $hit_trial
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
    selected = JSON.parse(File.read(arguments.last))["matched"].last if $trial == $hit_trial
    File.write(arguments[-2], {event: "summary", hasStacks: $trial != 1, coveredMatch: selected}.to_json)
    return $trial != 1
  end
  raise "unexpected command #{command}" unless command == "match"
  matched = $hit_trial && $trial >= 2 ? [{pid: 43, js: 1, kill: 4}] : []
  chat = $trial == 1 || $trial == $hit_trial ? "failed" : "passed"
  File.write(arguments.last, {chat: chat, chatPids: [42], consoleSources: ["chat-xcresult"], matched: matched}.to_json)
  !matched.empty?
end

class GPUTraceTrialsTest < Minitest::Test
  def exercise_batch(hit_trial)
    Dir.mktmpdir do |dir|
      $scratch, $trial, $hit_trial, $messages, $cleanups = dir, 0, hit_trial, [], []
      ENV["OPENCLAW_GPU_TRACE_DIR"] = dir
      Process.stub(:spawn, method(:fixture_observer)) { yield }
      assert_equal((1..$trial).to_a, $cleanups)
      assert File.directory?(File.join(dir, "gpu-01-PRIVATE.trace"))
    end
  ensure
    ENV.delete("OPENCLAW_GPU_TRACE_DIR")
  end

  def test_incomplete_trials_continue_until_a_covered_match
    exercise_batch(3) do
      $screenshots.call({})
      assert_equal 3, $trial
      assert_includes $messages, "GPU_KILL_MATCHED"
    end
  end

  def test_later_clean_trials_do_not_erase_incomplete_coverage
    exercise_batch(nil) do
      error = assert_raises(RuntimeError) { $screenshots.call({}) }
      assert_match(/PROBE_INCOMPLETE/, error.message)
      assert_equal 8, $trial
    end
  end
end

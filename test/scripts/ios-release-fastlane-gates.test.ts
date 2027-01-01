import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const fastfilePath = path.join(process.cwd(), "apps", "ios", "fastlane", "Fastfile");
const snapshotUITestPath = path.join(
  process.cwd(),
  "apps",
  "ios",
  "UITests",
  "OpenClawSnapshotUITests.swift",
);
const rootTabsPath = path.join(process.cwd(), "apps", "ios", "Sources", "RootTabs.swift");
const ciWorkflowPath = path.join(process.cwd(), ".github", "workflows", "ci.yml");
const gemfilePath = path.join(process.cwd(), "apps", "ios", "Gemfile");

function readFastfile(): string {
  return readFileSync(fastfilePath, "utf8");
}

function laneBody(source: string, name: string): string {
  const startMarker = `lane :${name} do`;
  const start = source.indexOf(startMarker);
  if (start < 0) {
    throw new Error(`missing Fastlane lane ${name}`);
  }

  const rest = source.slice(start + startMarker.length);
  const nextLane = rest.search(/\n\s+(?:desc|lane|private_lane) /);
  return nextLane < 0 ? rest : rest.slice(0, nextLane);
}

function functionBody(source: string, name: string): string {
  const startMarker = `def ${name}`;
  const start = source.indexOf(startMarker);
  if (start < 0) {
    throw new Error(`missing Fastfile function ${name}`);
  }

  const rest = source.slice(start + startMarker.length);
  const nextFunction = rest.search(/\ndef /);
  return nextFunction < 0 ? rest : rest.slice(0, nextFunction);
}

function functionDefinition(source: string, name: string): string {
  const start = source.indexOf(`def ${name}`);
  if (start < 0) {
    throw new Error(`missing Fastfile function ${name}`);
  }
  const rest = source.slice(start);
  const nextFunction = rest.slice(1).search(/\ndef /);
  return nextFunction < 0 ? rest : rest.slice(0, nextFunction + 1);
}

function swiftFunctionBody(source: string, name: string): string {
  const startMarker = `func ${name}(`;
  const start = source.indexOf(startMarker);
  if (start < 0) {
    throw new Error(`missing Swift function ${name}`);
  }

  const rest = source.slice(start + startMarker.length);
  const nextFunction = rest.search(/\n {4}(?:private )?func /);
  return nextFunction < 0 ? rest : rest.slice(0, nextFunction);
}

describe("iOS Fastlane release upload gates", () => {
  it.each([
    {
      states: { "2026.7.31": "IN_BETA_TESTING", "2026.7.50": "WAITING_FOR_BETA_REVIEW" },
      plan: { appStoreVersion: "2026.7.31", buildNumber: 2, decision: "resume-testflight" },
      log: "Open TestFlight versions: 2026.7.50 WAITING_FOR_BETA_REVIEW, 2026.7.31 IN_BETA_TESTING",
    },
    {
      states: {},
      plan: { appStoreVersion: "2026.7.50", buildNumber: 2, decision: "retry-upload" },
      log: "\n::warning::App Store Connect returned no TestFlight review states for 2026.7.50, 2026.7.31.",
    },
  ])("plans TestFlight from the review states $states", ({ states, plan, log }) => {
    const source = String.raw`
require "json"
require "open3"
require "tempfile"
$LOADED_FEATURES << "fastlane_core/build_watcher.rb"
module FastlaneCore
  module UI
    def self.message(text); warn text; end
  end
end
module UI
  def self.user_error!(message); raise message; end
end
def default_platform(*); end
def desc(*); end
def platform(*); yield; end
def lane(*); end
alias private_lane lane
load ARGV.fetch(0)
Detail = Struct.new(:external_build_state)
Build = Struct.new(:app_version, :processing_state, :expired, :build_beta_detail)
Upload = Struct.new(:cf_build_short_version_string, :cf_build_version, :state)
Version = Struct.new(:id, :version_string)
module Spaceship
  module ConnectAPI
    module Platform
      IOS = "IOS"
    end
    class Build
      def self.all(version:, **)
        state = JSON.parse(ENV.fetch("BETA_STATES"))[version]
        state ? [::Build.new(version, "VALID", false, Detail.new(state))] : []
      end
    end
  end
end
App = Struct.new(:id) do
  def get_app_store_versions(**); [Version.new("public", "2026.7.20")]; end
end
def app_store_connect_target_app; App.new("app"); end
def app_store_version_state(_version); "READY_FOR_DISTRIBUTION"; end
def selected_app_store_build(_version); Struct.new(:id, :version).new("public-build", "1"); end
def app_store_build_uploads(**)
  %w[2026.7.50 2026.7.31 2026.7.20].map { |version| Upload.new(version, "1", { "state" => "COMPLETE" }) }
end
def preflight_testflight!(**); :group; end
def testflight_plan_facts(**); {}; end
def read_ios_version_metadata(**); { version: "2026.7.5" }; end
def release_source_clean?; true; end
def release_git_sha; "source"; end
puts JSON.generate(resolve_ios_release_plan!(destination: "testflight"))
`;
    const result = spawnSync("ruby", ["-e", source, fastfilePath], {
      encoding: "utf8",
      env: { ...process.env, BETA_STATES: JSON.stringify(states), GITHUB_ACTIONS: "true" },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject(plan);
    expect(result.stderr).toContain(log);
  });

  it("recovers notes and build selection on the registered stage lane without uploading again", () => {
    const source = String.raw`
require "json"
require "spaceship" if ENV["OPENCLAW_TEST_FASTLANE_BUNDLE"] == "1"
$LOADED_FEATURES << "fastlane_core/build_watcher.rb"
module FastlaneCore
  class BuildWatcher
    def self.wait_for_build_processing_to_be_complete(**options)
      raise "wrong processing identity" unless options == {
        app_id: "app", platform: "ios", app_version: "2026.7.21", build_version: "3",
        poll_interval: 30, timeout_duration: 3600, return_spaceship_testflight_build: false,
        wait_for_build_beta_detail_processing: true
      }
      $events << "processing"
      raise "processing timed out" if $scenario == "processing-timeout"
      $builds.first.processing_state = "VALID" if $scenario == "processing-then-ready"
    end
  end
end
module UI
  def self.user_error!(message); raise message; end
  def self.success(*); end
  def self.important(*); end
  def self.message(*); end
end
def default_platform(*); end
def desc(*); end
def platform(*); yield; end
def lane(name, &body); define_singleton_method(name, &body); end
alias private_lane lane
load ARGV.fetch(0)
module Spaceship
  class ConnectAPI
    module Platform
      IOS = "IOS" unless const_defined?(:IOS)
    end
    class Build
      def self.all(**options)
        raise "wrong build lookup" unless options == {
          app_id: "app", version: "2026.7.21", build_number: "3", platform: "IOS", includes: "preReleaseVersion"
        }
        $builds
      end
    end
    unless const_defined?(:Response)
      class Response
        attr_reader :body
        def initialize(body:); @body = body; end
        def to_models
          data = body["data"]
          raise "No data" unless data
          [Struct.new(:id, :version).new(data.fetch("id"), data.fetch("attributes").fetch("version"))]
        end
      end
    end
    def self.get_build(app_store_version_id:)
      raise "build lookup unavailable" if $scenario == "build-lookup-failure"
      version = $app.versions.find { |candidate| candidate.id == app_store_version_id }
      build = version.selected
      body = { "data" => build && { "type" => "builds", "id" => build.id, "attributes" => { "version" => build.version } } }
      body = {} if $scenario == "missing-build-data"
      Response.new(body: body)
    end
  end
end
Build = Struct.new(:id, :version, :app_version, :processing_state, :expired)
Localization = Struct.new(:locale, :whats_new) do
  def update(attributes:)
    $events << "notes"
    raise "notes rejected" if $scenario == "notes-failure"
    self.whats_new = attributes.fetch(:whats_new)
  end
end
Version = Struct.new(:version_string, :app_version_state, :selected, :localization) do
  def id; version_string; end
  def get_build; Spaceship::ConnectAPI.get_build(app_store_version_id: id).to_models.first; end
  def get_app_store_version_localizations; [localization]; end
  def select_build(build_id:)
    $events << "select"
    raise "selection rejected" if $scenario == "selection-failure"
    self.selected = $builds.find { |build| build.id == build_id }
    self.selected = nil if $scenario == "missing-selection-readback"
    localization.whats_new = "stale" if $scenario == "readback-failure"
  end
end
App = Struct.new(:id, :versions) do
  def get_app_store_versions(**); versions; end
end
def read_ios_version_metadata(**)
  { version: "2026.7.2", short_version: "2026.7.21", app_store_revision: "1" }
end
def render_ios_release_notes(short_version:, build_number:, **)
  raise "wrong notes identity" unless [short_version, build_number] == ["2026.7.21", "3"]
  "Saved public release notes.\n"
end
def assert_ios_uploaded_release_source!(**)
  raise "source mismatch" if $scenario == "source-mismatch"
end
def app_store_connect_api_key_config; end
def app_store_connect_target_app; $app; end
def resolve_app_store_connect_app(**); $app; end
def upload_to_testflight(**); raise "reupload attempted"; end
def resolve_ios_release_plan!(**); raise "replanning attempted"; end
ENV["OPENCLAW_IOS_RELEASE_WRAPPER"] = "1"
rows = %w[success first source-mismatch processing processing-then-ready processing-timeout expired missing ambiguous locked newer build-lookup-failure missing-build-data notes-failure selection-failure readback-failure missing-selection-readback retry].map do |scenario|
  $scenario, $events = scenario, []
  build = Build.new("uploaded", "3", "2026.7.21", scenario.start_with?("processing") ? "PROCESSING" : "VALID", scenario == "expired")
  $builds = scenario == "missing" ? [] : [build]
  $builds << build.dup if scenario == "ambiguous"
  version = Version.new("2026.7.21", scenario == "locked" ? "IN_REVIEW" : "PREPARE_FOR_SUBMISSION", nil, Localization.new("en-US", "Previous notes"))
  version.selected = Build.new("newer", "4") if scenario == "newer"
  if scenario == "retry"
    version.selected = build
    version.localization.whats_new = "Saved public release notes.\n"
  end
  versions = [version]
  versions << Version.new("2026.7.2", "READY_FOR_DISTRIBUTION") unless scenario == "first"
  $app = App.new("app", versions)
  error = nil
  begin
    release_stage(release_version: "2026.7.2", app_store_revision: "1", build_number: "3")
  rescue => failure
    error = failure.message
  end
  { scenario: scenario, events: $events, error: error, selected: version.selected&.id, notes: version.localization.whats_new }
end
puts JSON.generate(rows)
`;
    const useBundle = process.env.OPENCLAW_TEST_FASTLANE_BUNDLE === "1";
    const rubyArgs = ["-e", source, fastfilePath];
    const result = spawnSync(
      useBundle ? "bundle" : "ruby",
      useBundle ? ["_4.0.23_", "exec", "ruby", ...rubyArgs] : rubyArgs,
      { encoding: "utf8", env: { ...process.env, BUNDLE_GEMFILE: gemfilePath } },
    );
    expect(result.status, result.stderr).toBe(0);
    const rows = JSON.parse(result.stdout) as {
      scenario: string;
      events: string[];
      error: string | null;
      selected: string | null;
      notes: string;
    }[];
    for (const row of rows) {
      if (["success", "retry", "processing-then-ready"].includes(row.scenario)) {
        expect(row.error).toBeNull();
        expect(row.selected).toBe("uploaded");
        expect(row.notes).toBe("Saved public release notes.\n");
        expect(row.events).toEqual(["processing", "notes", "select"]);
      } else if (row.scenario === "first") {
        expect(row.error).toBeNull();
        expect(row.selected).toBe("uploaded");
        expect(row.notes).toBe("Previous notes");
        expect(row.events).toEqual(["processing", "select"]);
      } else {
        const expectedErrors: Record<string, string> = {
          "source-mismatch": "source mismatch",
          processing: "not a valid, unexpired processed build",
          "processing-timeout": "processing timed out",
          expired: "not a valid, unexpired processed build",
          missing: "found 0",
          ambiguous: "found 2",
          locked: "locked in state IN_REVIEW",
          newer: "already selects newer build 4",
          "build-lookup-failure": "build lookup unavailable",
          "missing-build-data": 'key not found: "data"',
          "notes-failure": "notes rejected",
          "selection-failure": "selection rejected",
          "readback-failure": "staging readback did not match",
          "missing-selection-readback": "staging readback did not match",
        };
        expect(row.error).toContain(expectedErrors[row.scenario]);
        const expectedEvents =
          row.scenario === "notes-failure"
            ? ["notes"]
            : ["selection-failure", "readback-failure", "missing-selection-readback"].includes(
                  row.scenario,
                )
              ? ["notes", "select"]
              : [];
        expect(row.events).toEqual([
          ...(row.scenario === "source-mismatch" ? [] : ["processing"]),
          ...expectedEvents,
        ]);
      }
    }
  });

  it("recovers external TestFlight distribution through the stage lane with conditional review and verified metadata", () => {
    const source = String.raw`
require "json"
require "tempfile"
module TestUI
  def self.user_error!(message); raise message; end
  def self.success(*); end
  def self.important(*); end
  def self.message(*); end
  def self.header(*); end
end
# Fastlane evaluates its Fastfile in an instance binding and exposes UI only
# through its namespace, not Object. Neither constant scope leaks into helpers.
if ENV["OPENCLAW_TEST_FASTLANE_BUNDLE"] == "1"
  require "fastlane"
  FastlaneCore::UI.ui_object = TestUI
  Fastlane.load_actions
  fastfile = Fastlane::FastFile.new(ARGV.fetch(0))
  run_stage = ->(options) { fastfile.runner.execute(:release_stage, :ios, options) }
else
  module FastlaneCore
    UI = TestUI
  end
  class FastfileFixture
    UI = FastlaneCore::UI
    def parsing_binding; binding; end
    def default_platform(*); end
    def desc(*); end
    def platform(*); yield; end
    def lane(name, &body); define_singleton_method(name, &body); end
    alias private_lane lane
  end
  fastfile = FastfileFixture.new
  eval(File.read(ARGV.fetch(0)), fastfile.parsing_binding, ARGV.fetch(0))
  run_stage = ->(options) { fastfile.release_stage(options) }
end
$LOADED_FEATURES << "pilot.rb"
module Pilot
  class BuildManager
    def self.sanitize_changelog(notes); notes; end
  end
end
module Spaceship
  class ConnectAPI
    module Platform
      IOS = "IOS" unless const_defined?(:IOS)
    end
    class Build
      def self.all(**); $builds; end
      def self.get(**)
        $readbacks += 1
        build = $builds.first.dup
        if $scenario == "delayed-readback"
          build.build_beta_detail = build.build_beta_detail.dup
          build.build_beta_detail.auto_notify_enabled = false if $readbacks == 2
          build.localizations = [Localization.new("en-US", nil, nil, "stale")] if $readbacks == 3
        end
        build
      end
    end
    def self.get_beta_app_review_detail(**)
      Object.new.tap do |response|
        def response.all_pages; [self]; end
        def response.to_models; [$review]; end
      end
    end
  end
end
Detail = Struct.new(:external_build_state, :auto_notify_enabled)
Build = Struct.new(:id, :version, :app_version, :processing_state, :expired, :build_beta_detail, :localizations) do
  def get_beta_build_localizations; localizations; end
end
Localization = Struct.new(:locale, :description, :feedback_email, :whats_new)
Review = Struct.new(:contact_first_name, :contact_last_name, :contact_email, :contact_phone, :notes, :demo_account_required, :demo_account_name, :demo_account_password)
Group = Struct.new(:id, :name, :is_internal_group, :builds) do
  def fetch_builds
    return [] if $scenario == "delayed-readback" && $options && $readbacks == 1
    builds
  end
end
StoreVersion = Struct.new(:version_string, :selected)
App = Struct.new(:id, :groups, :localizations) do
  def get_beta_groups; groups; end
  def get_beta_app_localizations; localizations; end
end
fastfile.instance_eval do
  def selected_app_store_build(version); version.selected; end
  def read_ios_version_metadata(**)
    { version: "2026.7.2", short_version: "2026.7.21", app_store_revision: "1" }
  end
  def render_ios_release_notes(**); "Saved beta notes."; end
  def assert_ios_uploaded_release_source!(**)
    raise "source mismatch" if $scenario == "source-mismatch"
  end
  def app_store_connect_api_key_config; :fixture_key; end
  def app_store_connect_target_app; $app; end
  def wait_for_ios_release_processing!(**); end
  def stage_ios_app_store_release!(**); raise "App Store staging attempted"; end
  def resolve_ios_release_plan!(**); raise "replanning attempted"; end
  def sleep(seconds); $waits << seconds; end
  def upload_to_testflight(**options)
    raise "reupload attempted" unless options[:distribute_only] == true
    $distribution_calls += 1
    $options = options
    raise "submission failed" if $scenario == "submission-failure"
    build = $builds.first
    build.localizations = [Localization.new("en-US", nil, nil, options.fetch(:localized_build_info).fetch("en-US").fetch(:whats_new))]
    build.localizations.first.whats_new = "stale" if $scenario == "notes-readback"
    build.build_beta_detail.auto_notify_enabled = options[:notify_external_testers] unless $scenario == "notify-readback"
    build.build_beta_detail.external_build_state = "WAITING_FOR_BETA_REVIEW" if options[:submit_beta_review]
    $group.builds = [build] unless $scenario == "group-readback"
  end
end
states = {
  "submit" => "READY_FOR_BETA_SUBMISSION", "pending" => "WAITING_FOR_BETA_REVIEW",
  "reviewing" => "IN_BETA_REVIEW", "approved" => "BETA_APPROVED", "available" => "IN_BETA_TESTING",
  "rejected" => "BETA_REJECTED", "compliance" => "MISSING_EXPORT_COMPLIANCE"
}
scenarios = states.keys + %w[source-mismatch group-change internal-group ambiguous-group missing-description missing-contact missing-demo pending-other uploaded-pending-other processing expired submission-failure delayed-readback notes-readback notify-readback group-readback adopt adopt-retry adopt-wrong-id adopt-changed-notes adopt-other-locale]
rows = Tempfile.create(["openclaw-beta-plan", ".json"]) do |plan|
  Tempfile.create(["openclaw-beta-result", ".json"]) do |result|
    ENV["OPENCLAW_IOS_RELEASE_WRAPPER"] = "1"
    ENV["OPENCLAW_IOS_RELEASE_PLAN"] = plan.path
    ENV["OPENCLAW_TESTFLIGHT_RESULT_FILE"] = result.path
    scenarios.map do |scenario|
      $scenario, $options = scenario, nil
      $readbacks, $distribution_calls, $waits = 0, 0, []
      ENV["OPENCLAW_TESTFLIGHT_GROUP_ID"] = scenario == "group-change" ? "changed" : "external-group"
      beta_plan = { groupId: "external-group" }
      beta_plan[:existingBuildId] = scenario == "adopt-wrong-id" ? "different-build" : "uploaded" if scenario.start_with?("adopt")
      File.write(plan.path, JSON.generate({ destination: "testflight", appStoreVersion: "2026.7.21", buildNumber: 3, testflight: beta_plan }))
      File.write(result.path, "")
      build = Build.new("uploaded", "3", "2026.7.21", scenario == "processing" ? "PROCESSING" : "VALID", scenario == "expired", Detail.new(states.fetch(scenario, "READY_FOR_BETA_SUBMISSION"), false), [])
      case scenario
      when "adopt-retry"
        build.localizations = [Localization.new("en-US", nil, nil, "Saved beta notes.")]
      when "adopt-changed-notes"
        build.localizations = [Localization.new("en-US", nil, nil, "Existing beta attempt notes.")]
      when "adopt-other-locale"
        build.localizations = [Localization.new("sv-SE", nil, nil, "Existing localized beta notes.")]
      end
      $builds = [build]
      $builds << Build.new("other", "2", "2026.7.21", "VALID", false, Detail.new("IN_BETA_REVIEW", true), []) if scenario.end_with?("pending-other")
      $group = Group.new("external-group", "External Testing", scenario == "internal-group", [])
      groups = [$group]
      groups << Group.new("other", "external-group", false, []) if scenario == "ambiguous-group"
      $app = App.new("app", groups, [Localization.new("en-US", scenario == "missing-description" ? "" : "Beta description", "feedback@example.invalid")])
      $review = Review.new("Review", "Contact", scenario == "missing-contact" ? "" : "review@example.invalid", "+15555550123", "Reviewer access instructions", scenario == "missing-demo" ? true : nil)
      facts = fastfile.send(:testflight_plan_facts, app: $app, group: $group, short_version: "2026.7.21", versions: [StoreVersion.new("2026.7.21", scenario.start_with?("adopt") ? build : nil)])
      error = nil
      begin
        run_stage.call(destination: "testflight", release_version: "2026.7.2", app_store_revision: "1", build_number: "3", after_upload: scenario == "uploaded-pending-other")
      rescue => failure
        error = failure.message
      end
      { scenario: scenario, facts: facts.fetch("builds").first, error: error, options: $options, readbacks: $readbacks, distributions: $distribution_calls, waits: $waits, result: File.read(result.path).empty? ? nil : JSON.parse(File.read(result.path)) }
    end
  end
end
puts JSON.generate(rows)
`;
    const useBundle = process.env.OPENCLAW_TEST_FASTLANE_BUNDLE === "1";
    const rubyArgs = ["-e", source, fastfilePath];
    const result = spawnSync(
      useBundle ? "bundle" : "ruby",
      useBundle ? ["_4.0.23_", "exec", "ruby", ...rubyArgs] : rubyArgs,
      { encoding: "utf8", env: { ...process.env, BUNDLE_GEMFILE: gemfilePath } },
    );
    expect(result.status, result.stderr).toBe(0);
    const rows = JSON.parse(result.stdout) as {
      scenario: string;
      error: string | null;
      options: Record<string, unknown> | null;
      result: { buildNumber: string; outcome: string; externalState: string } | null;
      facts: { selectedForAppStore: boolean; hasBetaNotes: boolean } | null;
      readbacks: number;
      distributions: number;
      waits: number[];
    }[];
    const outcomes: Record<string, string> = {
      submit: "awaiting-review",
      pending: "awaiting-review",
      reviewing: "awaiting-review",
      approved: "approved",
      available: "available",
      "delayed-readback": "awaiting-review",
      adopt: "awaiting-review",
      "adopt-retry": "awaiting-review",
    };
    const errors: Record<string, string> = {
      rejected: "cannot be distributed in state BETA_REJECTED",
      compliance: "cannot be distributed in state MISSING_EXPORT_COMPLIANCE",
      "source-mismatch": "source mismatch",
      "group-change": "group changed after planning",
      "internal-group": "must belong to this app and be external",
      "ambiguous-group": "also names another group",
      "missing-description": "beta description and feedback email",
      "missing-contact": "review contact and reviewer instructions",
      "missing-demo": "requires a demo account",
      "pending-other": "already awaiting review in this train",
      processing: "found 0",
      expired: "found 0",
      "submission-failure": "submission failed",
      "notes-readback": "readback did not match",
      "notify-readback": "readback did not match",
      "group-readback": "readback did not match",
      "adopt-wrong-id": "does not match the saved existing build",
      "adopt-changed-notes": "already has different TestFlight notes",
      "adopt-other-locale": "already has different TestFlight notes",
    };
    for (const row of rows) {
      if (row.scenario === "uploaded-pending-other") {
        expect(row.error).toBeNull();
        expect(row.distributions).toBe(0);
        expect(row.result).toMatchObject({
          buildNumber: "3",
          externalState: "READY_FOR_BETA_SUBMISSION",
          outcome: "internal-only",
        });
        continue;
      }
      if (row.scenario === "delayed-readback") {
        expect(row.error).toBeNull();
        expect(row.readbacks).toBe(4);
        expect(row.distributions).toBe(1);
      }
      if (["notes-readback", "notify-readback", "group-readback"].includes(row.scenario)) {
        expect(row.readbacks).toBeGreaterThan(1);
        expect(row.readbacks).toBeLessThanOrEqual(12);
        expect(row.waits.reduce((sum, seconds) => sum + seconds, 0)).toBeLessThanOrEqual(110);
        expect(row.distributions).toBe(1);
        expect(row.result).toBeNull();
        const field =
          row.scenario === "notes-readback"
            ? "saved notes"
            : row.scenario === "notify-readback"
              ? "automatic notification"
              : "group membership";
        expect(row.error).toContain(field);
      }
      if (row.scenario.startsWith("adopt") || row.scenario === "submit") {
        expect(row.facts).toMatchObject({
          selectedForAppStore: row.scenario.startsWith("adopt"),
          hasBetaNotes: ["adopt-retry", "adopt-changed-notes", "adopt-other-locale"].includes(
            row.scenario,
          ),
        });
      }
      if (outcomes[row.scenario]) {
        expect(row.error, row.scenario).toBeNull();
        expect(row.result?.outcome).toBe(outcomes[row.scenario]);
        expect(row.options).toMatchObject({
          apple_id: "app",
          app_platform: "ios",
          app_version: "2026.7.21",
          build_number: "3",
          distribute_only: true,
          wait_processing_timeout_duration: 3600,
          distribute_external: true,
          groups: ["external-group"],
          notify_external_testers: true,
          submit_beta_review: ["submit", "delayed-readback", "adopt", "adopt-retry"].includes(
            row.scenario,
          ),
          skip_submission: false,
          reject_build_waiting_for_review: false,
          expire_previous_builds: false,
        });
      } else {
        expect(row.error, row.scenario).toContain(errors[row.scenario]);
        expect(row.result).toBeNull();
        if (
          !["submission-failure", "notes-readback", "notify-readback", "group-readback"].includes(
            row.scenario,
          )
        ) {
          expect(row.options).toBeNull();
        }
      }
    }
  });

  it("joins release notes and archive before store effects and records only accepted uploads", () => {
    const source = String.raw`
require "json"
require "socket"
require "timeout"
module UI
  def self.user_error!(message); raise message; end
  def self.success(*); end
  def self.important(*); end
end
def default_platform(*); end
def desc(*); end
def platform(*); yield; end
def lane(name, &body); define_singleton_method(name, &body); end
alias private_lane lane
load ARGV.fetch(0)
def sh(*); raise "unexpected external preparation"; end
def step(name)
  @events << name
  raise "failed #{name}" if @failure == name
end
def release_signing_check!; step("signing"); end
def app_store_connect_api_key_config; :fixture_key; end
def resolve_ios_release_plan!(**)
  @plans += 1
  step(@plans == 1 ? "plan" : "recheck")
  { "gatewayVersion" => "2026.7.2", "appStoreRevision" => 1,
    "buildNumber" => 3, "appStoreVersion" => "2026.7.21" }
end
def assert_ios_release_notes_baseline!(_plan); step(@plans == 1 ? "baseline" : "baseline-recheck"); end
def assert_testflight_upload_ready!(_plan); step(@plans == 1 ? "beta-preflight" : "beta-recheck"); end
def render_ios_release_notes(**)
  raise "notes were not generated" unless File.read(ENV.fetch("OPENCLAW_MOBILE_RELEASE_NOTES")) == "Saved notes"
  step(@recorded ? "stage-notes" : "notes")
  "Saved notes"
end
def read_ios_version_metadata(**)
  { version: "2026.7.2", short_version: "2026.7.21", app_store_revision: "1" }
end
def pin_release_build_provenance!
  { git_commit: "a" * 40, build_timestamp: "2026-09-25T12:00:00.000Z" }
end
def prepare_app_store_release!(version:, app_store_revision:, build_number:)
  raise "wrong release identity" unless [version, app_store_revision, build_number] == ["2026.7.2", "1", "3"]
  ENV["XCODE_XCCONFIG_FILE"] = "fixture.xcconfig"
end
def preflight_app_store_version!(**); step("store-preflight"); end
def ensure_mobile_release_ref_available!(**); step("ref-preflight"); end
def without_xcode_xcconfig_file; yield; end
def preserve_local_signing; yield; end
def self.screenshots(**); step("screenshots"); end
def verify_apple_release_source!(*); step("source"); end
def build_app_store_release(context)
  connection = @server.accept
  raise "notes did not start" unless connection.gets == "started\n"
  File.open(@trace, "a") { |file| file.puts("archive-started") }
  if @failure == "notes-first"
    connection.puts("finish")
    raise "notes did not finish" unless connection.gets == "settled\n"
  end
  begin
    step("archive")
    File.open(@trace, "a") { |file| file.puts("archive-finished") }
    context.merge(ipa_path: "fixture.ipa")
  ensure
    connection.puts("finish") unless @failure == "notes-first"
    connection.close
  end
end
def self.metadata(**)
  raise "missing release metadata" unless ENV["DELIVER_SCREENSHOTS"] == "1" && ENV["DELIVER_RELEASE_NOTES"] == "0"
  step("metadata")
end
def upload_to_testflight(**options)
  raise "unexpected distribution" unless options[:api_key] == :fixture_key &&
    options[:ipa] == "fixture.ipa" && options[:skip_submission] == true &&
    options[:uses_non_exempt_encryption] == false
  step("upload")
  step("processing") unless options[:skip_waiting_for_build_processing]
end
def record_mobile_release_ref!(**options)
  raise "wrong release ref" unless options == {
    platform: "ios", version: "2026.7.21", build: "3", sha: "a" * 40
  }
  step("record")
  @recorded = true
end
def assert_ios_uploaded_release_source!(**); step("uploaded-source"); end
def wait_for_ios_release_processing!(**); step("processing"); end
def stage_ios_app_store_release!(**); step("stage"); true; end
def stage_ios_testflight_release!(after_upload:, **)
  raise "wrong staging mode" unless after_upload == @events.include?("upload")
  step("stage")
end
root = Dir.mktmpdir("ios-release-notes-")
def repo_root; ENV.fetch("FIXTURE_ROOT"); end
ENV["FIXTURE_ROOT"] = root
FileUtils.mkdir_p(File.join(root, "scripts"))
File.write(File.join(root, "scripts", "tsx.mjs"), "")
File.write(File.join(root, "scripts", "mobile-release-notes.ts"), <<~'NODE')
  import fs from "node:fs";
  import { connect } from "node:net";
  const plan = JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf("--plan") + 1], "utf8"));
  if (plan.sourceSha !== "a".repeat(40)) throw new Error("wrong frozen source");
  const output = process.argv[process.argv.indexOf("--output") + 1];
  const append = (event) => fs.appendFileSync(process.env.FIXTURE_TRACE, event + "\n");
  fs.writeFileSync(process.env.FIXTURE_PID, String(process.pid));
  const socket = connect(Number(process.env.FIXTURE_PORT), "127.0.0.1", () => {
    append("notes-started");
    socket.write("started\n");
  });
  socket.once("data", () => {
    if (process.env.FIXTURE_SCENARIO !== "generation") fs.writeFileSync(output, "Saved notes");
    append("notes-finished");
    socket.end(process.env.FIXTURE_SCENARIO === "notes-first" ? "settled\n" : undefined);
  });
  socket.once("close", () => process.exit(process.env.FIXTURE_SCENARIO === "generation" ? 7 : 0));
  setTimeout(() => process.exit(9), 5000).unref();
NODE
rows = []
scenarios = %w[success notes-first generation notes screenshots archive recheck baseline-recheck metadata upload record processing stage direct]
scenarios.map { |scenario| [scenario, nil] }.concat(
  %w[success notes-first generation beta-preflight archive beta-recheck upload record processing stage].map { |scenario| [scenario, "testflight"] }
).each do |scenario, destination|
  @events, @plans, @failure, @recorded = [], 0, scenario, false
  @trace = File.join(root, "trace")
  pid_file = File.join(root, "pid")
  @server = TCPServer.new("127.0.0.1", 0)
  ENV["OPENCLAW_IOS_RELEASE_WRAPPER"] = scenario == "direct" ? "" : "1"
  ENV["OPENCLAW_IOS_RELEASE_PLAN"] = File.join(root, "plan.json")
  ENV["OPENCLAW_MOBILE_RELEASE_NOTES"] = File.join(root, "notes.json")
  ENV["FIXTURE_TRACE"], ENV["FIXTURE_PID"] = @trace, pid_file
  ENV["FIXTURE_PORT"], ENV["FIXTURE_SCENARIO"] = @server.addr[1].to_s, scenario
  [@trace, pid_file, ENV["OPENCLAW_MOBILE_RELEASE_NOTES"]].each { |file| FileUtils.rm_f(file) }
  File.write(ENV["OPENCLAW_IOS_RELEASE_PLAN"], JSON.generate(sourceSha: "a" * 40))
  error = nil
  begin
    Timeout.timeout(6) { release_upload(destination: destination) }
  rescue => failure
    error = failure.message
  ensure
    @server.close
  end
  failed_events = @events
  resumed_events = nil
  if scenario == "processing"
    @failure, @events = nil, []
    release_stage(destination: destination, release_version: "2026.7.2", app_store_revision: "1", build_number: "3")
    resumed_events = @events
  end
  reaped = true
  if File.exist?(pid_file)
    begin
      Process.waitpid(Integer(File.read(pid_file)), Process::WNOHANG)
      reaped = false
    rescue Errno::ECHILD
    end
  end
  rows << { scenario: [destination, scenario].compact.join("-"), events: failed_events, resumed_events: resumed_events,
    error: error, xcconfig: ENV["XCODE_XCCONFIG_FILE"], reaped: reaped,
    trace: File.exist?(@trace) ? File.readlines(@trace, chomp: true) : [] }
end
FileUtils.remove_entry(root)
puts JSON.generate(rows)
`;
    const result = spawnSync("ruby", ["-e", source, fastfilePath], {
      encoding: "utf8",
      env: { PATH: process.env.PATH },
    });
    expect(result.status, result.stderr).toBe(0);
    const rows = JSON.parse(result.stdout) as {
      scenario: string;
      events: string[];
      error: string | null;
      xcconfig: string | null;
      reaped: boolean;
      trace: string[];
      resumed_events: string[] | null;
    }[];
    for (const row of rows) {
      expect(row.xcconfig).toBeNull();
      expect(row.reaped, row.scenario).toBe(true);
      const scenario = row.scenario.replace(/^testflight-/, "");
      const testflight = row.scenario.startsWith("testflight-");
      const steps = [
        "signing",
        "plan",
        "baseline",
        testflight ? "beta-preflight" : "store-preflight",
        "ref-preflight",
        ...(!testflight ? ["screenshots"] : []),
        "archive",
        "notes",
        "source",
        "recheck",
        "baseline-recheck",
        testflight ? "beta-recheck" : "metadata",
        "upload",
        "record",
        "stage-notes",
        "uploaded-source",
        "processing",
        "stage",
      ];
      if (["success", "notes-first"].includes(scenario)) {
        expect(row.trace, row.scenario).toEqual([
          "notes-started",
          "archive-started",
          ...(scenario === "notes-first"
            ? ["notes-finished", "archive-finished"]
            : ["archive-finished", "notes-finished"]),
        ]);
      } else if (["generation", "archive"].includes(scenario)) {
        expect(row.trace, row.scenario).toContain("notes-finished");
        expect(row.events).not.toContain("metadata");
        expect(row.events).not.toContain("upload");
        expect(row.events).not.toContain("record");
      }
      if (["success", "notes-first"].includes(scenario)) {
        expect(row.error).toBeNull();
        expect(row.events).toEqual(steps);
      } else if (scenario === "generation") {
        expect(row.error).toBe("iOS release-note generation failed; no upload was attempted.");
        expect(row.events).toEqual(steps.slice(0, steps.indexOf("archive") + 1));
      } else if (scenario === "direct") {
        expect(row.events).toEqual([]);
        expect(row.error).toContain("Use `pnpm ios:release:upload`");
      } else if (scenario === "processing") {
        expect(row.error).toBe("failed processing");
        expect(row.events).toEqual(steps.slice(0, steps.indexOf("processing") + 1));
        expect(row.resumed_events).toEqual([
          "stage-notes",
          "uploaded-source",
          "processing",
          "stage",
        ]);
      } else {
        expect(row.error, row.scenario).toBe(`failed ${scenario}`);
        expect(row.events).toEqual(steps.slice(0, steps.indexOf(scenario) + 1));
      }
    }
  });

  it("fails closed when the repository Gemfile is absent", () => {
    const fixture = mkdtempSync(path.join(tmpdir(), "openclaw-ios-fastlane-missing-gemfile-"));
    const wrapperPath = path.join(fixture, "scripts", "lib", "ios-fastlane.sh");
    const binDir = path.join(fixture, "bin");
    const tracePath = path.join(fixture, "trace.log");
    mkdirSync(path.dirname(wrapperPath), { recursive: true });
    mkdirSync(binDir, { recursive: true });
    copyFileSync(path.join(process.cwd(), "scripts", "lib", "ios-fastlane.sh"), wrapperPath);
    const inheritedGemfile = path.join(fixture, "Gemfile");
    writeFileSync(inheritedGemfile, 'gem "fastlane"\n', "utf8");
    const fastlanePath = path.join(binDir, "fastlane");
    writeFileSync(
      fastlanePath,
      '#!/usr/bin/env bash\nprintf "direct:%s\\n" "$*" >> "$OPENCLAW_FASTLANE_TEST_TRACE"\n',
      "utf8",
    );
    chmodSync(fastlanePath, 0o755);

    try {
      const result = spawnSync(
        "bash",
        ["-c", `source "${wrapperPath}"; run_ios_fastlane ios screenshots`],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            BUNDLE_GEMFILE: inheritedGemfile,
            OPENCLAW_FASTLANE_TEST_TRACE: tracePath,
            PATH: `${binDir}:/usr/bin:/bin`,
          },
        },
      );

      expect(result.status).toBe(1);
      expect(existsSync(tracePath)).toBe(false);
      expect(result.stderr).toContain("repository iOS Gemfile is missing");
      expect(result.stderr).toContain("Restore it from the repository checkout");
      expect(result.stderr).toContain("bundle _4.0.23_ install");
    } finally {
      rmSync(fixture, { force: true, recursive: true });
    }
  });

  it("validates the exported IPA before the sole TestFlight upload call", () => {
    const fastfile = readFastfile();
    const validationCall = fastfile.indexOf("expected_commit: context[:git_commit]");
    const uploadCall = fastfile.indexOf("upload_to_testflight(");

    expect(validationCall).toBeGreaterThanOrEqual(0);
    expect(uploadCall).toBeGreaterThan(validationCall);
  });

  it("preserves the first screenshot failure and records one capture without retrying", () => {
    const fastfile = readFastfile();
    const screenshotArguments = fastfile.slice(
      fastfile.indexOf("RELEASE_IOS_SCREENSHOT_TESTS ="),
      fastfile.indexOf("PNG_SIGNATURE ="),
    );
    const source = `
require "json"
require "fileutils"
require "tmpdir"
require "shellwords"
module UI
  def self.important(*); end
  def self.message(*); end
  def self.user_error!(message); raise message; end
end
SNAPSHOT_STATUS_BAR_ARGUMENTS = "fixture"
APP_STORE_APP_IDENTIFIER = "fixture.app"
${screenshotArguments}
${[
  "archive_snapshot_test_result!",
  "write_release_ios_screenshot_attempts!",
  "record_release_ios_screenshot_attempt!",
  "mark_ios_resource_phase",
  "screenshot_phase",
  "run_screenshot_xcodebuild!",
  "capture_release_ios_screenshots!",
]
  .map((name) => functionDefinition(fastfile, name))
  .join("\n")}
def shell_join(parts)
  Shellwords.join(parts)
end
def repo_root
  "/fixture"
end
def sh(*arguments, **options)
  command = arguments.last
  @calls += 1
  raise "settings lookup" if command.include?("showBuildSettings")
  raise "rebooted simulator" if command.include?("simctl")
  raise "not using built products" unless command.include?("test-without-building")
  parts = Shellwords.split(command)
  @xcode_arguments = parts.drop(parts.index("xcodebuild") + 1)
  log_path = parts.fetch(parts.index("run_apple_command_logged") + 1)
  FileUtils.mkdir_p(File.dirname(log_path))
  File.write(log_path, "native capture log")
  FileUtils.mkdir_p(@result_path)
  File.write(File.join(@result_path, "result"), "capture #{@calls}")
  raise "synthetic capture failure" if @scenario == "capture" && @calls == 1
  @screenshot_paths.each_with_index { |path, index| File.write(path, "fresh screenshot") unless @scenario == "missing" && index == 3 }
end
def verify_snapshot_test_result!(*)
  @checks += 1
  raise "synthetic result failure" if @scenario == "result" && @checks == 1
end
rows = %w[capture result missing success].map do |scenario|
  Dir.mktmpdir("openclaw-capture-") do |root|
    @scenario, @calls, @checks = scenario, 0, 0
    @result_path = File.join(root, "current.xcresult")
    archive = File.join(root, "archive")
    logs = File.join(root, "logs")
    FileUtils.mkdir_p(archive)
    FileUtils.mkdir_p(File.join(root, "en-US"))
    FileUtils.mkdir_p(File.join(root, "screenshots"))
    @screenshot_paths = RELEASE_IOS_SCREENSHOT_TESTS.map do |screenshot|
      filename = "fixture-device-#{screenshot.fetch(:name)}.png"
      File.write(File.join(root, "en-US", filename), "stale output")
      path = File.join(root, "screenshots", filename)
      File.write(path, "stale cache")
      path
    end
    ledger = File.join(archive, "capture-attempts.json")
    error = nil
    begin
      capture_release_ios_screenshots!(
        xctestrun_path: "fixture products/OpenClawUITests.xctestrun", device: "fixture-device",
        output_directory: root, result_bundle_path: @result_path,
        result_bundle_archive_directory: archive, capture_attempts: [],
        log_directory: logs,
        capture_attempts_path: ledger,
        device_udid: "fixture-udid", snapshot_cache_directory: root
      )
    rescue => failure
      error = scenario == "missing" && failure.is_a?(Errno::ENOENT) ? "missing screenshot" : failure.message
    end
    { scenario: scenario, calls: @calls, checks: @checks, error: error,
      output: Dir[File.join(root, "en-US", "*.png")].map { |path| File.read(path) },
      xcodeArguments: @xcode_arguments,
      attempts: JSON.parse(File.read(ledger)).fetch("attempts"),
      ledgerKeys: JSON.parse(File.read(ledger)).keys.sort,
      evidenceEntries: Dir.children(archive).sort,
      log: File.read(File.join(logs, "fixture-device.log")),
      archived: File.read(File.join(archive, "fixture-device-attempt-1.xcresult", "result")) }
  end
end
puts JSON.generate(rows)
`;
    const result = spawnSync("ruby", ["-e", source], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    const rows = JSON.parse(result.stdout) as {
      scenario: string;
      calls: number;
      checks: number;
      output: string[];
      error: string | null;
      xcodeArguments: string[];
      attempts: { attempt: number; captureOutcome: string }[];
      ledgerKeys: string[];
      archived: string;
      evidenceEntries: string[];
      log: string;
    }[];
    expect(
      rows.map(({ scenario, calls, checks, error }) => ({ scenario, calls, checks, error })),
    ).toEqual([
      { scenario: "capture", calls: 1, checks: 0, error: "synthetic capture failure" },
      { scenario: "result", calls: 1, checks: 1, error: "synthetic result failure" },
      { scenario: "missing", calls: 1, checks: 1, error: "missing screenshot" },
      { scenario: "success", calls: 1, checks: 1, error: null },
    ]);
    for (const row of rows) {
      expect(row.xcodeArguments.slice(0, 2)).toEqual([
        "-xctestrun",
        "fixture products/OpenClawUITests.xctestrun",
      ]);
      const diagnosticsIndex = row.xcodeArguments.indexOf("-collect-test-diagnostics");
      expect(row.xcodeArguments.slice(diagnosticsIndex, diagnosticsIndex + 2)).toEqual([
        "-collect-test-diagnostics",
        "never",
      ]);
      expect(
        row.xcodeArguments.filter((argument) => argument.startsWith("-only-testing:")),
      ).toEqual([
        "-only-testing:OpenClawUITests/OpenClawSnapshotUITests/testReleaseControlScreenshot",
        "-only-testing:OpenClawUITests/OpenClawSnapshotUITests/testReleaseChatScreenshot",
        "-only-testing:OpenClawUITests/OpenClawSnapshotUITests/testReleaseAgentScreenshot",
        "-only-testing:OpenClawUITests/OpenClawSnapshotUITests/testReleaseSettingsScreenshot",
      ]);
      expect(row.output).not.toContain("stale output");
      expect(row.output).not.toContain("stale cache");
      if (row.scenario === "success") {
        expect(row.output).toEqual(Array(4).fill("fresh screenshot"));
      }
      expect(row.ledgerKeys).toEqual(["attempts", "schemaVersion"]);
      expect(row.attempts).toEqual([
        expect.objectContaining({
          attempt: 1,
          captureOutcome: row.scenario === "success" ? "succeeded" : "failed",
        }),
      ]);
      expect(row.archived).toBe("capture 1");
      expect(row.evidenceEntries).toEqual([
        "capture-attempts.json",
        "fixture-device-attempt-1.xcresult",
      ]);
      expect(row.log).toBe("native capture log");
    }
  });

  it("keeps cross-file screenshot fixture members accessible", () => {
    const root = readFileSync(snapshotUITestPath, "utf8");
    const chat = readFileSync(snapshotUITestPath.replace(".swift", "+Chat.swift"), "utf8");
    const helpers = readFileSync(snapshotUITestPath.replace(".swift", "+Helpers.swift"), "utf8");
    expect(root).toMatch(/^ {4}struct ScreenshotTarget \{/m);
    expect(root).toMatch(/^ {4}static let chatScreenshotTarget = /m);
    expect(root).toMatch(/^ {4}static let appReadinessAccessibilityIdentifier = /m);
    expect(helpers).toContain("for target: ScreenshotTarget,");
    expect(swiftFunctionBody(helpers, "readinessMarker")).toContain(
      "Self.appReadinessAccessibilityIdentifier",
    );
    expect(chat).toContain("for: Self.chatScreenshotTarget,");
  });

  it("captures each release screen from an independent direct launch", () => {
    const snapshotUITest = [
      snapshotUITestPath,
      path.join(path.dirname(snapshotUITestPath), "OpenClawSnapshotUITests+Chat.swift"),
      path.join(path.dirname(snapshotUITestPath), "OpenClawSnapshotUITests+Helpers.swift"),
    ]
      .map((file) => readFileSync(file, "utf8"))
      .join("\n");
    const releaseTests = [
      ["testReleaseControlScreenshot", "controlScreenshotTarget"],
      ["testReleaseChatScreenshot", "chatScreenshotTarget"],
      ["testReleaseAgentScreenshot", "agentScreenshotTarget"],
      ["testReleaseSettingsScreenshot", "settingsScreenshotTarget"],
    ] as const;
    const captureHelper = swiftFunctionBody(snapshotUITest, "captureReleaseScreenshot");
    const launchHelper = swiftFunctionBody(snapshotUITest, "launchApp");
    const navigationTest = swiftFunctionBody(
      snapshotUITest,
      "testSessionsNavigateToSettingsThroughSidebar",
    );
    const rootTabs = readFileSync(rootTabsPath, "utf8");

    for (const [testName, targetName] of releaseTests) {
      const releaseTest = swiftFunctionBody(snapshotUITest, testName);
      expect(releaseTest).toContain(`self.captureReleaseScreenshot(Self.${targetName})`);
    }
    const captureSteps = captureHelper.match(
      /\b(?:launchApp|waitForReleaseScreenshotTarget|snapshot)(?=\()/g,
    );
    expect(captureSteps).toEqual(["launchApp", "waitForReleaseScreenshotTarget", "snapshot"]);
    expect(swiftFunctionBody(snapshotUITest, "readinessMarker")).toContain(
      String.raw`"value == %@", "ready:\(destination)"`,
    );
    expect(launchHelper).toContain("destination: screenshotMode ? target.initialDestination : nil");
    expect(launchHelper).toMatch(/XCTAssertTrue\(\s*readiness\.waitForExistence\(/);
    expect(launchHelper).toContain("app.launch()");
    expect(snapshotUITest).not.toContain("screenshotLaunchRetryThreshold");
    expect(snapshotUITest).not.toContain("selectReleaseScreenshotDestination");
    expect(navigationTest).toContain("self.launchApp(for: Self.controlScreenshotTarget)");
    expect(navigationTest).toContain('self.selectSidebarDestination("Settings")');
    expect(navigationTest).toContain('"SettingsHub.Native"');
    expect(navigationTest).not.toContain("XCTExpectFailure");
    expect(navigationTest).not.toContain("XCTExpectedFailure");
    expect(rootTabs).toContain("self.settingsSheetPath.last == .gateway ? .gateway : .settings");
    expect(rootTabs).toMatch(/else \{\s*self\.selectedSidebarDestination\s*\}/);
    expect(rootTabs).toContain(
      String.raw`\(self.scenePhase == .active ? "ready" : "inactive"):\(destination.rawValue)`,
    );
  });

  it("requires the exact nonempty PNG manifest before Watch capture", () => {
    const fastfile = readFastfile();
    const screenshots = laneBody(fastfile, "screenshots");
    const snapshotDevices = functionBody(fastfile, "snapshot_devices");
    const defaultSnapshotDevices = functionBody(fastfile, "default_snapshot_devices");
    const verifier = functionBody(fastfile, "verify_release_ios_screenshot_manifest!");

    expect(fastfile).toContain("REQUIRED_IOS_SCREENSHOT_NAMES");
    expect(snapshotDevices).toContain('ENV["OPENCLAW_SNAPSHOT_DEVICES"]');
    expect(snapshotDevices).toContain("return default_snapshot_devices if raw.empty?");
    expect(defaultSnapshotDevices).toContain("available_simulator_devices");
    expect(defaultSnapshotDevices).toContain('ENV["OPENCLAW_SNAPSHOT_DEVICE_FAMILY"]');
    expect(defaultSnapshotDevices).toContain("families = DEFAULT_SNAPSHOT_DEVICE_FAMILIES");
    expect(defaultSnapshotDevices).toContain("families = [family]");
    expect(verifier).toContain("expected_names - actual_names");
    expect(verifier).toContain("actual_names - expected_names");
    expect(verifier).toContain("File.size?(path)");
    expect(verifier).toContain("PNG_SIGNATURE");
    expect(screenshots.indexOf("verify_release_ios_screenshot_manifest!")).toBeGreaterThan(
      screenshots.indexOf("RELEASE_IOS_SCREENSHOT_TESTS.each"),
    );
    expect(screenshots.indexOf("verify_release_ios_screenshot_manifest!")).toBeLessThan(
      screenshots.indexOf("capture_watch_screenshot"),
    );
    expect(screenshots).toContain('ENV["OPENCLAW_SNAPSHOT_SKIP_WATCH"] == "1"');
  });

  it("can log runtime cleanup from Fastlane's namespace without a global UI constant", () => {
    const source = `
module FastlaneCore
  module UI
    def self.important(*); puts "cleanup observed"; end
  end
end
require ARGV.fetch(0)
module Open3
  def self.capture3(*args)
    data = args.first == "/sbin/mount" ? "" : JSON.generate({ "watch" => {
      "runtimeIdentifier" => "watch", "platformIdentifier" => "com.apple.platform.watchsimulator", "state" => "Deleting"
    } })
    [data, "", Struct.new(:success?).new(true)]
  end
end
def WatchRuntimeAdmission.sleep(*); raise "wait observed"; end
begin
  WatchRuntimeAdmission.wait!("watch")
rescue => error
  abort error.full_message unless error.message == "wait observed"
end
`;
    const result = spawnSync(
      "ruby",
      ["-e", source, path.join(path.dirname(fastfilePath), "watch_runtime_admission.rb")],
      { encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("cleanup observed");
  });

  it("owns one simulator at a time and cleans up failed captures while reusing the screenshot build", () => {
    const source = `
require "json"
require "tmpdir"
require "rbconfig"
module UI
  def self.user_error!(message)
    raise message
  end
  def self.success(message); end
  def self.important(message); end
  def self.error(message); end
  def self.shell_error!(message); raise message; end
end
if ENV["OPENCLAW_TEST_FASTLANE_BUNDLE"] == "1"
  require "fastlane"
  require "fastlane/helper/sh_helper"
  FastlaneCore::UI.ui_object = UI
else
  module FastlaneCore
    UI = ::UI
  end
end
def default_platform(*); end
def desc(*); end
def platform(*)
  yield
end
def lane(name, &body)
  define_singleton_method(name, &body)
end
alias private_lane lane
load ARGV.fetch(0)

def repo_root
  @root
end
def ios_root
  File.join(@root, "apps", "ios")
end
def snapshot_devices
  ["iPhone 17 Pro Max", "iPad Pro 13-inch"]
end
def available_simulator_devices
  busy = @scenario == "busy" || (@scenario == "ipad-shutdown-busy" && @captures == 2)
  [
    { "name" => "iPhone 17 Pro Max", "udid" => "iphone-template", "deviceTypeIdentifier" => "iphone-type", "runtime" => "com.apple.CoreSimulator.SimRuntime.iOS-27-0", "state" => "Shutdown" },
    { "name" => "iPad Pro 13-inch", "udid" => "older-ipad", "deviceTypeIdentifier" => "ipad-type", "runtime" => "com.apple.CoreSimulator.SimRuntime.iOS-26-0", "state" => "Shutdown" },
    { "name" => "iPad Pro 13-inch", "udid" => "ipad-template", "deviceTypeIdentifier" => "ipad-type", "runtime" => "com.apple.CoreSimulator.SimRuntime.iOS-27-0", "state" => "Shutdown" },
    { "name" => "Apple Watch Ultra 3 (49mm)", "udid" => "watch-template", "deviceTypeIdentifier" => "watch-type", "runtime" => "com.apple.CoreSimulator.SimRuntime.watchOS-27-0", "state" => "Shutdown" }
  ] + @owned.values + (busy ? [{ "name" => "Unrelated", "udid" => "unrelated", "state" => "Booted" }] : [])
end
def write_watch_screenshot_mode_defaults(*); end
def set_watch_status_bar_override(*)
  false
end
def normalize_watch_screenshot_status_bar(*); end
def sleep(seconds)
  return if seconds == 3
  if seconds == 2
    $runtime_clock += seconds
    if @scenario == "watch-staging-empty"
      FileUtils.rm_rf(File.join(@root, "asset")); $source_retired = true
    end
    return
  end
  @observations << {
    seconds: seconds,
    phase: File.read(ENV.fetch("OPENCLAW_IOS_RESOURCE_PHASE_PATH")),
    builds: @builds.dup,
    active: @owned.values.map { |device| device.slice("name", "state") },
    captures: @captures
  }
  @owned.each_value { |device| device["state"] = "Shutdown" } if @scenario == "startup-probe-ended" && seconds == 120
end

def make_product(derived_data_path)
  app = File.join(derived_data_path, "Build", "Products", "Debug-watchsimulator", "OpenClawWatchApp.app")
  raise "stale product survived clean build" if File.exist?(File.join(app, "stale"))
  return if @scenario == "missing"
  FileUtils.mkdir_p(app)
  File.write(File.join(app, "Info.plist"), "fixture.watch") unless @scenario == "invalid-plist"
end
Process.define_singleton_method(:clock_gettime) { |_| $runtime_clock }
module Open3
  def self.popen2(*)
    raise Errno::ENOENT
  end
  def self.capture3(command, *args)
    if [command, *args] == ["xcrun", "simctl", "runtime", "list", "-j"]
      if $staging_scenario
        image = { "identifier" => "watch-image", "platformIdentifier" => "com.apple.platform.watchsimulator",
          "runtimeIdentifier" => "com.apple.CoreSimulator.SimRuntime.watchOS-27-0", "state" => "Ready",
          "kind" => $watch_staged ? "Disk Image" : "Patchable Cryptex Disk Image",
          "signatureState" => $watch_staged && $screenshot_scenario != "watch-staging-unverified" ? "Verified" : "Unknown",
          "path" => File.join($screenshot_root, "asset"), "mountPath" => "/Library/Developer/CoreSimulator/Volumes/watchOS_fixture",
          "runtimeBundlePath" => $screenshot_root }
        return [JSON.generate({ "watch-image" => image }), "", Struct.new(:success?).new(true)]
      end
      images = if %w[watch-maintenance watch-runtime-missing watch-unrelated-runtime].include?($screenshot_scenario) || ($screenshot_scenario == "runtime-delete-recovered" && $watch_deleted_partial && !$watch_restored)
        ready = { "identifier" => "ready", "platformIdentifier" => "com.apple.platform.watchsimulator", "runtimeIdentifier" => "com.apple.CoreSimulator.SimRuntime.watchOS-27-0", "state" => "Ready", "mountPath" => "/fixture/watch", "runtimeBundlePath" => $screenshot_root }
        if ($screenshot_scenario == "watch-runtime-missing" || $watch_deleted_partial) && !$watch_restored
          ready["runtimeBundlePath"] = ready["mountPath"] = "/fixture/missing"
        end
        result = { "ready" => ready }
        if $screenshot_scenario == "watch-unrelated-runtime"
          result["older"] = ready.merge("identifier" => "older", "runtimeIdentifier" => "com.apple.CoreSimulator.SimRuntime.watchOS-26-0", "state" => "Unusable", "mountPath" => "/fixture/missing")
        end
        if $runtime_maintenance_pending
          result["stale"] = ready.merge("identifier" => "stale",
            "state" => $runtime_stage == "unusable-mounted" ? "Unusable" : $runtime_stage,
            "runtimeBundlePath" => $runtime_stage == "unusable-mounted" ? "/fixture/missing" : $screenshot_root,
            "mountPath" => $runtime_stage == "Unusable" ? "/fixture/stale" : "/fixture/watch")
        end
        result
      else
        {}
      end
      return [JSON.generate(images), "", Struct.new(:success?).new(true)]
    elsif [command, *args] == ["xcrun", "simctl", "runtime", "delete", "stale", "--keep-asset"]
      raise "deleted mounted or usable registration" unless $runtime_stage == "Unusable"
      $runtime_maintenance_pending = false
      return ["", "", Struct.new(:success?).new(true)]
    elsif [command, *args] == ["xcrun", "simctl", "runtime", "scan-and-mount"]
      return ["", "", Struct.new(:success?).new(true)]
    elsif command == "/sbin/mount"
      return ["/dev/disk1 on /fixture/watch (apfs, local, read-only)\n/dev/disk2 on /Library/Developer/CoreSimulator/Volumes/watchOS_fixture (apfs, local, read-only)\n", "", Struct.new(:success?).new(true)]
    elsif [command, *args] == ["xcrun", "simctl", "list", "runtimes", "--json"]
      return ["", "runtime service unavailable", Struct.new(:success?).new(false)] if $screenshot_scenario == "inventory-failure"
      return ["invalid JSON", "", Struct.new(:success?).new(true)] if $screenshot_scenario == "inventory-invalid"
      available = !$screenshot_scenario.start_with?("unavailable-") || ($watch_restored && $screenshot_scenario != "unavailable-still-missing")
      return [JSON.generate({ "runtimes" => [{
        "identifier" => "com.apple.CoreSimulator.SimRuntime.watchOS-27-0", "version" => "27.0", "isAvailable" => available,
        "supportedDeviceTypes" => [{ "name" => "Apple Watch Ultra 3 (49mm)", "identifier" => "watch-type" }]
      }] }), "", Struct.new(:success?).new(true)]
    end
    raise "unexpected external command: #{command}" unless command == "/usr/libexec/PlistBuddy"
    [File.read(args.last), "", Struct.new(:success?).new(true)]
  end
end
def verify_screenshot_build_inputs!(arguments)
  derived_data_path = arguments.fetch(arguments.index("-derivedDataPath") + 1)
  packages_index = arguments.index("-clonedSourcePackagesDirPath")
  raise "missing shared package download directory" unless packages_index
  packages_path = arguments.fetch(packages_index + 1)
  raise "incorrect shared package download directory" unless packages_path == File.join(ios_root, "build", "SourcePackages")
  package_source = File.join(packages_path, "checkouts", "fixture", "Package.swift")
  if @scenario == "iphone"
    raise "unexpected cached Swift package source on cold build" if File.exist?(package_source)
  else
    raise "cached Swift package source was removed" unless File.exist?(package_source) && File.read(package_source) == "downloaded package source"
  end
  raise "stale compilation state survived clean build" if File.directory?(derived_data_path) && !Dir.empty?(derived_data_path)
  derived_data_path
end
def run_screenshot_xcodebuild!(arguments, log_path:)
  raise "not building test products" unless arguments.last == "build-for-testing"
  derived_data_path = verify_screenshot_build_inputs!(arguments)
  FileUtils.mkdir_p(File.dirname(log_path))
  File.write(log_path, "native build log")
  @builds << "snapshot"
  raise "snapshot build failed" if @scenario == "build-failure"
  make_product(derived_data_path)
  products = File.join(derived_data_path, "Build", "Products")
  FileUtils.mkdir_p(products)
  File.write(File.join(products, "OpenClawUITests.xctestrun"), "fresh test specification") unless @scenario == "missing-spec"
  File.write(File.join(products, "Other.xctestrun"), "ambiguous test specification") if @scenario == "ambiguous-spec"
end
def capture_release_ios_screenshots!(**options)
  raise "capture before successful build" unless @builds == ["snapshot"]
  spec = File.join(ios_root, "build", "SnapshotDerivedData", "Build", "Products", "OpenClawUITests.xctestrun")
  raise "capture did not reuse fresh specification" unless options.fetch(:xctestrun_path) == spec && File.read(spec) == "fresh test specification"
  active = @owned.fetch(options.fetch(:device_udid))
  raise "selected older runtime" unless active.fetch("runtime").end_with?("27-0")
  raise "capture failed" if @scenario == "capture-failure" || @scenario == "capture-cleanup-failure"
  @captures += 1
  RELEASE_IOS_SCREENSHOT_TESTS.each do |screenshot|
    output = File.join(options.fetch(:output_directory), "en-US", "#{options.fetch(:device)}-#{screenshot.fetch(:name)}.png")
    FileUtils.mkdir_p(File.dirname(output))
    File.binwrite(output, PNG_SIGNATURE + "fixture")
  end
  FileUtils.mkdir_p(File.join(options.fetch(:result_bundle_archive_directory), "#{options.fetch(:device)}-attempt-1.xcresult"))
  options.fetch(:capture_attempts) << { deviceName: options.fetch(:device), attempt: 1, captureOutcome: "succeeded" }
  write_release_ios_screenshot_attempts!(
    attempts: options.fetch(:capture_attempts), output_path: options.fetch(:capture_attempts_path)
  )
  active["state"] = "Shutdown" if @scenario.start_with?("ipad-shutdown-") && @captures == 2
end
def sh(command, *arguments, **options)
  args = arguments.empty? ? Shellwords.split(command) : [command, *arguments]
  @commands << args
  if args == ["node", File.join(repo_root, "scripts", "lib", "ios-simulator-headroom.ts")]
    raise "headroom checked before simulator cleanup" unless @owned.empty?
    @admissions << @captures
    raise "host CPU headroom unavailable" if @scenario == "watch-headroom-timeout" && @captures == 2
  elsif args[0, 3] == ["xcrun", "simctl", "create"]
    raise "simulator created without CPU headroom" unless @admissions.length == @created + 1
    raise "new device before old cleanup" unless @owned.empty?
    if args[3].include?("Apple Watch")
      @watch_creates += 1
      raise "runtime path not found" if @scenario == "unavailable-create-failure"
      raise "unrelated creation failure" if @scenario == "runtime-unrelated"
      raise "The watchOS 27.0 simulator runtime is not available: runtime path not found" if (@scenario.start_with?("runtime-") && @watch_creates == 1) || @scenario == "runtime-retry-failure"
    end
    @created += 1
    udid = "00000000-0000-0000-0000-%012d" % @created
    @owned[udid] = { "name" => args[3], "udid" => udid, "runtime" => args[5], "state" => "Shutdown" }
    return udid
  elsif args[0, 3] == ["xcrun", "simctl", "bootstatus"]
    device = @owned.fetch(args[3])
    if device.fetch("name").include?("Apple Watch") &&
      ((@scenario == "watch-maintenance" && $runtime_maintenance_pending) || ($staging_scenario && !($watch_staged && $source_retired)))
      device["state"] = "Shutdown"
      return
    end
    # CI observed bootstatus exiting 0 after CoreSimulator shut the Watch down mid-boot.
    device["state"] = @scenario == "boot-ended" && device.fetch("name").include?("Apple Watch") ? "Shutdown" : "Booted"
    raise "boot failed" if @scenario == "boot-failure" || (@scenario == "watch-boot-failure" && device.fetch("name").include?("Apple Watch"))
  elsif args[0, 3] == ["xcrun", "simctl", "shutdown"]
    device = @owned.fetch(args[3])
    error = if @scenario == "ipad-already-shutdown" && device.fetch("name").start_with?("iPad")
      device["state"] = "Shutdown"
      "An error was encountered processing the command (domain=com.apple.CoreSimulator.SimError, code=405):\nUnable to shutdown device in current state: Shutdown"
    elsif @scenario == "cleanup-failure"
      "An error was encountered processing the command (domain=com.apple.CoreSimulator.SimError, code=405):\nUnable to shutdown device in current state: Shutting Down"
    elsif @scenario == "capture-cleanup-failure" || (@scenario == "watch-cleanup-failure" && device.fetch("name").include?("Apple Watch"))
      "cleanup failed"
    end
    if error
      callback = options[:error_callback]
      raise error unless callback
      callback.call(error)
    else
      device["state"] = "Shutdown"
    end
  elsif args[0, 3] == ["xcrun", "simctl", "delete"]
    @owned.delete(args[3])
  elsif args == ["xcrun", "simctl", "runtime", "list", "-j"]
    return "{}" if @scenario == "unavailable-empty" && !$watch_restored
    return "{}" if %w[watch-staging-empty watch-staging-retained].include?(@scenario) && !$watch_staged
    if @scenario.start_with?("unavailable-staged") && @runtime_scanned && @runtime_deletes == 1 &&
      (!@runtime_scan_observed || @scenario.end_with?("rescan-timeout"))
      @runtime_scan_observed = true
      return "{}"
    end
    if @scenario.start_with?("unavailable-deletion-") && !$watch_restored
      if $runtime_clock >= 4 && %w[unavailable-deletion-natural unavailable-deletion-delayed].include?(@scenario)
        FileUtils.rm_rf(File.join(@root, "asset"))
        return "{}"
      end
      return "{}" if $runtime_clock >= 2 && @scenario != "unavailable-deletion-stuck" &&
        !(@scenario == "unavailable-deletion-reregistered" && $runtime_clock >= 4)
    end
    return "{}" if @runtime_removed && !$watch_restored
    watch_image = @runtime_scanned ? "watch-image-rescanned" : "watch-image"
    images = {
      watch_image => { "identifier" => watch_image, "runtimeIdentifier" => "com.apple.CoreSimulator.SimRuntime.watchOS-27-0", "state" => "Ready", "runtimeBundlePath" => File.join(@root, "watch-runtime"), "path" => File.join(@root, "asset") },
      "phone-image" => { "identifier" => "phone-image", "runtimeIdentifier" => "com.apple.CoreSimulator.SimRuntime.iOS-27-0", "state" => "Ready", "runtimeBundlePath" => File.join(@root, "phone-runtime") }
    }
    if @scenario.start_with?("unavailable-deletion-") && @scenario != "unavailable-deletion-delayed" &&
      !$watch_restored && !(@scenario == "unavailable-deletion-reregistered" && $runtime_clock >= 4)
      images.fetch(watch_image)["state"] = "Deleting"
    end
    if @scenario == "runtime-delete-recovered" && $watch_deleted_partial && !$watch_restored
      images.fetch(watch_image).merge!("state" => "Unusable", "runtimeBundlePath" => "/fixture/missing")
    end
    if $staging_scenario
      images.fetch(watch_image).merge!(
        "signatureState" => $watch_staged && @scenario != "watch-staging-unverified" ? "Verified" : "Unknown",
        "kind" => $watch_staged ? "Disk Image" : "Patchable Cryptex Disk Image",
        "path" => File.join(@root, "asset"),
        "mountPath" => "/Library/Developer/CoreSimulator/Volumes/watchOS_fixture")
      images.fetch(watch_image)["runtimeBundlePath"] = "/fixture/missing" if @scenario.start_with?("unavailable-") && !$watch_staged
    end
    if %w[unavailable-deleting unavailable-ambiguous].include?(@scenario)
      images["watch-other"] = {
        "identifier" => "watch-other", "runtimeIdentifier" => "com.apple.CoreSimulator.SimRuntime.watchOS-27-0",
        "state" => @scenario == "unavailable-deleting" ? "Deleting" : "Ready"
      }
    end
    return JSON.generate(images)
  elsif args[0, 4] == ["xcrun", "simctl", "runtime", "delete"]
    raise "wrong runtime image deleted" unless args[4] == (@runtime_scanned ? "watch-image-rescanned" : "watch-image")
    @runtime_deletes += 1
    deletion_error = "runtime deletion denied" if @scenario == "runtime-delete-unrelated"
    partial_delete = %w[runtime-delete-recovered runtime-delete-repeated runtime-scan-failure].include?(@scenario) || @scenario.start_with?("unavailable-staged")
    if partial_delete && (@runtime_deletes == 1 || @scenario == "runtime-delete-repeated")
      $watch_deleted_partial = true
      deletion_error = "An error was encountered processing the command (domain=com.apple.CoreSimulator.simdiskimaged.SimDiskImageError, code=30): Removed the runtime, but did not reclaim its MobileAsset: /fixture/#{"segment/" * 100}runtime.asset/AssetData/"
    end
    unless deletion_error
      @runtime_removed = true
      $watch_restored = false
      unless %w[watch-staging-retained unavailable-deletion-delayed].include?(@scenario)
        FileUtils.rm_rf(File.join(@root, "asset"))
        $source_retired = true
      end
    end
    if deletion_error
      if ENV["OPENCLAW_TEST_FASTLANE_BUNDLE"] == "1"
        Fastlane::Actions.sh(RbConfig.ruby, "-e", "warn ARGV.fetch(0); exit 30", deletion_error, log: false, **options)
      elsif options[:error_callback]
        options[:error_callback].call(deletion_error)
      else
        # Fastlane exceptions contain at most a recap; callbacks receive all output.
        raise deletion_error.length > 500 ? deletion_error[-500..-1] : deletion_error
      end
    end
  elsif args[0, 4] == ["xcrun", "simctl", "runtime", "add"]
    raise "source asset still present at import" unless $source_retired
    raise "runtime staging rejected" if @scenario == "watch-staging-rejected"
    raise "wrong staged package" unless File.read(args.last) == "signed runtime fixture"
    $watch_staged = true
    $watch_restored = true
    FileUtils.mkdir_p(File.join(@root, "watch-runtime"))
  elsif args[0, 2] == ["/bin/cp", "-c"]
    FileUtils.cp(args[2], args[3])
  elsif args == ["xcrun", "simctl", "runtime", "scan-and-mount"]
    raise "runtime scan unavailable" if @scenario == "runtime-scan-failure"
    @runtime_scanned = true
  elsif args == ["xcrun", "--sdk", "watchsimulator", "--show-sdk-version"]
    return "27.0"
  elsif args[0, 2] == ["xcodebuild", "-downloadPlatform"]
    raise "watchOS 27.0 is already downloaded (exit 70)" if File.exist?(File.join(@root, "asset"))
    raise "redownload attempted before Watch asset retirement" if @scenario.start_with?("unavailable-staged")
    raise "watchOS download unavailable" if %w[runtime-download-failure unavailable-download-failure].include?(@scenario)
    $watch_restored = true
    if @scenario == "unavailable-package-missing"
      FileUtils.mkdir_p(File.join(@root, "asset", "Restore"))
      File.write(File.join(@root, "asset", "Restore", "runtime.dmg"), "signed runtime fixture")
    end
    FileUtils.mkdir_p(File.join(@root, "watch-runtime")) unless @scenario == "runtime-path-missing"
  elsif args.include?("xcodebuild") && args.include?("build")
    derived_data_path = verify_screenshot_build_inputs!(args)
    @builds << "watch"
    raise "Watch build failed" if @scenario == "standalone-build-failure"
    make_product(derived_data_path)
  elsif args[0, 3] == ["xcrun", "simctl", "install"]
    @installed = args.last.sub(@root, "")
    raise "simulator rejected Watch product" if @scenario == "invalid-install"
  elsif args[0, 3] == ["xcrun", "simctl", "io"]
    File.binwrite(args.last, PNG_SIGNATURE + "watch")
  end
end

results = %w[combined missing-spec ambiguous-spec watch-unrelated-runtime watch-staging watch-staging-empty watch-staging-retained watch-staging-rejected watch-staging-unverified watch-staging-ambiguous unavailable-staged unavailable-staged-rescan-timeout unavailable-package-missing watch-maintenance watch-runtime-missing diagnostics startup-probe startup-probe-ended iphone standalone standalone-build-failure missing invalid-plist invalid-install build-failure busy boot-failure boot-ended watch-headroom-timeout capture-failure capture-cleanup-failure cleanup-failure ipad-already-shutdown ipad-shutdown-after-capture ipad-shutdown-busy runtime-recovered runtime-delete-recovered runtime-delete-repeated runtime-delete-unrelated runtime-scan-failure runtime-download-failure runtime-path-missing runtime-retry-failure runtime-unrelated runtime-local unavailable-recovered unavailable-empty unavailable-deleting unavailable-deletion-natural unavailable-deletion-reregistered unavailable-deletion-stuck unavailable-deletion-retained unavailable-deletion-delayed unavailable-ambiguous unavailable-download-failure unavailable-still-missing unavailable-create-failure unavailable-local inventory-failure inventory-invalid watch-boot-failure watch-cleanup-failure].map do |scenario|
  Dir.mktmpdir("openclaw-watch-build-") do |root|
    @root, @scenario, @builds, @commands, @installed = root, scenario, [], [], nil
    @owned, @created = {}, 0
    @admissions = []
    @observations, @captures = [], 0
    @watch_creates = 0
    @runtime_deletes, @runtime_scanned, @runtime_scan_observed, @runtime_removed = 0, false, false, false
    FileUtils.mkdir_p(File.join(root, "asset")) if scenario.start_with?("unavailable-deletion-")
    $screenshot_scenario, $watch_restored, $watch_deleted_partial = scenario, false, false
    $screenshot_root = root
    $staging_scenario = scenario.start_with?("watch-staging", "unavailable-staged") || scenario == "unavailable-package-missing"
    $watch_staged, $source_retired = false, false
    if $staging_scenario
      FileUtils.mkdir_p(File.join(root, "asset", "Restore"))
      File.write(File.join(root, "asset", "Restore", "runtime.dmg"), "signed runtime fixture") unless scenario == "unavailable-package-missing"
      File.write(File.join(root, "asset", "Restore", "extra.dmg"), "ambiguous") if scenario == "watch-staging-ambiguous"
    end
    $runtime_maintenance_pending = scenario == "watch-maintenance"
    $runtime_stage, $runtime_clock = "Deleting", 0
    if defined?(WatchRuntimeAdmission)
      WatchRuntimeAdmission.define_singleton_method(:sleep) do |seconds|
        $runtime_clock += seconds
        $runtime_stage = $runtime_clock == 2 ? "unusable-mounted" : "Unusable"
      end
    end
    ENV["CI"] = %w[runtime-local unavailable-local].include?(scenario) ? "false" : "true"
    ENV["HOME"] = root
    ENV["OPENCLAW_SNAPSHOT_DIAGNOSTICS"] = scenario == "diagnostics" ? "1" : "0"
    ENV["OPENCLAW_SNAPSHOT_STARTUP_PROBE"] = scenario.start_with?("startup-probe") ? "1" : "0"
    ENV["OPENCLAW_IOS_RESOURCE_PHASE_PATH"] = File.join(root, "resource-phase")
    logs = File.join(ios_root, "build", "SnapshotLogs")
    FileUtils.mkdir_p(logs)
    File.write(File.join(logs, "stale.log"), "previous invocation")
    unless scenario.start_with?("standalone")
      File.write(File.join(ios_root, "build", "screenshot-diagnostics.json"), JSON.generate({ stale: true }))
    end
    %w[SnapshotDerivedData WatchScreenshotDerivedData].each do |directory|
      next if scenario == "iphone" && directory == "SnapshotDerivedData"
      app = File.join(ios_root, "build", directory, "Build", "Products", "Debug-watchsimulator", "OpenClawWatchApp.app")
      FileUtils.mkdir_p(app)
      File.write(File.join(app, "stale"), "previous invocation")
    end
    unless scenario == "iphone"
      snapshot_data = File.join(ios_root, "build", "SnapshotDerivedData")
      package_checkout = File.join(ios_root, "build", "SourcePackages", "checkouts", "fixture")
      FileUtils.mkdir_p(package_checkout)
      File.write(File.join(package_checkout, "Package.swift"), "downloaded package source")
      FileUtils.mkdir_p(File.join(snapshot_data, "SourcePackages"))
      File.write(File.join(snapshot_data, ".previous-state"), "previous invocation")
    end
    if scenario.start_with?("standalone")
      output = File.join(ios_root, "fastlane", "screenshots", "en-US")
      FileUtils.mkdir_p(output)
      File.write(File.join(output, "Apple Watch Ultra 3 (49mm)-01-now-face.png"), "previous screenshot")
    end
    ENV["OPENCLAW_SNAPSHOT_SKIP_WATCH"] = scenario == "iphone" ? "1" : "0"
    error = nil
    begin
      options = { release_version: "2026.9.1", app_store_revision: "2", build_number: "123" }
      scenario.start_with?("standalone") ? watch_screenshot(options) : screenshots(options)
    rescue => failure
      error = failure.message.sub(root, "")
    end
    diagnostics_path = File.join(ios_root, "build", "screenshot-diagnostics.json")
    {
      scenario: scenario, builds: @builds, error: error, installed: @installed,
      owned: @owned.keys,
      observations: @observations,
      admissions: @admissions,
      lifecycle: @commands.select { |args| args[0, 2] == ["xcrun", "simctl"] && %w[create bootstatus shutdown delete].include?(args[2]) }.map { |args| args.drop(2) },
      repairCommands: @commands.select { |args| args[0, 3] == ["xcrun", "simctl", "runtime"] || args[0, 2] == ["xcodebuild", "-downloadPlatform"] },
      watchCreates: @watch_creates,
      pngs: Dir[File.join(ios_root, "fastlane", "screenshots", "en-US", "*.png")].length,
      xcresults: Dir[File.join(ios_root, "build", "SnapshotTestResults", "*.xcresult")].length,
      attempts: File.exist?(File.join(ios_root, "build", "SnapshotTestResults", "capture-attempts.json")),
      diagnostics: File.exist?(diagnostics_path) ? JSON.parse(File.read(diagnostics_path)) : nil,
      logs: Dir.children(logs).sort,
      versions: @commands.select { |args| args.any? { |arg| arg.end_with?("/ios-write-version-xcconfig.sh") } }
        .map { |args| args.drop(2) }
    }
  end
end
puts JSON.generate(results)
`;
    const useBundle = process.env.OPENCLAW_TEST_FASTLANE_BUNDLE === "1";
    const rubyArgs = ["-e", source, fastfilePath];
    const result = spawnSync(
      useBundle ? "bundle" : "ruby",
      useBundle ? ["_4.0.23_", "exec", "ruby", ...rubyArgs] : rubyArgs,
      { encoding: "utf8", env: { ...process.env, BUNDLE_GEMFILE: gemfilePath } },
    );
    expect(result.status, result.stderr).toBe(0);
    const rows = JSON.parse(result.stdout) as {
      scenario: string;
      builds: string[];
      error: string | null;
      installed: string | null;
      pngs: number;
      xcresults: number;
      attempts: boolean;
      diagnostics: { schemaVersion: number; diagnostics: unknown[] } | null;
      logs: string[];
      versions: string[][];
      owned: string[];
      observations: {
        seconds: number;
        phase: string;
        builds: string[];
        active: { name: string; state: string }[];
        captures: number;
      }[];
      lifecycle: string[][];
      repairCommands: string[][];
      watchCreates: number;
      admissions: number[];
    }[];
    const row = (scenario: string) => rows.find((entry) => entry.scenario === scenario)!;
    const versionArgs = ["--version", "2026.9.1", "--revision", "2", "--build-number", "123"];
    for (const scenario of ["missing-spec", "ambiguous-spec"]) {
      expect(row(scenario)).toMatchObject({ pngs: 0, xcresults: 0, admissions: [], owned: [] });
      expect(row(scenario).error).toContain("Expected one fresh screenshot .xctestrun");
    }
    expect(row("watch-maintenance")).toMatchObject({
      error: null,
      pngs: 9,
      watchCreates: 1,
      owned: [],
    });
    expect(row("watch-runtime-missing")).toMatchObject({
      error: null,
      pngs: 9,
      watchCreates: 1,
      owned: [],
    });
    expect(
      row("watch-runtime-missing").repairCommands.filter((args) => args[0] === "xcodebuild"),
    ).toEqual([["xcodebuild", "-downloadPlatform", "watchOS", "-buildVersion", "27.0"]]);
    expect(row("combined")).toMatchObject({
      builds: ["snapshot"],
      error: null,
      installed:
        "/apps/ios/build/SnapshotDerivedData/Build/Products/Debug-watchsimulator/OpenClawWatchApp.app",
      pngs: 9,
      xcresults: 2,
      attempts: true,
      logs: ["build.log"],
      versions: [versionArgs],
    });
    expect(row("iphone")).toMatchObject({
      builds: ["snapshot"],
      error: null,
      installed: null,
      pngs: 8,
    });
    expect(row("combined").diagnostics).toBeNull();
    expect(row("combined").observations).toEqual([]);
    expect(row("combined").admissions).toEqual([0, 1, 2]);
    expect(row("standalone").admissions).toEqual([0]);
    expect(row("watch-headroom-timeout")).toMatchObject({
      error: "host CPU headroom unavailable",
      pngs: 8,
      watchCreates: 0,
      installed: null,
      owned: [],
    });
    expect(row("startup-probe")).toMatchObject({
      error: null,
      pngs: 9,
      observations: [
        {
          seconds: 60,
          phase: "screenshot-all-host-idle",
          builds: ["snapshot"],
          active: [],
          captures: 0,
        },
        {
          seconds: 120,
          phase: "screenshot-iphone-simulator-idle",
          builds: ["snapshot"],
          active: [{ name: "iPhone 17 Pro Max", state: "Booted" }],
          captures: 0,
        },
        {
          seconds: 120,
          phase: "screenshot-ipad-simulator-idle",
          builds: ["snapshot"],
          active: [{ name: "iPad Pro 13-inch", state: "Booted" }],
          captures: 1,
        },
        {
          seconds: 120,
          phase: "screenshot-watch-simulator-idle",
          builds: ["snapshot"],
          active: [{ name: "Apple Watch Ultra 3 (49mm)", state: "Booted" }],
          captures: 2,
        },
      ],
    });
    expect(row("startup-probe-ended")).toMatchObject({
      error:
        "Task-owned screenshot simulator 00000000-0000-0000-0000-000000000001 is Shutdown, not Booted; CoreSimulator ended its session.",
      pngs: 0,
      xcresults: 0,
    });
    expect(row("startup-probe-ended").lifecycle.map(([operation]) => operation)).toEqual([
      "create",
      "bootstatus",
      "delete",
    ]);
    expect(row("diagnostics")).toMatchObject({
      error: null,
      pngs: 9,
      diagnostics: {
        schemaVersion: 1,
        diagnostics: expect.arrayContaining([
          expect.objectContaining({
            phase: "boot",
            outcome: "succeeded",
            activeSimulatorCount: 1,
            bootstatusSeconds: expect.any(Number),
            inventorySeconds: expect.any(Number),
          }),
          expect.objectContaining({
            phase: "delete",
            outcome: "succeeded",
            activeSimulatorCount: 0,
          }),
        ]),
      },
    });
    expect(row("standalone")).toMatchObject({
      builds: ["watch"],
      error: null,
      installed:
        "/apps/ios/build/WatchScreenshotDerivedData/Build/Products/Debug-watchsimulator/OpenClawWatchApp.app",
      pngs: 1,
      versions: [versionArgs],
    });
    expect(row("standalone-build-failure")).toMatchObject({
      builds: ["watch"],
      error: "Watch build failed",
      installed: null,
      pngs: 0,
    });
    for (const scenario of ["missing", "invalid-plist", "invalid-install"]) {
      expect(row(scenario), scenario).toMatchObject({
        builds: ["snapshot"],
        pngs: 8,
        xcresults: 2,
        attempts: true,
      });
    }
    expect(row("missing").error).toContain("Watch screenshot build did not produce");
    expect(row("invalid-plist").error).toContain("Expected Info.plist");
    expect(row("invalid-install").error).toBe("simulator rejected Watch product");
    expect(row("build-failure")).toMatchObject({
      builds: ["snapshot"],
      error: "snapshot build failed",
      installed: null,
      pngs: 0,
      xcresults: 0,
    });
    expect(
      row("combined")
        .lifecycle.filter(([operation]) => operation === "create")
        .map(([, name]) => name),
    ).toEqual(["iPhone 17 Pro Max", "iPad Pro 13-inch", "Apple Watch Ultra 3 (49mm)"]);
    expect(row("busy").error).toContain("shut down the 1 active simulator");
    expect(row("busy").lifecycle).toEqual([]);
    expect(row("boot-failure").error).toBe("boot failed");
    expect(row("boot-ended")).toMatchObject({
      error:
        "Task-owned screenshot simulator 00000000-0000-0000-0000-000000000003 is Shutdown, not Booted; CoreSimulator ended its session.",
      pngs: 8,
    });
    expect(row("boot-ended").lifecycle.slice(-3)).toEqual([
      [
        "create",
        "Apple Watch Ultra 3 (49mm)",
        "watch-type",
        "com.apple.CoreSimulator.SimRuntime.watchOS-27-0",
      ],
      ["bootstatus", "00000000-0000-0000-0000-000000000003", "-b"],
      ["delete", "00000000-0000-0000-0000-000000000003"],
    ]);
    expect(row("capture-failure").error).toBe("capture failed");
    expect(row("capture-cleanup-failure").error).toBe("capture failed");
    expect(row("cleanup-failure").error).toContain(
      "Unable to shutdown device in current state: Shutting Down",
    );
    expect(row("ipad-shutdown-after-capture")).toMatchObject({
      error: null,
      pngs: 9,
      xcresults: 2,
      attempts: true,
      watchCreates: 1,
    });
    expect(row("ipad-shutdown-busy").error).toContain("also active: Unrelated");
    expect(row("ipad-shutdown-busy").watchCreates).toBe(0);
    expect(row("ipad-already-shutdown")).toMatchObject({ error: null, pngs: 9, owned: [] });
    expect(row("ipad-already-shutdown").lifecycle).toContainEqual([
      "delete",
      "00000000-0000-0000-0000-000000000002",
    ]);
    expect(row("watch-boot-failure")).toMatchObject({
      error: "boot failed",
      pngs: 8,
      watchCreates: 1,
      repairCommands: [],
    });
    expect(row("watch-cleanup-failure")).toMatchObject({
      error: "cleanup failed",
      pngs: 9,
      watchCreates: 1,
      repairCommands: [],
    });
    for (const scenario of [
      "watch-staging",
      "watch-staging-empty",
      "unavailable-staged",
      "unavailable-package-missing",
      "watch-unrelated-runtime",
    ]) {
      expect(row(scenario), scenario).toMatchObject({ error: null, pngs: 9, watchCreates: 1 });
    }
    for (const [scenario, error] of [
      ["unavailable-staged-rescan-timeout", "did not finish deletion before runtime repair"],
      ["watch-staging-retained", "did not finish deletion before runtime repair"],
      ["watch-staging-rejected", "runtime staging rejected"],
      ["watch-staging-unverified", "did not restore a mounted runtime"],
      ["watch-staging-ambiguous", "expected one runtime DMG, found 2"],
    ] satisfies [string, string][]) {
      expect(row(scenario), scenario).toMatchObject({ pngs: 8, watchCreates: 0 });
      expect(row(scenario).error).toContain(error);
    }
    expect(row("runtime-recovered")).toMatchObject({ error: null, pngs: 9, watchCreates: 2 });
    expect(row("runtime-delete-recovered")).toMatchObject({
      error: null,
      pngs: 9,
      watchCreates: 2,
    });
    for (const [scenario, identifiers] of [
      ["runtime-recovered", ["watch-image"]],
      ["runtime-delete-recovered", ["watch-image", "watch-image-rescanned"]],
      ["runtime-delete-repeated", ["watch-image", "watch-image-rescanned"]],
      ["runtime-delete-unrelated", ["watch-image"]],
      ["runtime-scan-failure", ["watch-image"]],
    ] as const) {
      expect(
        row(scenario)
          .repairCommands.filter((args) => args[3] === "delete")
          .map((args) => args[4]),
        scenario,
      ).toEqual(identifiers);
      expect(
        row(scenario).repairCommands.filter(([command]) => command === "xcodebuild"),
        scenario,
      ).toHaveLength(
        scenario === "runtime-recovered" || scenario === "runtime-delete-recovered" ? 1 : 0,
      );
    }
    expect(row("runtime-delete-repeated").error).toContain("did not reclaim its MobileAsset");
    expect(row("runtime-delete-unrelated").error).toContain("runtime deletion denied");
    expect(row("runtime-scan-failure").error).toBe("runtime scan unavailable");
    for (const scenario of [
      "runtime-delete-repeated",
      "runtime-delete-unrelated",
      "runtime-scan-failure",
    ]) {
      expect(row(scenario), scenario).toMatchObject({ pngs: 8, watchCreates: 1 });
    }
    expect(row("runtime-download-failure")).toMatchObject({
      error: "watchOS download unavailable",
      pngs: 8,
      watchCreates: 1,
    });
    expect(row("runtime-path-missing").error).toContain("did not restore a mounted runtime");
    expect(row("runtime-path-missing").watchCreates).toBe(1);
    expect(row("runtime-retry-failure").error).toContain("after one runtime repair");
    expect(row("runtime-retry-failure").watchCreates).toBe(2);
    for (const scenario of ["runtime-unrelated", "runtime-local"]) {
      expect(row(scenario)).toMatchObject({ pngs: 8, watchCreates: 1, repairCommands: [] });
      expect(row(scenario).error).toBeTruthy();
    }
    for (const scenario of ["unavailable-recovered", "unavailable-empty"]) {
      expect(row(scenario), scenario).toMatchObject({ error: null, pngs: 9, watchCreates: 1 });
      expect(
        row(scenario).repairCommands.filter(([command]) => command === "xcodebuild"),
      ).toHaveLength(1);
    }
    expect(row("unavailable-empty").repairCommands.some((args) => args[3] === "delete")).toBe(
      false,
    );
    expect(row("unavailable-deleting")).toMatchObject({ error: null, pngs: 9, watchCreates: 1 });
    for (const scenario of [
      "unavailable-deletion-natural",
      "unavailable-deletion-reregistered",
      "unavailable-deletion-delayed",
    ]) {
      expect(row(scenario), scenario).toMatchObject({ error: null, pngs: 9, watchCreates: 1 });
    }
    for (const scenario of ["unavailable-deletion-stuck", "unavailable-deletion-retained"]) {
      expect(row(scenario), scenario).toMatchObject({ pngs: 8, watchCreates: 0 });
      expect(row(scenario).error).toContain("did not finish deletion before runtime repair");
      expect(row(scenario).repairCommands.some(([command]) => command === "xcodebuild")).toBe(
        false,
      );
    }
    expect(row("unavailable-ambiguous")).toMatchObject({ pngs: 8, watchCreates: 0 });
    expect(row("unavailable-ambiguous").error).toContain(
      "expected at most one registered disk image, found 2",
    );
    expect(row("unavailable-ambiguous").repairCommands.some((args) => args[3] === "delete")).toBe(
      false,
    );
    expect(row("unavailable-download-failure")).toMatchObject({
      error: "watchOS download unavailable",
      pngs: 8,
      watchCreates: 0,
    });
    for (const scenario of ["unavailable-still-missing", "unavailable-create-failure"]) {
      expect(row(scenario).error).toContain("after one runtime repair");
      expect(row(scenario).pngs).toBe(8);
      expect(
        row(scenario).repairCommands.filter(([command]) => command === "xcodebuild"),
      ).toHaveLength(1);
    }
    expect(row("unavailable-local")).toMatchObject({
      pngs: 8,
      watchCreates: 0,
      repairCommands: [],
    });
    expect(row("unavailable-local").error).toContain("No available watchOS runtime");
    for (const scenario of ["inventory-failure", "inventory-invalid"]) {
      expect(row(scenario), scenario).toMatchObject({
        pngs: 8,
        watchCreates: 0,
        repairCommands: [],
      });
      expect(row(scenario).error).toContain(
        scenario === "inventory-failure"
          ? "Failed to list Watch simulator runtimes"
          : "Invalid JSON from simctl runtime list",
      );
    }
    for (const entry of rows) {
      expect(entry.owned, entry.scenario).toEqual([]);
    }
  });

  it("saves bounded startup and crash facts without raw log, path, or process arguments", () => {
    const source = `
require "json"
require "tmpdir"
require "fileutils"
require "time"
require ARGV.fetch(0)
class << Dir
  alias fixture_glob []
  def [](*patterns)
    patterns.first.start_with?(ENV.fetch("HOME")) ? fixture_glob(*patterns) : []
  end
end
Dir.mktmpdir("openclaw-screenshot-diagnostics-") do |root|
  ENV["HOME"] = root
  timestamp = Time.utc(2026, 1, 1)
  Time.define_singleton_method(:now) { timestamp }
  directory = File.join(root, "Library", "Logs", "DiagnosticReports")
  FileUtils.mkdir_p(directory)
  log = File.join(root, "capture.log")
  File.write(log, "PRIVATE-LOG-CONTENT\\ncom.apple.instruments.deviceservice.lockdown timed out\\noperation never finished bootstrapping -[XCTWaiter(StallHandling) handleStalledWait:]\\n")
  saved = nil
  diagnostics = ScreenshotDiagnostics.new { saved = JSON.generate(diagnostics.events) }
  error = nil
  begin
    diagnostics.measure("capture", device: "iPad Pro 13-inch", log_path: log) do
      report = File.join(directory, "runner.ips")
      File.write(report, JSON.generate({
        "procName" => "OpenClawUITests-Runner", "procPath" => "PRIVATE-PATH",
        "exception" => { "type" => "EXC_CRASH", "signal" => "SIGABRT", "codes" => "PRIVATE-CODES" },
        "termination" => { "namespace" => "SIGNAL", "code" => 6, "reason" => "PRIVATE-REASON" },
        "threads" => [{ "triggered" => true, "frames" => [
          { "symbol" => "-[XCTWaiter(StallHandling) handleStalledWait:]", "sourceFile" => "PRIVATE-PATH" },
          { "symbol" => "https://PRIVATE-URL/?token=value" }
        ] }]
      }))
      # Explicit mtimes keep the age filter independent of filesystem clock precision.
      File.utime(timestamp, timestamp, report)
      stale_report = File.join(directory, "stale.ips")
      FileUtils.cp(report, stale_report)
      File.utime(timestamp - 60, timestamp - 60, stale_report)
      raise "original capture failed"
    end
  rescue => failure
    error = failure.message
  end
  container = File.join(root, "container")
  FileUtils.mkdir_p(File.join(container, "tmp"))
  FileUtils.mkdir_p(File.join(root, "bin"))
  xcrun = File.join(root, "bin", "xcrun")
  File.write(xcrun, "#!/bin/sh\\nprintf '%s\\\\n' '#{container}'\\n")
  File.chmod(0700, xcrun)
  ENV["PATH"] = File.join(root, "bin") + File::PATH_SEPARATOR + ENV.fetch("PATH")
  trace = File.join(container, "tmp", "mermaid-renderer.log")
  File.write(trace, '{"event":"watchdog-expired","phase":"loading"}')
  retained = File.join(root, "retained.log")
  diagnostics.retain_mermaid_trace("owned-simulator", "fixture.app", retained)
  first_trace = JSON.parse(File.read(retained))
  File.write(trace, (File.read(trace) + "\\n") * 2000 + '{"event":"finished-timed-out"}')
  diagnostics.retain_mermaid_trace("owned-simulator", "fixture.app", retained)
  tail = File.readlines(retained).map { |line| JSON.parse(line) }
  File.write(xcrun, "#!/bin/sh\\nexit 1\\n")
  unavailable = File.join(root, "unavailable.log")
  diagnostics.retain_mermaid_trace("owned-simulator", "fixture.app", unavailable)
  puts JSON.generate({ events: JSON.parse(saved), error: error, trace: first_trace,
    tailOutcome: tail.last, boundedTrace: File.size(retained) <= 65536,
    unavailableTrace: File.exist?(unavailable) })
end
`;
    const helper = path.join(path.dirname(fastfilePath), "screenshot_diagnostics.rb");
    const result = spawnSync("ruby", ["-e", source, helper], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain("PRIVATE-");
    expect(JSON.parse(result.stdout)).toMatchObject({
      error: "original capture failed",
      trace: { event: "watchdog-expired", phase: "loading" },
      tailOutcome: { event: "finished-timed-out" },
      boundedTrace: true,
      unavailableTrace: false,
      events: [
        {
          phase: "capture",
          outcome: "failed",
          startup: {
            testCaseStarts: 0,
            instrumentsConnectionTimeout: true,
            runnerBootstrapFailure: true,
            stalledWait: true,
          },
          crashes: [
            {
              process: "OpenClawUITests-Runner",
              exception: { type: "EXC_CRASH", signal: "SIGABRT" },
              termination: { namespace: "SIGNAL", code: 6 },
              triggeredThreadFrames: [{ symbol: "-[XCTWaiter(StallHandling) handleStalledWait:]" }],
            },
          ],
        },
      ],
    });
  });

  it("captures all screenshot families once without changing runner authorization", () => {
    const workflow = readFileSync(ciWorkflowPath, "utf8");
    const iosJobStart = workflow.indexOf("\n  ios-build:\n");
    const iosJobEnd = workflow.indexOf("\n  ios-screenshot-capture:\n", iosJobStart);
    const iosJob = workflow.slice(iosJobStart, iosJobEnd);
    const captureJobStart = iosJobEnd;
    const captureJobEnd = workflow.indexOf("\n  ios-screenshot-evidence:\n", captureJobStart);
    const captureJob = workflow.slice(captureJobStart, captureJobEnd);
    const reducerJobStart = captureJobEnd;
    const reducerJobEnd = workflow.indexOf("\n  android:\n", reducerJobStart);
    const reducerJob = workflow.slice(reducerJobStart, reducerJobEnd);

    expect(workflow).toContain('IOS_SCREENSHOT_NODE_VERSION: "24.24.0"');
    expect(workflow).toContain('IOS_SCREENSHOT_XCODE_VERSION: "Xcode 27.1 Build version 27A9275"');
    expect(iosJob).toContain("timeout-minutes: 150");
    expect(iosJob).not.toContain("Capture iOS release screenshots");
    expect(captureJob).toContain("needs: [preflight]");
    expect(captureJob).not.toContain("strategy:");
    expect(captureJob).not.toContain("OPENCLAW_SNAPSHOT_DEVICE_FAMILY");
    expect(captureJob).not.toContain("OPENCLAW_SNAPSHOT_SKIP_WATCH");
    expect(captureJob).not.toContain("run_ios_fastlane ios watch_screenshot");
    expect(captureJob).toContain("pnpm ios:screenshots");
    expect(captureJob).toContain("id: package_screenshot_evidence");
    expect(captureJob).not.toContain("--family");
    expect(
      captureJob.match(/node \.ci-harness\/scripts\/ios-screenshot-evidence\.mjs/g),
    ).toHaveLength(1);
    expect(captureJob).not.toContain("node scripts/ios-screenshot-evidence.mjs");
    expect(captureJob).toContain("steps.package_screenshot_evidence.outcome == 'failure'");
    expect(captureJob).toContain("steps.device_screenshots.outcome == 'failure'");
    expect(captureJob).toContain("apps/ios/build/SnapshotTestResults/capture-attempts.json");
    expect(captureJob).not.toContain("IOS_SCREENSHOT_FASTLANE_VERSION");
    expect(captureJob).toContain("IOS_SCREENSHOT_NODE_VERSION");
    expect(captureJob).toContain("IOS_SCREENSHOT_XCODE_VERSION");
    expect(captureJob).toContain(
      "::error title=iOS screenshot Xcode mismatch::Expected %s, found %s",
    );
    expect(captureJob).not.toContain(
      'test "$fastlane_version" = "$IOS_SCREENSHOT_FASTLANE_VERSION"',
    );
    expect(captureJob).toContain("node-version: ${{ env.IOS_SCREENSHOT_NODE_VERSION }}");
    expect(captureJob).not.toMatch(/SnapshotDerivedData\/(?!SourcePackages)/);
    expect(captureJob.match(/contents: read/g)).toHaveLength(1);
    expect(reducerJob).toContain("needs: [preflight, ios-screenshot-capture]");
    expect(reducerJob).not.toContain("merge-multiple:");
    expect(reducerJob).toContain("Setup screenshot evidence Node");
    expect(reducerJob).toContain("id: reduce_screenshot_evidence");
    expect(reducerJob).toContain("node .ci-harness/scripts/ios-screenshot-evidence.mjs reduce");
    expect(reducerJob).not.toContain("node scripts/ios-screenshot-evidence.mjs");
    expect(reducerJob).toContain('--workflow-sha "$WORKFLOW_SHA"');
    expect(reducerJob).toContain('--run-id "$RUN_ID"');
    expect(reducerJob).toContain('--run-attempt "$RUN_ATTEMPT"');
    expect(reducerJob).toContain('--xcode-version "$IOS_SCREENSHOT_XCODE_VERSION"');
    expect(reducerJob).toContain('--fastlane-version "$IOS_SCREENSHOT_FASTLANE_VERSION"');
    expect(reducerJob).toContain('--node-version "$(node --version)"');
    expect(reducerJob).toContain("steps.reduce_screenshot_evidence.outcome == 'failure'");
    expect(reducerJob).toContain("apps/ios/build/ScreenshotEvidenceInputs/**/xcresults/*.xcresult");
    expect(reducerJob).toContain(
      "name: ios-release-screenshots-${{ needs.preflight.outputs.checkout_revision }}",
    );
    expect(reducerJob).toContain("apps/ios/build/ScreenshotEvidence/manifest.json");
    expect(reducerJob).not.toContain("SnapshotDerivedData");
  });

  it("preserves caller-pinned Swift tools in archive build PATH", () => {
    const fastfile = readFastfile();
    const pathBuilder = functionBody(fastfile, "xcodebuild_shell_join");
    const callerPath = 'ENV.fetch("PATH", "").split(File::PATH_SEPARATOR)';

    expect(pathBuilder).toContain(callerPath);
    expect(pathBuilder).toContain(".reject(&:empty?).uniq.join(File::PATH_SEPARATOR)");
    expect(pathBuilder).toContain(
      "system_tools_first ? [*system_path, *caller_path] : [*caller_path, *system_path]",
    );
  });

  it("applies optional compiler storage only to the clean archive and retains Apple's export tools", () => {
    const source = readFastfile();
    const script = String.raw`
require "json"
require "tmpdir"
require "fileutils"
require "shellwords"
${["env_present?", "shell_join", "xcodebuild_shell_join", "build_app_store_release"].map((name) => functionDefinition(source, name)).join("\n")}
def ios_root; $root; end
def mark_ios_resource_phase(*); end
def verify_apple_release_source!(*); end
def write_app_store_export_options(file); File.write(file, "options"); end
def validate_app_store_ipa!(*, **); end
def sh(command)
  $commands << Shellwords.split(command)
  if $commands.length == 2
    File.write(File.join(ios_root, "build/app-store/OpenClaw-2026.7.2.ipa"), "signed export")
  end
end
Dir.mktmpdir("ios-archive-cache-") do |root|
  $root = root
  rows = [nil, File.join(root, "cache with spaces")].map do |cache|
    cache.nil? ? ENV.delete("OPENCLAW_IOS_COMPILATION_CACHE_DIR") : ENV["OPENCLAW_IOS_COMPILATION_CACHE_DIR"] = cache
    $commands = []
    build_app_store_release(version: "2026.7.2", git_commit: "source", build_timestamp: "timestamp", build_number: "3", short_version: "2026.7.21")
    { cache: cache, commands: $commands }
  end
  puts JSON.generate(rows)
end
`;
    const result = spawnSync("ruby", ["-e", script], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    const rows = JSON.parse(result.stdout) as { cache: string | null; commands: string[][] }[];
    for (const { cache, commands } of rows) {
      const [archive, exported] = commands;
      assert(commands.length === 2 && archive && exported, "Expected one archive and one export");
      expect(archive.slice(-2)).toEqual(["clean", "archive"]);
      expect(archive).toContain("Release");
      const cacheArguments = archive.filter((part) => part.startsWith("COMPILATION_CACHE_"));
      expect(cacheArguments).toEqual(
        cache
          ? [
              "COMPILATION_CACHE_ENABLE_CACHING=YES",
              "COMPILATION_CACHE_ENABLE_DIAGNOSTIC_REMARKS=YES",
              `COMPILATION_CACHE_CAS_PATH=${cache}`,
            ]
          : [],
      );
      expect(exported).toContain("-exportArchive");
      expect(exported.some((part) => part.startsWith("COMPILATION_CACHE_"))).toBe(false);
      expect(exported[1]).toMatch(/^PATH=\/usr\/bin:\/bin:\/usr\/sbin:\/sbin:/u);
    }
  });

  it("requires clean matching source before preparing and building release artifacts", () => {
    const fastfile = readFastfile();
    const verifier = functionBody(fastfile, "verify_apple_release_source!");
    const provenance = functionBody(fastfile, "pin_release_build_provenance!");
    const builder = functionBody(fastfile, "build_app_store_release");

    expect(verifier).toContain('"apple-release-source-check.sh"');
    expect(verifier).toContain('"--root"');
    expect(verifier).toContain('"--expected-commit"');
    expect(provenance).toContain("verify_apple_release_source!(normalized_commit)");
    expect(provenance).not.toContain('ENV["GITHUB_SHA"]');
    expect(builder).toContain("verify_apple_release_source!(context[:git_commit])");
    expect(builder.indexOf("verify_apple_release_source!")).toBeLessThan(
      builder.indexOf("FileUtils.mkdir_p(output_directory)"),
    );
  });

  it("normalizes Watch screenshots as opaque RGB PNGs for App Store upload", () => {
    const fastfile = readFastfile();

    expect(fastfile).toContain("def normalize_watch_screenshot_status_bar(path)");
    expect(fastfile).toContain("CGImageAlphaInfo.noneSkipLast.rawValue");
    expect(fastfile).toContain("CGImageDestinationCreateWithURL");
    expect(fastfile).toContain("operation: .sourceOver");
  });
});

import com.android.build.api.artifact.SingleArtifact
import com.android.build.api.variant.ApplicationAndroidComponentsExtension
import java.util.Properties

plugins {
  alias(libs.plugins.android.application) apply false
  alias(libs.plugins.android.library) apply false
  alias(libs.plugins.android.test) apply false
  alias(libs.plugins.ktlint) apply false
  alias(libs.plugins.kotlin.compose) apply false
  alias(libs.plugins.kotlin.serialization) apply false
}

// Resolve local defaults once; release callers supply all three Gradle properties.
extra.set(
  "openClawAndroidVersionDefaults",
  providers.exec {
    workingDir(rootDir.resolve("../.."))
    commandLine("node", "--import", "./scripts/tsx.mjs", "scripts/android-version.ts", "--for-build", "--shell")
  }.standardOutput.asText.map { text -> Properties().apply { text.reader().use(::load) } },
)

subprojects {
  plugins.withId("com.android.application") {
    extensions.configure<ApplicationAndroidComponentsExtension> {
      onVariants(selector().withBuildType("release")) { variant ->
        val formFactor =
          when {
            project.path == ":wear" -> "wear"
            project.path == ":app" && variant.productFlavors.any { it.second == "play" } -> "phone"
            else -> null
          }
        if (formFactor != null) {
          val variantName = variant.name.replaceFirstChar { it.uppercaseChar() }
          val mergedManifest = variant.artifacts.get(SingleArtifact.MERGED_MANIFEST)
          val validator = rootProject.file("scripts/validate-store-manifest.py")
          val validateManifest = tasks.register<Exec>("validate${variantName}StoreManifest") {
            // The artifact provider carries the manifest producer dependency, including library merges.
            inputs.file(mergedManifest)
            inputs.file(validator)
            inputs.property("formFactor", formFactor)
            doFirst {
              commandLine(
                "python3",
                validator,
                "--form-factor",
                formFactor,
                "--manifest",
                mergedManifest.get().asFile,
              )
            }
          }
          // Every archive caller, including Fastlane, must pass before handing an AAB to upload.
          tasks.matching { it.name == "bundle$variantName" }.configureEach {
            dependsOn(validateManifest)
          }
        }
      }
    }
    tasks.withType<Test>().configureEach {
      // Robolectric retains SDK/resource sandboxes across the full suite; the Gradle daemon
      // heap does not apply to these forked workers. Keep their budget explicit and bounded.
      maxHeapSize = "1g"
      val boatTestRunner = System.getenv("BOAT_TEST_RUNNER") == "true"
      if (project.path == ":app" && (System.getenv("CI_RUNNER_BACKEND") == "blacksmith" || boatTestRunner)) {
        // Separate JVMs keep Robolectric sandboxes isolated while other classes await sockets.
        // Bound Boat test workers without constraining the Gradle build JVM.
        val processors = Runtime.getRuntime().availableProcessors().let {
          if (boatTestRunner) minOf(2, it) else it
        }
        maxParallelForks = minOf(4, processors)
        // Give each JVM its CPU share instead of sizing every GC and worker pool for the whole runner.
        jvmArgs("-XX:ActiveProcessorCount=${maxOf(1, processors / maxParallelForks)}")
      }
      // Robolectric 4.17 uses SharedSecrets to initialize SDK 37 file descriptors.
      jvmArgs("--add-opens=java.base/jdk.internal.access=ALL-UNNAMED")
    }
  }
}

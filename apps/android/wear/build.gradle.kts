import java.util.Properties

plugins {
  alias(libs.plugins.android.application)
  alias(libs.plugins.ktlint)
  alias(libs.plugins.kotlin.compose)
  alias(libs.plugins.kotlin.serialization)
}

abstract class GenerateWearI18n : Exec() {
  @get:OutputDirectory
  abstract val resourceDirectory: DirectoryProperty
}

val generateWearI18n =
  tasks.register<GenerateWearI18n>("generateWearI18n") {
    val repositoryRoot = rootProject.projectDir.resolve("../..").canonicalFile
    inputs
      .files(
        fileTree(repositoryRoot) {
          include(
            "scripts/android-app-i18n.ts",
            "scripts/native-i18n-inventory.ts",
            "scripts/native-i18n-locales.ts",
            "scripts/lib/canonical-json.mjs",
            "scripts/lib/direct-run.mjs",
            "packages/normalization-core/src/expect.ts",
            "apps/.i18n/native-source.json",
            "apps/.i18n/native/*.json",
            "apps/android/wear/src/main/res/values*/strings.xml",
          )
        },
      ).withPathSensitivity(PathSensitivity.RELATIVE)
    resourceDirectory.set(layout.projectDirectory.dir("build/generated/native-i18n/res"))
    workingDir(repositoryRoot)
    commandLine("node", "scripts/android-app-i18n.ts", "generate-wear")
  }

val openClawAndroidVersionDefaults = rootProject.extra["openClawAndroidVersionDefaults"] as Provider<Properties>

fun requireOpenClawAndroidVersionProperty(name: String): String =
  (providers.gradleProperty(name).orNull ?: openClawAndroidVersionDefaults.get().getProperty(name))?.trim()?.takeIf { it.isNotEmpty() }
    ?: error("Missing $name from Android runtime version metadata.")

fun parseOpenClawAndroidVersionCode(
  name: String,
  value: String,
): Int {
  val code = value.trim().toIntOrNull()
  check(code != null && code in 1..2_100_000_000) {
    "$name must be a positive integer no greater than 2100000000."
  }
  return code
}

val openClawAndroidPhoneVersionCode =
  parseOpenClawAndroidVersionCode("OPENCLAW_ANDROID_VERSION_CODE", requireOpenClawAndroidVersionProperty("OPENCLAW_ANDROID_VERSION_CODE"))
val explicitOpenClawAndroidWearVersionCode =
  providers.gradleProperty("OPENCLAW_ANDROID_WEAR_VERSION_CODE").orNull
    ?: if (!providers.gradleProperty("OPENCLAW_ANDROID_VERSION_CODE").isPresent) {
      openClawAndroidVersionDefaults.get().getProperty("OPENCLAW_ANDROID_WEAR_VERSION_CODE")
    } else {
      null
    }
val openClawAndroidWearVersionCode =
  if (explicitOpenClawAndroidWearVersionCode != null) {
    parseOpenClawAndroidVersionCode("OPENCLAW_ANDROID_WEAR_VERSION_CODE", explicitOpenClawAndroidWearVersionCode)
  } else {
    check(openClawAndroidPhoneVersionCode % 100 in 1..49) {
      "Android local build number must be 01 through 49; Wear reserves 51 through 99."
    }
    parseOpenClawAndroidVersionCode("OPENCLAW_ANDROID_WEAR_VERSION_CODE", (openClawAndroidPhoneVersionCode + 50).toString())
  }
check(openClawAndroidWearVersionCode > openClawAndroidPhoneVersionCode) {
  "Wear versionCode must be greater than the phone versionCode."
}

// Data Layer delivery requires the phone and watch packages to share one certificate.
evaluationDependsOn(":app")
val phoneReleaseSigning =
  project(":app")
    .extensions
    .getByType<com.android.build.api.dsl.ApplicationExtension>()
    .signingConfigs
    .findByName("release")

android {
  sourceSets
    .getByName("androidTest")
    .kotlin.directories
    .add(rootProject.file("release-validation/src/main/java").path)

  namespace = "ai.openclaw.wear"
  compileSdk = 37

  defaultConfig {
    // Data Layer traffic is scoped to matching package names and signatures.
    applicationId = "ai.openclaw.app"
    minSdk = 31
    targetSdk = 36
    testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    versionCode = openClawAndroidWearVersionCode
    versionName = requireOpenClawAndroidVersionProperty("OPENCLAW_ANDROID_VERSION_NAME")
  }

  buildTypes {
    debug {
      applicationIdSuffix = ".debug"
      versionNameSuffix = "-debug"
    }
    release {
      if (phoneReleaseSigning != null) {
        signingConfig = phoneReleaseSigning
      }
      isMinifyEnabled = true
      isShrinkResources = true
      proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
    }
  }

  buildFeatures {
    compose = true
  }

  testOptions {
    unitTests.isIncludeAndroidResources = true
  }

  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
  }

  packaging {
    resources {
      excludes += "/META-INF/{AL2.0,LGPL2.1}"
    }
  }

  lint {
    lintConfig = rootProject.file("app/lint.xml")
    checkGeneratedSources = true
    warningsAsErrors = true
  }
}

androidComponents {
  onVariants { variant ->
    variant.sources.res?.addGeneratedSourceDirectory(generateWearI18n, GenerateWearI18n::resourceDirectory)
  }
  onVariants(selector().withBuildType("release")) { variant ->
    variant.lifecycleTasks.registerPreBuild(":app:validateOpenClawReleaseSigning")
  }
}

kotlin {
  compilerOptions {
    jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
    allWarningsAsErrors.set(true)
  }
}

ktlint {
  version.set(libs.versions.ktlint.cli)
  android.set(true)
  ignoreFailures.set(false)
  filter {
    exclude("**/build/**")
  }
}

dependencies {
  val composeBom = platform(libs.androidx.compose.bom)
  implementation(composeBom)

  implementation(project(":wear-shared"))
  implementation(libs.androidx.activity.compose)
  implementation(libs.androidx.core.ktx)
  implementation(libs.androidx.core.splashscreen)
  implementation(libs.androidx.lifecycle.runtime.ktx)
  implementation(libs.androidx.lifecycle.viewmodel.ktx)
  implementation(libs.androidx.compose.ui)
  implementation(libs.androidx.compose.ui.tooling.preview)
  implementation(libs.androidx.wear.compose.foundation)
  implementation(libs.androidx.wear.compose.material3)
  implementation(libs.androidx.wear.input)
  implementation(libs.androidx.wear.tiles)
  implementation(libs.androidx.wear.protolayout)
  implementation(libs.androidx.wear.protolayout.material)
  implementation(libs.kotlinx.coroutines.android)
  implementation(libs.kotlinx.serialization.json)
  implementation(libs.play.services.wearable)

  debugImplementation(libs.androidx.compose.ui.tooling)

  testImplementation(libs.junit)
  testImplementation(libs.kotlinx.coroutines.test)
  testImplementation(libs.robolectric)
  testImplementation(libs.androidx.compose.ui.test.junit4)

  androidTestImplementation(libs.androidx.test.ext.junit)
  androidTestImplementation(libs.androidx.test.runner)
  androidTestImplementation(libs.androidx.uiautomator)
}

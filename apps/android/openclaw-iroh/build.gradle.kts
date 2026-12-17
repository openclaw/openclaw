plugins {
  alias(libs.plugins.android.library)
}

val nativeDirectory = rootProject.layout.projectDirectory.dir("../../crates/openclaw-iroh-ffi")

android {
  namespace = "ai.openclaw.iroh"
  compileSdk = 37

  defaultConfig {
    minSdk = 31
  }

  sourceSets.getByName("main") {
    kotlin.directories.add(nativeDirectory.dir("generated").asFile.path)
    kotlin.directories.add(nativeDirectory.dir("android").asFile.path)
  }

  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
  }
}

kotlin {
  compilerOptions {
    jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
    allWarningsAsErrors.set(false)
  }
}

dependencies {
  implementation(libs.kotlinx.coroutines.android)
  implementation("${libs.jna.get()}@aar")
}

// Vibe Messenger for Android. Built by scripts/build-apk.sh (npm run apk), which passes the version and URL.
import java.io.File

plugins {
    id("com.android.application")
    id("com.google.gms.google-services") // reads app/google-services.json (your Firebase project)
}

val keyDir = File(System.getProperty("user.home"), ".local/share/vibe-messenger")

android {
    namespace = "app.vibechat.messenger"
    compileSdk = 36

    defaultConfig {
        applicationId = "app.vibechat.messenger"
        minSdk = 26
        targetSdk = 36
        versionCode = (findProperty("vibeVersionCode") as String?)?.toInt() ?: 1
        versionName = (findProperty("vibeVersionName") as String?) ?: "dev"
        resValue("string", "start_url", (findProperty("vibeAppUrl") as String?) ?: "https://vibe-messenger.vibechat-app.workers.dev")
    }

    buildFeatures {
        resValues = true
        buildConfig = false
    }

    // The same key as before, so phones can install updates over the old app.
    signingConfigs {
        create("release") {
            storeFile = File(keyDir, "apk-signing.keystore")
            val password = File(keyDir, "apk-signing.password").takeIf { it.exists() }?.readText()?.trim() ?: ""
            storePassword = password
            keyAlias = "vibe"
            keyPassword = password
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName("release")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    implementation(platform("com.google.firebase:firebase-bom:35.2.0"))
    implementation("com.google.firebase:firebase-messaging")
}

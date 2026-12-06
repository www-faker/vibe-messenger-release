#!/usr/bin/env bash
# npm run apk → builds dist/VibeMessenger.apk (the Android app, with notifications).
# Uses Gradle in ~/.local/gradle, the Android SDK in ~/.local/android-sdk and JDK 21 in ~/.local/jdk-21.
# Needs android/app/google-services.json (from your Firebase project, see README "Notifications").
# The app opens APP_URL (default: the permanent link). Signing key: ~/.local/share/vibe-messenger/ (keep it!
# Android only installs updates signed with the same key).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export ANDROID_HOME="${ANDROID_HOME:-$HOME/.local/android-sdk}"
export JAVA_HOME="${APK_JAVA_HOME:-$HOME/.local/jdk-21}"
export PATH="$JAVA_HOME/bin:$PATH"
GRADLE="${GRADLE:-$(ls -d "$HOME"/.local/gradle/gradle-*/bin/gradle 2>/dev/null | sort -V | tail -1)}"
# STAGE=1 (npm run apk:stage) builds "Vibe Stage": a separate test app that opens the stage link (STAGE_LINK_URL in .env).
STAGE="${STAGE:-}"
if [ -n "$STAGE" ]; then
  [ -f "$ROOT/.env" ] && STAGE_LINK_URL="${STAGE_LINK_URL:-$(grep -E '^STAGE_LINK_URL=' "$ROOT/.env" | cut -d= -f2- || true)}"
  [ -n "${STAGE_LINK_URL:-}" ] || { echo "✗ STAGE_LINK_URL is missing in .env (the stage permanent link)"; exit 1; }
  APP_URL="$STAGE_LINK_URL"; OUT_APK="VibeStage.apk"; OUT_VERSION="stage-version.json"; SUFFIX="-stage"
else
  APP_URL="${APP_URL:-https://vibe-messenger.vibechat-app.workers.dev}"; OUT_APK="VibeMessenger.apk"; OUT_VERSION="app-version.json"; SUFFIX=""
fi
KEYDIR="$HOME/.local/share/vibe-messenger"
KEYSTORE="$KEYDIR/apk-signing.keystore"
KEYPASS="$KEYDIR/apk-signing.password"

[ -d "$ANDROID_HOME/platforms" ] || { echo "✗ Android SDK not found in $ANDROID_HOME"; exit 1; }
[ -x "$JAVA_HOME/bin/javac" ] || { echo "✗ JDK 21 not found in $JAVA_HOME"; exit 1; }
[ -n "$GRADLE" ] && [ -x "$GRADLE" ] || { echo "✗ Gradle not found in ~/.local/gradle"; exit 1; }
[ -f "$ROOT/android/app/google-services.json" ] || {
  echo "✗ android/app/google-services.json is missing (download it from your Firebase project → Project settings → Android app)"; exit 1; }

if [ ! -f "$KEYSTORE" ]; then
  echo "→ First build: making your signing key in $KEYDIR (back it up!)"
  mkdir -p "$KEYDIR" && chmod 700 "$KEYDIR"
  (umask 077; head -c 32 /dev/urandom | base64 | tr -d '/+=' > "$KEYPASS")
  keytool -genkeypair -keystore "$KEYSTORE" -storepass:file "$KEYPASS" -keypass:file "$KEYPASS" -alias vibe \
    -keyalg RSA -keysize 4096 -validity 10000 -dname "CN=Vibe Messenger" >/dev/null 2>&1
  chmod 600 "$KEYSTORE"
fi

VERSION_NAME="$(node -p "require('$ROOT/package.json').version")$SUFFIX-$(git -C "$ROOT" rev-parse --short HEAD)"
VERSION_CODE="$(git -C "$ROOT" rev-list --count HEAD)"
echo "→ Building with Gradle… (app opens $APP_URL; the first build downloads ~1 GB once)"
echo "sdk.dir=$ANDROID_HOME" > "$ROOT/android/local.properties"
(cd "$ROOT/android" && "$GRADLE" --quiet --console=plain assembleRelease \
  -PvibeVersionCode="$VERSION_CODE" -PvibeVersionName="$VERSION_NAME" -PvibeAppUrl="$APP_URL" -PvibeStage="${STAGE:+true}")

mkdir -p "$ROOT/dist"
cp "$ROOT/android/app/build/outputs/apk/release/app-release.apk" "$ROOT/dist/$OUT_APK"
BT="$(ls -d "$ANDROID_HOME"/build-tools/* | sort -V | tail -1)"
"$BT/apksigner" verify "$ROOT/dist/$OUT_APK"
# The server tells older apps "a new version came out" by comparing with this.
printf '{"versionCode":%s,"versionName":"%s","builtAt":%s}\n' "$VERSION_CODE" "$VERSION_NAME" "$(date +%s)000" > "$ROOT/dist/$OUT_VERSION"
echo "✓ Built dist/$OUT_APK ($(du -h "$ROOT/dist/$OUT_APK" | cut -f1), version $VERSION_NAME)"

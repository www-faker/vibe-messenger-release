#!/usr/bin/env bash
# npm run apk → builds dist/VibeMessenger.apk (the Android app).
# No Android Studio or Gradle needed: uses the Android SDK in ~/.local/android-sdk and JDK 21 in ~/.local/jdk-21.
# The app opens APP_URL (default: the permanent link). Signing key: ~/.local/share/vibe-messenger/ (keep it!
# Android only installs updates signed with the same key).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SDK="${ANDROID_HOME:-$HOME/.local/android-sdk}"
export JAVA_HOME="${APK_JAVA_HOME:-$HOME/.local/jdk-21}"
export PATH="$JAVA_HOME/bin:$PATH"
APP_URL="${APP_URL:-https://vibe-messenger.vibechat-app.workers.dev}"
KEYDIR="$HOME/.local/share/vibe-messenger"
KEYSTORE="$KEYDIR/apk-signing.keystore"
KEYPASS="$KEYDIR/apk-signing.password"

[ -d "$SDK/build-tools" ] || { echo "✗ Android SDK not found in $SDK"; exit 1; }
[ -x "$JAVA_HOME/bin/javac" ] || { echo "✗ JDK 21 not found in $JAVA_HOME"; exit 1; }
BT="$(ls -d "$SDK"/build-tools/* | sort -V | tail -1)"
PLATFORM="$(ls -d "$SDK"/platforms/android-* | sort -V | tail -1)"
ANDROID_JAR="$PLATFORM/android.jar"
TARGET="${PLATFORM##*-}"

VERSION_NAME="$(node -p "require('$ROOT/package.json').version")-$(git -C "$ROOT" rev-parse --short HEAD)"
VERSION_CODE="$(git -C "$ROOT" rev-list --count HEAD)"
B="$ROOT/android/build"
rm -rf "$B" && mkdir -p "$B"/{compiled,gen,classes,dex} "$ROOT/dist"

echo "→ Resources… (app opens $APP_URL)"
cp -r "$ROOT/android/res" "$B/res"
cat > "$B/res/values/config.xml" <<XML
<?xml version="1.0" encoding="utf-8"?>
<resources><string name="start_url" translatable="false">$APP_URL</string></resources>
XML
"$BT/aapt2" compile --dir "$B/res" -o "$B/compiled/res.zip"
"$BT/aapt2" link -o "$B/base.apk" -I "$ANDROID_JAR" --manifest "$ROOT/android/AndroidManifest.xml" \
  --java "$B/gen" --min-sdk-version 26 --target-sdk-version "$TARGET" \
  --version-code "$VERSION_CODE" --version-name "$VERSION_NAME" "$B/compiled/res.zip"

echo "→ Code…"
mapfile -t SOURCES < <(find "$ROOT/android/src" "$B/gen" -name '*.java')
javac -nowarn --release 11 -encoding UTF-8 -classpath "$ANDROID_JAR" -d "$B/classes" "${SOURCES[@]}"
mapfile -t CLASSES < <(find "$B/classes" -name '*.class')
"$BT/d8" --release --min-api 26 --lib "$ANDROID_JAR" --output "$B/dex" "${CLASSES[@]}"

echo "→ Packing and signing…"
cp "$B/base.apk" "$B/unsigned.apk"
python3 -c 'import sys,zipfile; zipfile.ZipFile(sys.argv[1],"a",zipfile.ZIP_DEFLATED).write(sys.argv[2],"classes.dex")' "$B/unsigned.apk" "$B/dex/classes.dex"
"$BT/zipalign" -f -p 4 "$B/unsigned.apk" "$B/aligned.apk"
if [ ! -f "$KEYSTORE" ]; then
  echo "→ First build: making your signing key in $KEYDIR (back it up!)"
  mkdir -p "$KEYDIR" && chmod 700 "$KEYDIR"
  (umask 077; head -c 32 /dev/urandom | base64 | tr -d '/+=' > "$KEYPASS")
  keytool -genkeypair -keystore "$KEYSTORE" -storepass:file "$KEYPASS" -keypass:file "$KEYPASS" -alias vibe \
    -keyalg RSA -keysize 4096 -validity 10000 -dname "CN=Vibe Messenger" >/dev/null 2>&1
  chmod 600 "$KEYSTORE"
fi
"$BT/apksigner" sign --ks "$KEYSTORE" --ks-pass "file:$KEYPASS" --ks-key-alias vibe \
  --out "$ROOT/dist/VibeMessenger.apk" "$B/aligned.apk"
"$BT/apksigner" verify "$ROOT/dist/VibeMessenger.apk"
rm -f "$ROOT/dist/VibeMessenger.apk.idsig"
echo "✓ Built dist/VibeMessenger.apk ($(du -h "$ROOT/dist/VibeMessenger.apk" | cut -f1), version $VERSION_NAME)"

#!/bin/bash
# Builds MiuDesk, signs it with a fixed identity and runs it as a LaunchAgent.
# No sudo. Safe to run again after changing MiuDesk.swift: the signing identity stays the
# same, so the Screen Recording and Accessibility grants given to MiuDesk survive a rebuild.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
MIU_HOME="${MIU_DESK_HOME:-$HOME/.miu-desk}"
APP="$HOME/Applications/MiuDesk.app"
BIN="$APP/Contents/MacOS/MiuDesk"
LABEL=org.miu.desk
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
KC="$MIU_HOME/secrets/desk-signing.keychain-db"
PWFILE="$MIU_HOME/secrets/desk-signing.pw"
CN="Miu Desk Signing"

command -v swiftc >/dev/null || { echo "swiftc not found: install the Xcode command line tools (xcode-select --install)"; exit 1; }
mkdir -p "$MIU_HOME/secrets" "$MIU_HOME/run" "$MIU_HOME/logs" "$APP/Contents/MacOS"
chmod 700 "$MIU_HOME/secrets"

# A signing identity of our own, in a keychain of its own. macOS ties the privacy grants to the
# code signature; an unsigned or ad-hoc signed binary would lose them on every rebuild.
if [ ! -f "$KC" ]; then
  T="$(mktemp -d)"
  PW="$(/usr/bin/openssl rand -hex 16)"
  ( umask 077; printf '%s' "$PW" > "$PWFILE" )
  printf '[req]\ndistinguished_name=dn\nx509_extensions=v3\nprompt=no\n[dn]\nCN=%s\n[v3]\nbasicConstraints=critical,CA:false\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=critical,codeSigning\n' "$CN" > "$T/c.cnf"
  /usr/bin/openssl req -x509 -newkey rsa:2048 -nodes -days 7300 -config "$T/c.cnf" -keyout "$T/k.pem" -out "$T/c.pem" 2>/dev/null
  /usr/bin/openssl pkcs12 -export -inkey "$T/k.pem" -in "$T/c.pem" -out "$T/id.p12" -passout "pass:$PW" -name "$CN"
  security create-keychain -p "$PW" "$KC"
  chmod 600 "$KC"
  security set-keychain-settings "$KC"                      # no auto-lock
  security unlock-keychain -p "$PW" "$KC"
  security import "$T/id.p12" -k "$KC" -P "$PW" -T /usr/bin/codesign >/dev/null
  security set-key-partition-list -S apple-tool:,apple: -s -k "$PW" "$KC" >/dev/null
  rm -rf "$T"
fi
chmod 600 "$KC"
security unlock-keychain -p "$(cat "$PWFILE")" "$KC"
# codesign only finds identities in keychains on the user's search list.
CURRENT="$(security list-keychains -d user | tr -d '"' | xargs)"
case " $CURRENT " in *" $KC "*) ;; *) security list-keychains -d user -s $CURRENT "$KC" ;; esac
IDENTITY="$(security find-identity -p codesigning "$KC" | awk -v cn="$CN" '$0 ~ cn {print $2; exit}')"
[ -n "$IDENTITY" ] || { echo "signing identity not found in $KC"; exit 1; }

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true

swiftc -O -swift-version 5 "$HERE/MiuDesk.swift" -o "$BIN"
cat > "$APP/Contents/Info.plist" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>$LABEL</string>
  <key>CFBundleName</key><string>MiuDesk</string>
  <key>CFBundleExecutable</key><string>MiuDesk</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>0.1</string>
  <key>LSUIElement</key><true/>
</dict></plist>
PL
codesign --force -s "$IDENTITY" -i "$LABEL" "$APP"
codesign -dr - "$APP" 2>&1 | tail -1

cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$BIN</string><string>$MIU_HOME/run/desk.sock</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Interactive</string>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>StandardOutPath</key><string>$MIU_HOME/logs/desk.log</string>
  <key>StandardErrorPath</key><string>$MIU_HOME/logs/desk.log</string>
</dict></plist>
PL
launchctl bootstrap "gui/$(id -u)" "$PLIST"
sleep 2
echo "installed: $APP"
echo "next: System Settings > Privacy & Security > turn MiuDesk on under Accessibility and under Screen & System Audio Recording"

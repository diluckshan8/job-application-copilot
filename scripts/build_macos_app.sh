#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
SRC="${ROOT_DIR}/macos/JobCopilotMenuApp.swift"
APP_DIR="${ROOT_DIR}/JobCopilot.app"
CONTENTS_DIR="${APP_DIR}/Contents"
MACOS_DIR="${CONTENTS_DIR}/MacOS"

if ! command -v swiftc >/dev/null 2>&1; then
  echo "WARNING: swiftc not found; skipping JobCopilot.app build."
  exit 0
fi

echo "==> Building JobCopilot.app..."
rm -rf "${APP_DIR}"
mkdir -p "${MACOS_DIR}"

swiftc -O "${SRC}" -o "${MACOS_DIR}/JobCopilot" -framework AppKit -framework Foundation

cat > "${CONTENTS_DIR}/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>JobCopilot</string>
  <key>CFBundleDisplayName</key>
  <string>Job Application Copilot</string>
  <key>CFBundleIdentifier</key>
  <string>com.jobcopilot.menubar</string>
  <key>CFBundleVersion</key>
  <string>1.0.0</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0.0</string>
  <key>CFBundleExecutable</key>
  <string>JobCopilot</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>LSUIElement</key>
  <true/>
  <key>JobCopilotRootDir</key>
  <string>${ROOT_DIR}</string>
</dict>
</plist>
EOF

chmod +x "${MACOS_DIR}/JobCopilot"
codesign --force --deep --sign - "${APP_DIR}"
echo "==> Built and signed: ${APP_DIR}"

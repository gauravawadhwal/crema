#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
HOMEBREW_NO_AUTO_UPDATE=1 brew install xcodegen
umask 077
cat > Config/Local.xcconfig <<CONFIG
CREMA_BUNDLE_ID = com.glabs.crema
DEVELOPMENT_TEAM = ${CI_TEAM_ID:?Missing Xcode Cloud team ID}
CONFIG
xcodegen generate

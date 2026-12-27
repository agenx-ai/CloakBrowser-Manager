#!/bin/bash
set -e

# Initialize data directories
export CLOAKBROWSER_LICENSE_ROOT="${CLOAKBROWSER_LICENSE_ROOT:-/data/cloak-license}"
export CLOAKBROWSER_LICENSE_STATE_FILE="${CLOAKBROWSER_LICENSE_STATE_FILE:-${CLOAKBROWSER_LICENSE_ROOT}/state.json}"
export CLOAKBROWSER_CACHE_DIR="${CLOAKBROWSER_CACHE_DIR:-/data/cache}"
LOCAL_LICENSE_PORT="${CLOAKBROWSER_LOCAL_LICENSE_PORT:-18081}"
export CLOAKBROWSER_LICENSE_API="${CLOAKBROWSER_LICENSE_API:-http://127.0.0.1:${LOCAL_LICENSE_PORT}}"

mkdir -p /data/profiles "${CLOAKBROWSER_CACHE_DIR}" "${CLOAKBROWSER_LICENSE_ROOT}"

# Kill stale processes from previous container runs
pkill -f 'Xvnc :[0-9]' 2>/dev/null || true
pkill -f 'cloakbrowser.*chrome' 2>/dev/null || true
pkill -f 'chromium.*fingerprint' 2>/dev/null || true
pkill -f 'sing-box run' 2>/dev/null || true
pkill -f xclip 2>/dev/null || true

# Clean Chrome lock files left on the persistent volume
find /data/profiles -maxdepth 2 -name 'SingletonLock' -delete 2>/dev/null || true
find /data/profiles -maxdepth 2 -name 'SingletonCookie' -delete 2>/dev/null || true
find /data/profiles -maxdepth 2 -name 'SingletonSocket' -delete 2>/dev/null || true

# Remove X11 lock files from previous displays
rm -f /tmp/.X1*-lock 2>/dev/null || true

# Start FastAPI (serves built React + API)
cd /app
echo ""
echo "  CloakBrowser Manager running at http://localhost:8080"
echo ""
exec uvicorn backend.main:app --host 0.0.0.0 --port 8080 --log-level warning

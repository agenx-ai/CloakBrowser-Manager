"""Constants shared by the license tool, local server and provisioning code."""

from __future__ import annotations

import os
import platform
import re

# Official Ed25519 public key embedded in the kernel's read-only segment.
OFFICIAL_ED25519_PK_HEX = "619750ac24a66fcf6854032758859e7984870a32e4dc0151bb78f4df06a4f6b5"

# Official wrapper signing keys (base64 raw Ed25519 public keys).
OFFICIAL_SIGNING_PUBKEYS_B64 = [
    "MKFKwIhUcKWq5xTuNA0Ovg99njcDEcEJvmWYYhApvaU=",
    "idTLPgrdf0BCLdITzc7VthhlpNWDX4KTeMGLq7qI4YU=",
]

INFO_PREFIX = b"cloakbrowser fp-table K v1|"

# The fingerprint table must carry at least these keys.
CORE_TABLE_KEYS = ("apple", "intel", "nvidia")

# Strings the Pro binary must contain for the license protocol to be intact.
PROTOCOL_MARKERS = (
    b"/api/license/session/start",
    b"/api/license/session/heartbeat",
    b"/api/license/session/end",
    b"CLOAKBROWSER_LICENSE_API",
    b"CLOAKBROWSER_LICENSE_KEY",
    b"CLOAKBROWSER_LICENSE_STATUS_FILE",
)

DEFAULT_UPSTREAM = "https://cloakbrowser.dev"

# Known official Pro kernels. Upstream only exposes the latest version plus
# direct-by-version downloads, so this catalog keeps older versions selectable
# for download even before they exist in the local cache or state.
KNOWN_PRO_KERNEL_VERSIONS = (
    "159.0.8154.58.4",
    "158.0.8127.36.1",
    "156.0.8078.47.8",
    "155.0.8059.39.1",
    "154.0.8037.57.1",
)
CLAIM_URL = "https://cloakbrowser.dev/api/license/free/claim"
FREE_CLAIM_LINK = "https://cloakbrowser.dev/#claim="
CLAIM_MAX_AGE_SECONDS = 7 * 24 * 3600

DEFAULT_MAX_TABLE_SIZE = 64 << 20

VERSION_RE = re.compile(r"^[0-9]+(?:\.[0-9]+){3,4}$")
_VERSION_SEARCH_RE = re.compile(r"\d+(?:\.\d+)+")
LICENSE_KEY_RE = re.compile(r"cb_[A-Za-z0-9_-]+")
CLAIM_CODE_RE = re.compile(r"[A-Za-z0-9_-]{20,128}")

_PLATFORM_TAGS = {
    ("Linux", "x86_64"): "linux-x64",
    ("Linux", "aarch64"): "linux-arm64",
    ("Darwin", "arm64"): "darwin-arm64",
    ("Darwin", "x86_64"): "darwin-x64",
    ("Windows", "AMD64"): "windows-x64",
    ("Windows", "x86_64"): "windows-x64",
}


def detect_platform_tag() -> str:
    """Return the wrapper platform tag for the running host."""
    configured = os.environ.get("CLOAKBROWSER_PLATFORM", "").strip()
    if configured:
        return configured
    tag = _PLATFORM_TAGS.get((platform.system(), platform.machine()))
    if tag is None:
        raise RuntimeError(
            f"Unsupported platform: {platform.system()} {platform.machine()}"
        )
    return tag


def archive_name_for_platform(platform_tag: str) -> str:
    suffix = ".zip" if platform_tag.startswith("windows") else ".tar.gz"
    return f"cloakbrowser-{platform_tag}{suffix}"


def binary_path_for_platform(kernel_dir, platform_tag: str):
    """Return the chrome executable path inside a kernel directory."""
    if platform_tag.startswith("darwin"):
        return kernel_dir / "Chromium.app" / "Contents" / "MacOS" / "Chromium"
    if platform_tag.startswith("windows"):
        return kernel_dir / "chrome.exe"
    return kernel_dir / "chrome"

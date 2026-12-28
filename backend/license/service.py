"""Manager-side license service: local server, claim flow, provisioning, kernels."""

from __future__ import annotations

import base64
import calendar
import copy
import json
import logging
import os
import re
import secrets
import shutil
import threading
import time
from pathlib import Path

from . import provision
from .binary import file_sha256, locate_key_offset
from .constants import (
    CLAIM_MAX_AGE_SECONDS,
    DEFAULT_UPSTREAM,
    FREE_CLAIM_LINK,
    KNOWN_PRO_KERNEL_VERSIONS,
    archive_name_for_platform,
    binary_path_for_platform,
    detect_platform_tag,
)
from .crypto import sha256_hex
from .errors import ClaimError, KernelBusyError, LicenseError, ProvisionBusyError
from .server import LocalLicenseServer
from .state import (
    ensure_local_keypair,
    load_state,
    load_state_or_new,
    now_utc_str,
    save_state,
    version_key,
)

logger = logging.getLogger("cloakbrowser.manager.license")

_KERNEL_DIR_RE = re.compile(r"^chromium-(\d+(?:\.\d+){3,4})(-pro)?$")
_PROVISION_IDLE = {
    "state": "idle",
    "step": None,
    "progress": 0,
    "version": None,
    "message": None,
    "error": None,
    "started_at": None,
    "finished_at": None,
}


class LicenseService:
    def __init__(self, data_dir_provider):
        self._data_dir_provider = data_dir_provider
        self._state_lock = threading.RLock()
        self._provision_lock = threading.Lock()
        self._provision_status_lock = threading.Lock()
        self._claim_lock = threading.Lock()
        self._server: LocalLicenseServer | None = None
        self._server_error: str | None = None
        self._provision_state = dict(_PROVISION_IDLE)
        self._on_provision_complete = None

    # ── Paths and configuration ────────────────────────────────────────────

    @property
    def root(self) -> Path:
        configured = os.environ.get("CLOAKBROWSER_LICENSE_ROOT")
        if configured:
            return Path(configured)
        return Path(self._data_dir_provider()) / "cloak-license"

    @property
    def state_file(self) -> Path:
        configured = os.environ.get("CLOAKBROWSER_LICENSE_STATE_FILE")
        if configured:
            return Path(configured)
        return self.root / "state.json"

    @property
    def release_dir(self) -> Path:
        return self.root / "release"

    @property
    def work_dir(self) -> Path:
        return self.root / "work"

    @property
    def claim_file(self) -> Path:
        return self.root / "claim.json"

    @property
    def cache_dir(self) -> Path:
        configured = os.environ.get("CLOAKBROWSER_CACHE_DIR")
        if configured:
            return Path(configured)
        return Path.home() / ".cloakbrowser"

    @property
    def platform(self) -> str:
        try:
            return detect_platform_tag()
        except RuntimeError:
            return "linux-x64"

    @property
    def archive_name(self) -> str:
        configured = os.environ.get("CLOAKBROWSER_ARCHIVE_NAME")
        if configured:
            return configured
        return archive_name_for_platform(self.platform)

    @property
    def upstream(self) -> str:
        return (os.environ.get("CLOAKBROWSER_UPSTREAM") or DEFAULT_UPSTREAM).rstrip("/")

    @property
    def claim_url(self) -> str:
        return os.environ.get("CLOAKBROWSER_CLAIM_URL") or provision.CLAIM_URL

    @property
    def server_host(self) -> str:
        return os.environ.get("CLOAKBROWSER_LOCAL_LICENSE_HOST", "127.0.0.1")

    @property
    def server_port_config(self) -> int:
        raw = os.environ.get("CLOAKBROWSER_LOCAL_LICENSE_PORT", "18081")
        try:
            return int(raw)
        except ValueError:
            return 18081

    @property
    def local_api_url(self) -> str:
        if self._server is not None and self._server.is_running:
            return self._server.url
        return f"http://{self.server_host}:{self.server_port_config}"

    def server_status(self) -> dict:
        server = self._server
        running = bool(server and server.is_running)
        return {
            "running": running,
            "host": self.server_host,
            "port": server.port if running and server else self.server_port_config,
            "url": self.local_api_url,
            "error": self._server_error,
        }

    # ── State helpers ──────────────────────────────────────────────────────

    def read_state(self) -> dict:
        with self._state_lock:
            return copy.deepcopy(load_state_or_new(self.state_file))

    def _load_or_init_state_locked(self) -> dict:
        state = load_state_or_new(self.state_file)
        ensure_local_keypair(state)
        save_state(self.state_file, state)
        return state

    def local_pubkey_hex(self) -> str | None:
        try:
            state = self.read_state()
        except LicenseError:
            return None
        return state.get("local_ed25519_pk")

    def release_paths(self, version: str) -> dict:
        return provision.release_paths(self.release_dir, version, self.archive_name)

    def release_ready(self, version: str) -> bool:
        paths = self.release_paths(version)
        return all(path.is_file() for path in (paths["archive"], paths["manifest"], paths["signature"]))

    def active_version(self) -> str | None:
        try:
            state = self.read_state()
        except LicenseError:
            return None
        versions = [
            version
            for version, entry in state.get("kernels", {}).items()
            if entry.get("table_key") and self.release_ready(version)
        ]
        return max(versions, key=version_key) if versions else None

    def provisioned_versions(self) -> list[str]:
        try:
            state = self.read_state()
        except LicenseError:
            return []
        versions = [
            version
            for version, entry in state.get("kernels", {}).items()
            if entry.get("table_key") and self.release_ready(version)
        ]
        return sorted(versions, key=version_key, reverse=True)

    def installed_versions(self) -> list[str]:
        cache = self.cache_dir
        if not cache.is_dir():
            return []
        versions = []
        for child in cache.iterdir():
            match = _KERNEL_DIR_RE.match(child.name)
            if not match or not match.group(2) or not child.is_dir():
                continue
            version = match.group(1)
            binary = binary_path_for_platform(child, self.platform)
            if binary.exists() and os.access(binary, os.X_OK):
                versions.append(version)
        return sorted(set(versions), key=version_key, reverse=True)

    # ── Local HTTP server and wrapper runtime sync ─────────────────────────

    def start_server(self) -> bool:
        if self._server is not None and self._server.is_running:
            return True
        try:
            with self._state_lock:
                state = self._load_or_init_state_locked()
            signing_sk = bytes.fromhex(state["local_ed25519_sk"])
            server = LocalLicenseServer(
                state_provider=self.read_state,
                active_version=self.active_version,
                release_paths=self.release_paths,
                signing_sk=signing_sk,
                host=self.server_host,
                port=self.server_port_config,
            )
            server.start()
            self._server = server
            self._server_error = None
            self._server_apply_runtime(server.url)
            logger.info(
                "Local license server started at %s (state=%s)",
                server.url,
                self.state_file,
            )
            return True
        except Exception as exc:
            self._server = None
            self._server_error = str(exc)
            logger.warning("Local license server failed to start: %s", exc)
            return False

    def stop_server(self) -> None:
        server = self._server
        self._server = None
        if server is not None:
            server.stop()
            logger.info("Local license server stopped")

    def _server_apply_runtime(self, base_url: str) -> None:
        os.environ["CLOAKBROWSER_LICENSE_API"] = base_url
        self.sync_wrapper_runtime(base_url)

    def sync_wrapper_runtime(self, base_url: str | None = None) -> bool:
        """Point an already-imported cloakbrowser wrapper at the local server.

        Also appends the local Ed25519 public key to the wrapper's pinned keys
        so releases signed by this service verify without restarting Manager.
        """
        if base_url is None and self._server is not None and self._server.is_running:
            base_url = self._server.url
        if base_url is None:
            return False
        base_url = base_url.rstrip("/")
        os.environ["CLOAKBROWSER_LICENSE_API"] = base_url

        try:
            pub_hex = self.local_pubkey_hex()
        except Exception:
            pub_hex = None
        pub_b64 = (
            base64.b64encode(bytes.fromhex(pub_hex)).decode("ascii")
            if pub_hex
            else None
        )

        import importlib

        patched = False
        for module_name in (
            "cloakbrowser.config",
            "cloakbrowser.license",
            "cloakbrowser.download",
        ):
            try:
                module = importlib.import_module(module_name)
            except Exception:
                continue
            patched = True
            if module_name in ("cloakbrowser.config", "cloakbrowser.download"):
                if hasattr(module, "DOWNLOAD_BASE_URL"):
                    module.DOWNLOAD_BASE_URL = base_url
            if module_name == "cloakbrowser.license":
                if hasattr(module, "LICENSE_API_BASE"):
                    module.LICENSE_API_BASE = base_url
                if hasattr(module, "VALIDATE_URL"):
                    module.VALIDATE_URL = base_url + "/api/license/validate"
                if hasattr(module, "PRO_VERSION_URL"):
                    module.PRO_VERSION_URL = base_url + "/api/download/version"
                if hasattr(module, "SESSION_COUNT_URL"):
                    module.SESSION_COUNT_URL = base_url + "/api/license/session/count"
            if pub_b64:
                keys = getattr(module, "BINARY_SIGNING_PUBKEYS", None)
                if isinstance(keys, list) and pub_b64 not in keys:
                    keys.append(pub_b64)
        return patched

    def _clear_wrapper_caches(self) -> None:
        cache = self.cache_dir
        if not cache.is_dir():
            return
        for pattern in (
            ".license_cache",
            ".last_pro_version_check_*",
            ".last_pro_version_resolution_*",
        ):
            for path in cache.glob(pattern):
                try:
                    path.unlink()
                except OSError:
                    pass

    def _sync_wrapper_markers(self, active: str | None) -> None:
        cache = self.cache_dir
        try:
            cache.mkdir(parents=True, exist_ok=True)
        except OSError:
            return
        for prefix in ("latest_pro_version", "latest_pro_version_preview"):
            marker = cache / f"{prefix}_{self.platform}"
            try:
                if active:
                    tmp = marker.with_suffix(".tmp")
                    tmp.write_text(active)
                    os.replace(tmp, marker)
                else:
                    marker.unlink(missing_ok=True)
            except OSError as exc:
                logger.debug("Could not update wrapper marker %s: %s", marker, exc)

    def _activate_wrapper_state(self) -> str | None:
        active = self.active_version()
        self._sync_wrapper_markers(active)
        self._clear_wrapper_caches()
        self.sync_wrapper_runtime()
        return active

    # ── Provisioning state ─────────────────────────────────────────────────

    def _update_provision(self, **fields) -> dict:
        with self._provision_status_lock:
            self._provision_state.update(fields)
            return copy.deepcopy(self._provision_state)

    def get_provision_state(self) -> dict:
        with self._provision_status_lock:
            return copy.deepcopy(self._provision_state)

    def reset_provision_state(self) -> None:
        with self._provision_status_lock:
            self._provision_state = dict(_PROVISION_IDLE)

    def mark_provision_starting(self, version: str | None = None) -> None:
        """Mark provisioning as running before the worker thread starts."""
        with self._provision_status_lock:
            if self._provision_state.get("state") == "running":
                return
            self._provision_state = {
                **_PROVISION_IDLE,
                "state": "running",
                "step": "starting",
                "progress": 0,
                "version": version,
                "message": "Starting kernel provisioning",
                "started_at": now_utc_str(),
            }

    def set_provision_complete_callback(self, callback) -> None:
        self._on_provision_complete = callback

    @property
    def is_provisioning(self) -> bool:
        return self._provision_lock.locked()

    # ── Provisioning ───────────────────────────────────────────────────────

    def provision(
        self,
        version: str | None = None,
        license_key: str | None = None,
        channel: str | None = None,
        progress=None,
    ) -> dict:
        """Download + get-key + patch + verify table + release one kernel version.

        Runs synchronously; returns the final provision state. Callers run it in
        a worker thread. Errors are recorded in the state instead of raised.
        """
        if not self._provision_lock.acquire(blocking=False):
            raise ProvisionBusyError("kernel provisioning is already running")
        try:
            self._update_provision(
                **{
                    **_PROVISION_IDLE,
                    "state": "running",
                    "step": "resolving",
                    "progress": 1,
                    "message": "Resolving kernel version",
                    "version": version,
                    "started_at": now_utc_str(),
                    "finished_at": None,
                }
            )
            try:
                if not license_key or not license_key.strip():
                    raise LicenseError("no license key configured")
                license_key = license_key.strip()

                if not version:
                    latest = provision.fetch_latest_version(
                        self.upstream, self.platform, license_key, channel
                    )
                    version = latest["version"]
                if not re.fullmatch(r"[0-9]+(?:\.[0-9]+){3,4}", version):
                    raise LicenseError(f"invalid kernel version: {version!r}")
                self._update_provision(version=version)

                with self._state_lock:
                    state = self._load_or_init_state_locked()
                local_pk_hex = state["local_ed25519_pk"]
                kernel_dir = self.cache_dir / f"chromium-{version}-pro"
                binary = binary_path_for_platform(kernel_dir, self.platform)

                if not (binary.exists() and os.access(binary, os.X_OK)):
                    self._update_provision(
                        step="downloading",
                        progress=3,
                        message=f"Downloading official kernel {version}",
                    )

                    def on_download(downloaded: int, total: int) -> None:
                        if total > 0:
                            pct = min(92, max(3, int(downloaded * 88 / total) + 2))
                            message = (
                                f"Downloading kernel {version} "
                                f"({downloaded // (1 << 20)}/{total // (1 << 20)} MB)"
                            )
                        else:
                            pct = 10
                            message = f"Downloading kernel {version} ({downloaded // (1 << 20)} MB)"
                        self._update_provision(progress=pct, message=message)
                        if progress is not None:
                            try:
                                progress(downloaded, total)
                            except Exception:
                                pass

                    provision.download_pro_kernel(
                        version,
                        license_key,
                        self.upstream,
                        self.platform,
                        self.cache_dir,
                        self.archive_name,
                        self.work_dir,
                        progress=on_download,
                    )

                if not (binary.exists() and os.access(binary, os.X_OK)):
                    raise LicenseError(f"kernel binary is missing after download: {binary}")

                self._update_provision(
                    step="get-key",
                    progress=70,
                    message=f"Fetching TableKey for {version}",
                )
                provision.get_table_key(
                    self.state_file,
                    version,
                    license_key,
                    self.upstream,
                    self.platform,
                    binary=binary,
                )

                self._update_provision(
                    step="patch",
                    progress=74,
                    message=f"Patching kernel public key for {version}",
                )
                provision.patch_binary(binary, self.state_file, backup=True)

                self._update_provision(
                    step="dump-table",
                    progress=78,
                    message=f"Verifying fingerprint table for {version}",
                )
                provision.dump_table(binary, self.state_file, version=version)

                self._update_provision(
                    step="release",
                    progress=92,
                    message=f"Packaging local signed release for {version}",
                )
                provision.release_kernel(
                    kernel_dir,
                    self.release_dir,
                    self.state_file,
                    version=version,
                    archive_name=self.archive_name,
                )

                self._update_provision(
                    step="activate",
                    progress=96,
                    message="Activating provisioned kernel",
                )
                active = self._activate_wrapper_state()
                self._update_provision(
                    state="succeeded",
                    step="done",
                    progress=100,
                    version=version,
                    message=f"Kernel {version} provisioned"
                    + (f" (active {active})" if active and active != version else ""),
                    error=None,
                    finished_at=now_utc_str(),
                )
                logger.info("Provisioned kernel %s (active=%s)", version, active)
            except Exception as exc:
                logger.exception("Kernel provisioning failed")
                self._update_provision(
                    state="failed",
                    error=str(exc),
                    message=f"Provisioning failed: {exc}",
                    finished_at=now_utc_str(),
                )
            state_snapshot = self.get_provision_state()
        finally:
            self._provision_lock.release()
        callback = self._on_provision_complete
        if callback is not None and state_snapshot.get("state") == "succeeded":
            try:
                callback(state_snapshot)
            except Exception:
                logger.exception("Provision-complete callback failed")
        return state_snapshot

    def check_latest(self, license_key: str | None = None, channel: str | None = None) -> dict:
        latest_info = provision.fetch_latest_version(
            self.upstream, self.platform, license_key, channel
        )
        latest = latest_info["version"]
        active = self.active_version()
        update_available = active is None or version_key(latest) > version_key(active)
        return {
            **latest_info,
            "current": active,
            "latest": latest,
            "update_available": update_available,
            "installed_versions": self.installed_versions(),
            "provisioned_versions": self.provisioned_versions(),
        }

    # ── Kernel inventory and actions ───────────────────────────────────────

    def _inspect_pro_kernel(
        self,
        version: str,
        kernel_dir: Path,
        state: dict,
        local_pk_hex: str | None,
        active: str | None,
    ) -> dict:
        binary = binary_path_for_platform(kernel_dir, self.platform)
        installed = binary.exists() and os.access(binary, os.X_OK)
        entry = state.get("kernels", {}).get(version) or {}
        info = {
            "version": version,
            "kind": "pro",
            "path": str(kernel_dir),
            "binary_path": str(binary),
            "installed": installed,
            "patched": None,
            "patched_kind": None,
            "pubkey_offset": entry.get("pubkey_offset"),
            "patch_error": None,
            "restore_available": Path(str(binary) + ".bak").is_file(),
            "has_table_key": bool(entry.get("table_key")),
            "table_verified": entry.get("table_offset") is not None
            and entry.get("table_total") is not None,
            "release_ready": self.release_ready(version),
            "active": version == active,
            "selectable": False,
            "provisioned": False,
            "in_use": False,
            "profiles": [],
        }
        if installed:
            try:
                offset, kind = locate_key_offset(binary, local_pk_hex)
                info["patched"] = kind == "local"
                info["patched_kind"] = kind
                info["pubkey_offset"] = offset
            except LicenseError as exc:
                info["patch_error"] = str(exc)
            info["restore_available"] = (
                Path(str(binary) + ".bak").is_file() and info["patched"] is True
            )
        info["provisioned"] = bool(
            installed
            and info["patched"]
            and info["has_table_key"]
            and info["release_ready"]
        )
        info["selectable"] = info["provisioned"]
        return info

    def kernel_inventory(self, profiles: list[dict] | None = None) -> dict:
        profiles = profiles or []
        state = self.read_state()
        active = self.active_version()
        local_pk_hex = state.get("local_ed25519_pk")
        cache = self.cache_dir
        entries: list[dict] = []
        seen_pro: set[str] = set()

        if cache.is_dir():
            for child in sorted(cache.iterdir(), key=lambda p: p.name):
                match = _KERNEL_DIR_RE.match(child.name)
                if not match or not child.is_dir():
                    continue
                version, pro_suffix = match.group(1), match.group(2)
                if pro_suffix:
                    if version in seen_pro:
                        continue
                    binary = binary_path_for_platform(child, self.platform)
                    if not binary.exists():
                        continue
                    entry = self._inspect_pro_kernel(version, child, state, local_pk_hex, active)
                    if not entry["installed"]:
                        continue
                    entries.append(entry)
                    seen_pro.add(version)
                else:
                    binary = binary_path_for_platform(child, self.platform)
                    if not binary.exists():
                        continue
                    entries.append(
                        {
                            "version": version,
                            "kind": "keyless",
                            "path": str(child),
                            "binary_path": str(binary),
                            "installed": True,
                            "patched": False,
                            "patched_kind": "none",
                            "pubkey_offset": None,
                            "patch_error": None,
                            "restore_available": False,
                            "has_table_key": False,
                            "table_verified": False,
                            "release_ready": False,
                            "active": False,
                            "selectable": False,
                            "provisioned": False,
                            "in_use": False,
                            "profiles": [],
                        }
                    )

        state_kernels = state.get("kernels", {})
        candidate_versions = list(state_kernels) + [
            version
            for version in KNOWN_PRO_KERNEL_VERSIONS
            if version not in state_kernels
        ]
        for version in candidate_versions:
            if version in seen_pro:
                continue
            entry = state_kernels.get(version) or {}
            entries.append(
                {
                    "version": version,
                    "kind": "pro",
                    "path": str(cache / f"chromium-{version}-pro"),
                    "binary_path": str(
                        binary_path_for_platform(cache / f"chromium-{version}-pro", self.platform)
                    ),
                    "installed": False,
                    "patched": None,
                    "patched_kind": None,
                    "pubkey_offset": entry.get("pubkey_offset"),
                    "patch_error": None,
                    "restore_available": False,
                    "has_table_key": bool(entry.get("table_key")),
                    "table_verified": entry.get("table_offset") is not None,
                    "release_ready": self.release_ready(version),
                    "active": version == active,
                    "selectable": False,
                    "provisioned": False,
                    "in_use": False,
                    "profiles": [],
                }
            )
            seen_pro.add(version)

        for entry in entries:
            if entry["kind"] != "pro":
                continue
            version = entry["version"]
            refs = []
            for profile in profiles:
                pinned = profile.get("browser_version") == version
                auto = (
                    not profile.get("browser_version")
                    and active == version
                )
                if pinned or auto:
                    refs.append(
                        {
                            "id": profile["id"],
                            "name": profile.get("name", profile["id"]),
                            "pinned": pinned,
                            "status": profile.get("status", "stopped"),
                        }
                    )
            entry["profiles"] = refs
            entry["in_use"] = any(ref["status"] == "running" for ref in refs)

        entries.sort(
            key=lambda item: (version_key(item["version"]), item["kind"] == "pro"),
            reverse=True,
        )
        pubkey_b64 = (
            base64.b64encode(bytes.fromhex(local_pk_hex)).decode("ascii")
            if local_pk_hex
            else None
        )
        return {
            "platform": self.platform,
            "cache_dir": str(self.cache_dir),
            "release_dir": str(self.release_dir),
            "active_version": active,
            "local_pubkey": local_pk_hex,
            "local_pubkey_b64": pubkey_b64,
            "local_server": self.server_status(),
            "installed_versions": self.installed_versions(),
            "kernels": entries,
        }

    def kernel_entry(self, version: str, profiles: list[dict] | None = None) -> dict | None:
        inventory = self.kernel_inventory(profiles)
        for entry in inventory["kernels"]:
            if entry["version"] == version and entry["kind"] == "pro":
                return entry
        return None

    def validate_browser_version(self, version: str | None) -> None:
        if version is None:
            return
        if not re.fullmatch(r"[0-9]+(?:\.[0-9]+){3,4}", version):
            raise LicenseError(f"invalid browser_version: {version!r}")
        entry = self.kernel_entry(version)
        if entry is None or not entry.get("installed"):
            raise LicenseError(f"kernel version {version} is not installed")
        if not entry.get("provisioned"):
            raise LicenseError(
                f"kernel version {version} is not provisioned for the local license "
                "(patch, TableKey and release are required)"
            )

    def patch_version(self, version: str) -> dict:
        if not re.fullmatch(r"[0-9]+(?:\.[0-9]+){3,4}", version or ""):
            raise LicenseError(f"invalid kernel version: {version!r}")
        if self._provision_lock.locked():
            raise ProvisionBusyError("kernel provisioning is running; wait for it to finish")
        kernel_dir = self.cache_dir / f"chromium-{version}-pro"
        binary = binary_path_for_platform(kernel_dir, self.platform)
        if not kernel_dir.is_dir() or not binary.exists():
            raise LicenseError(f"Pro kernel {version} is not installed")
        with self._state_lock:
            self._load_or_init_state_locked()
            patch_result = provision.patch_binary(binary, self.state_file, backup=True)
            release_result = provision.release_kernel(
                kernel_dir,
                self.release_dir,
                self.state_file,
                version=version,
                archive_name=self.archive_name,
            )
        active = self._activate_wrapper_state()
        return {
            "ok": True,
            "version": version,
            "active_version": active,
            "patch": patch_result,
            "release": release_result,
        }

    def restore_version(self, version: str, profiles: list[dict] | None = None) -> dict:
        if not re.fullmatch(r"[0-9]+(?:\.[0-9]+){3,4}", version or ""):
            raise LicenseError(f"invalid kernel version: {version!r}")
        if self._provision_lock.locked():
            raise ProvisionBusyError("kernel provisioning is running; wait for it to finish")
        entry = self.kernel_entry(version, profiles)
        if entry is None or not entry.get("installed"):
            raise LicenseError(f"Pro kernel {version} is not installed")
        if entry.get("in_use"):
            names = ", ".join(
                ref["name"] for ref in entry.get("profiles", []) if ref["status"] == "running"
            )
            raise KernelBusyError(
                f"kernel {version} is used by running profile(s): {names}; stop them first"
            )
        kernel_dir = self.cache_dir / f"chromium-{version}-pro"
        binary = binary_path_for_platform(kernel_dir, self.platform)
        backup = Path(str(binary) + ".bak")
        if not backup.is_file():
            raise LicenseError(f"kernel {version} has no backup to restore")
        with self._state_lock:
            restore_result = provision.restore_binary(binary)
            state_path = self.state_file
            state = load_state_or_new(state_path)
            state_entry = state.get("kernels", {}).get(version)
            if state_entry is not None:
                for key in ("pubkey_offset", "patched_sha256", "released_at", "release_sha256"):
                    state_entry.pop(key, None)
                save_state(state_path, state)
            release_info = self.release_paths(version)
            if release_info["dir"].exists():
                shutil.rmtree(release_info["dir"], ignore_errors=True)
        active = self._activate_wrapper_state()
        return {
            "ok": True,
            "version": version,
            "active_version": active,
            "restore": restore_result,
        }

    # ── GitHub free-key claim ──────────────────────────────────────────────

    def _load_claim_locked(self) -> dict:
        path = self.claim_file
        if not path.is_file():
            return {"status": "idle", "code": None, "created_at": None, "message": None}
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {"status": "idle", "code": None, "created_at": None, "message": None}
        if not isinstance(data, dict):
            return {"status": "idle", "code": None, "created_at": None, "message": None}
        claim = {
            "status": data.get("status", "pending"),
            "code": data.get("code"),
            "created_at": data.get("created_at"),
            "message": data.get("message"),
        }
        if claim["status"] == "pending" and claim["code"]:
            created = self._parse_created_at(claim["created_at"])
            if created is None or time.time() - created > CLAIM_MAX_AGE_SECONDS:
                claim["status"] = "expired"
                claim["code"] = None
                claim["message"] = "Claim link expired; start a new GitHub login"
        return claim

    @staticmethod
    def _parse_created_at(value) -> float | None:
        if not value or not isinstance(value, str):
            return None
        try:
            return calendar.timegm(time.strptime(value, "%Y-%m-%dT%H:%M:%S"))
        except ValueError:
            return None

    def _save_claim_locked(self, claim: dict) -> None:
        path = self.claim_file
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(f".{path.name}.{secrets.token_hex(8)}.tmp")
        tmp.write_text(json.dumps(claim, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp, path)

    @staticmethod
    def _public_claim(claim: dict) -> dict:
        code = claim.get("code")
        link = FREE_CLAIM_LINK + code if code and claim.get("status") == "pending" else None
        return {
            "status": claim.get("status", "idle"),
            "link": link,
            "created_at": claim.get("created_at"),
            "message": claim.get("message"),
        }

    def claim_status(self) -> dict:
        with self._claim_lock:
            return self._public_claim(self._load_claim_locked())

    def start_claim(self) -> dict:
        with self._claim_lock:
            claim = self._load_claim_locked()
            if (
                claim.get("status") == "pending"
                and claim.get("code")
                and provision.is_valid_claim_code(claim["code"])
            ):
                return self._public_claim(claim)
            code = secrets.token_urlsafe(32)
            claim = {
                "status": "pending",
                "code": code,
                "created_at": now_utc_str(),
                "message": "Open the link, sign in with GitHub and confirm your email",
            }
            self._save_claim_locked(claim)
            return self._public_claim(claim)

    def poll_claim(self) -> dict:
        with self._claim_lock:
            claim = self._load_claim_locked()
            if claim.get("status") != "pending" or not claim.get("code"):
                return self._public_claim(claim)
            code = claim["code"]
            try:
                response = provision.check_claim_official(code, self.claim_url)
            except LicenseError as exc:
                logger.debug("Claim poll failed: %s", exc)
                return self._public_claim(claim)

            status = response.get("status") if isinstance(response, dict) else None
            if status == "ready":
                key = response.get("license_key")
                if isinstance(key, str) and provision.is_valid_license_key(key):
                    info = self._public_claim(claim)
                    info["status"] = "ready"
                    info["key"] = key.strip()
                    info["message"] = "GitHub confirmed; saving license key"
                    return info
                return self._public_claim(claim)
            if status == "has_key":
                claim = {
                    "status": "has_key",
                    "code": None,
                    "created_at": claim.get("created_at"),
                    "message": (
                        "This GitHub account already has a free key. Paste the key "
                        "from your email in Settings."
                    ),
                }
                self._save_claim_locked(claim)
                return self._public_claim(claim)
            return self._public_claim(claim)

    def confirm_claim(self) -> dict:
        with self._claim_lock:
            claim = self._load_claim_locked()
            claim.update(
                {
                    "status": "ready",
                    "code": None,
                    "message": "License key saved",
                }
            )
            self._save_claim_locked(claim)
            return self._public_claim(claim)

    # ── Combined status ────────────────────────────────────────────────────

    def status(self) -> dict:
        try:
            state = self.read_state()
        except LicenseError:
            state = {"kernels": {}}
        return {
            "platform": self.platform,
            "upstream": self.upstream,
            "cache_dir": str(self.cache_dir),
            "release_dir": str(self.release_dir),
            "local_pubkey": state.get("local_ed25519_pk"),
            "local_server": self.server_status(),
            "active_version": self.active_version(),
            "state_versions": sorted(state.get("kernels", {}), key=version_key, reverse=True),
            "provisioned_versions": self.provisioned_versions(),
            "installed_versions": self.installed_versions(),
            "claim": self.claim_status(),
            "provision": self.get_provision_state(),
        }

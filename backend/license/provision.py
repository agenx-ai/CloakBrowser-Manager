"""License provisioning primitives: upstream get-key, download, patch and release."""

from __future__ import annotations

import base64
import hmac
import json
import os
import re
import shutil
import stat
import tarfile
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zipfile
from pathlib import Path

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

from .binary import (
    detect_version,
    enforce_protocol_markers,
    file_sha256,
    locate_fp_table,
    locate_key_offset,
    read_binary_region,
    resolve_version,
    version_from_binary,
    version_from_path,
)
from .constants import (
    CLAIM_CODE_RE,
    CLAIM_URL,
    OFFICIAL_ED25519_PK_HEX,
    OFFICIAL_SIGNING_PUBKEYS_B64,
)
from .crypto import (
    build_token,
    ed25519_sign,
    ed25519_verify,
    parse_token,
    sha256_hex,
    unwrap_table_key,
    wrap_table_key,
    x25519_gen,
)
from .errors import LicenseError
from .state import (
    ensure_local_keypair,
    load_state,
    load_state_or_new,
    now_utc_str,
    save_state,
    state_entry,
    version_key,
)

_ARCHIVE_HEADERS_TIMEOUT = 60.0


def _is_valid_version(version: str) -> bool:
    return bool(re.fullmatch(r"[0-9]+(?:\.[0-9]+){3,4}", version or ""))


def http_post_json(url: str, obj: dict, timeout: float = 15.0) -> dict:
    body = json.dumps(obj).encode("utf-8")
    request = urllib.request.Request(url, data=body, method="POST")
    request.add_header("Content-Type", "application/json")
    request.add_header("Accept", "application/json")
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            payload = response.read()
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace")
        raise LicenseError(f"HTTP {exc.code}: {detail}") from exc
    except urllib.error.URLError as exc:
        raise LicenseError(f"request failed: {exc.reason}") from exc
    try:
        data = json.loads(payload.decode("utf-8"))
    except ValueError as exc:
        raise LicenseError(f"invalid JSON response from {url}: {exc}") from exc
    if not isinstance(data, dict):
        raise LicenseError(f"unexpected JSON response from {url}")
    return data


def http_get_json(url: str, headers: dict[str, str] | None = None, timeout: float = 15.0) -> dict:
    request = urllib.request.Request(url, method="GET")
    request.add_header("Accept", "application/json")
    for key, value in (headers or {}).items():
        request.add_header(key, value)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            payload = response.read()
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace")
        raise LicenseError(f"HTTP {exc.code}: {detail}") from exc
    except urllib.error.URLError as exc:
        raise LicenseError(f"request failed: {exc.reason}") from exc
    try:
        data = json.loads(payload.decode("utf-8"))
    except ValueError as exc:
        raise LicenseError(f"invalid JSON response from {url}: {exc}") from exc
    if not isinstance(data, dict):
        raise LicenseError(f"unexpected JSON response from {url}")
    return data


def _http_get_bytes(url: str, headers: dict[str, str] | None = None, timeout: float = 30.0) -> bytes:
    request = urllib.request.Request(url, method="GET")
    for key, value in (headers or {}).items():
        request.add_header(key, value)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.read()
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace")
        raise LicenseError(f"HTTP {exc.code}: {detail}") from exc
    except urllib.error.URLError as exc:
        raise LicenseError(f"request failed: {exc.reason}") from exc


def fetch_latest_version(
    upstream: str,
    platform: str,
    license_key: str | None = None,
    channel: str | None = None,
    timeout: float = 15.0,
) -> dict:
    """Resolve the official latest Pro version without downloading anything."""
    url = upstream.rstrip("/") + "/api/download/version"
    selected = (channel or "stable").strip().lower()
    if selected == "preview":
        url += "?channel=preview"
    headers = {"X-Platform": platform}
    if license_key:
        headers["Authorization"] = f"Bearer {license_key}"
    data = http_get_json(url, headers=headers, timeout=timeout)
    version = data.get("version")
    if not isinstance(version, str) or not _is_valid_version(version):
        raise LicenseError(f"upstream returned invalid version: {data!r}")
    return {
        "version": version,
        "requested_channel": data.get("requested_channel", selected),
        "resolved_channel": data.get("resolved_channel", "stable"),
        "fallback": bool(data.get("fallback", False)),
    }


def consume_start_response(
    outer: dict,
    local_sk_raw: bytes,
    local_pk_raw: bytes,
    license_key: str,
    install_id: str,
    instance_id: str,
    version: str,
    verify_pk_raw: bytes,
):
    """Parse and verify an upstream session/start response -> (table_key, lease_id, payload)."""
    if not outer.get("valid"):
        raise LicenseError(f"upstream returned valid=false: {outer!r}")
    token = outer.get("token")
    if not token or not isinstance(token, str):
        raise LicenseError("upstream response has no token")
    payload, body, signature, segments = parse_token(token)
    if segments != 2:
        raise LicenseError("upstream token is not two segments")
    if not ed25519_verify(body, signature, verify_pk_raw):
        raise LicenseError("upstream token signature verification failed")
    if payload.get("install_id") != install_id:
        raise LicenseError("upstream token install_id does not match request")
    if payload.get("license_key_hash") != sha256_hex(license_key.encode("utf-8")):
        raise LicenseError("upstream token license_key_hash does not match request")
    if "K_wrapped" not in payload:
        raise LicenseError(
            f"upstream response has no K_wrapped for version {payload.get('version', version)}"
        )
    lease_id = payload.get("lease_id") or outer.get("lease_id")
    table_key = unwrap_table_key(
        bytes.fromhex(payload["K_wrapped"]),
        local_sk_raw,
        local_pk_raw,
        payload.get("version", version),
    )
    return table_key, lease_id, payload


def get_table_key(
    state_file: str | os.PathLike,
    version: str,
    license_key: str,
    upstream: str,
    platform: str,
    *,
    binary: str | os.PathLike | None = None,
    no_protocol_check: bool = False,
) -> dict:
    """Fetch the TableKey for one kernel version from the official upstream."""
    if not license_key or not license_key.strip():
        raise LicenseError("license key is required to fetch a kernel TableKey")
    if not _is_valid_version(version):
        raise LicenseError(f"invalid kernel version: {version!r}")
    if binary is not None:
        enforce_protocol_markers(binary, skip=no_protocol_check)

    state = load_state_or_new(state_file)
    _ed_sk, ed_pk = ensure_local_keypair(state)
    save_state(state_file, state)

    client_sk, client_sk_raw, client_pk_raw = x25519_gen()
    install_id = str(uuid.uuid4())
    instance_id = str(uuid.uuid4())
    start_request = {
        "license_key": license_key,
        "install_id": install_id,
        "instance_id": instance_id,
        "platform": platform,
        "version": version,
        "k_pub": client_pk_raw.hex(),
    }
    base = upstream.rstrip("/")
    outer = http_post_json(base + "/api/license/session/start", start_request)
    table_key, lease_id, payload = consume_start_response(
        outer,
        client_sk_raw,
        client_pk_raw,
        license_key,
        install_id,
        instance_id,
        version,
        bytes.fromhex(OFFICIAL_ED25519_PK_HEX),
    )
    try:
        http_post_json(
            base + "/api/license/session/end",
            {
                "license_key": license_key,
                "install_id": install_id,
                "instance_id": instance_id,
                "lease_id": lease_id,
            },
        )
    except LicenseError:
        pass  # the lease expires upstream by TTL if end is unreachable

    entry = state.setdefault("kernels", {}).setdefault(version, {})
    entry.update(
        {
            "table_key": table_key.hex(),
            "platform": platform,
            "upstream": base,
            "fetched_at": now_utc_str(),
            "license_key_sha256": sha256_hex(license_key.encode("utf-8")),
        }
    )
    for stale in ("table_offset", "table_total", "pubkey_offset"):
        entry.pop(stale, None)
    state["upstream"] = base
    save_state(state_file, state)
    return {
        "version": version,
        "table_key": table_key.hex(),
        "lease_id": lease_id,
        "expires_at": payload.get("expires_at"),
        "entry": entry,
        "ed25519_pk": ed_pk.hex(),
    }


# ── Official Pro download ───────────────────────────────────────────────────


def _parse_manifest_version(text: str) -> str | None:
    for line in text.splitlines():
        line = line.strip()
        if line.startswith("version="):
            return line[len("version="):].strip()
    return None


def _parse_checksums(text: str) -> dict[str, str]:
    result = {}
    for line in text.strip().splitlines():
        parts = line.strip().split(None, 1)
        if len(parts) != 2:
            continue
        digest, name = parts[0], parts[1].strip()
        if len(digest) == 64 and all(c in "0123456789abcdefABCDEF" for c in digest):
            result[name] = digest.lower()
    return result


def verify_official_manifest(
    manifest: bytes,
    signature_b64: bytes,
    version: str,
    archive_name: str,
    archive_path: str | os.PathLike,
) -> str:
    """Verify upstream SHA256SUMS with official keys, then archive hash."""
    try:
        signature = base64.b64decode(signature_b64.strip(), validate=True)
    except Exception as exc:
        raise LicenseError(f"malformed SHA256SUMS.sig: {exc}") from exc

    verified = False
    for key_b64 in OFFICIAL_SIGNING_PUBKEYS_B64:
        try:
            key = Ed25519PublicKey.from_public_bytes(base64.b64decode(key_b64))
            key.verify(signature, manifest)
            verified = True
            break
        except Exception:
            continue
    if not verified:
        raise LicenseError("SHA256SUMS signature verification failed (official keys)")

    try:
        manifest_text = manifest.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise LicenseError(f"manifest is not UTF-8: {exc}") from exc
    declared = _parse_manifest_version(manifest_text)
    if declared != version:
        raise LicenseError(
            f"manifest version mismatch: requested {version}, manifest declares {declared!r}"
        )
    expected = _parse_checksums(manifest_text).get(archive_name)
    if expected is None:
        raise LicenseError(f"manifest has no checksum for {archive_name}")
    actual = file_sha256(archive_path)
    if not hmac.compare_digest(expected, actual):
        raise LicenseError(
            f"archive SHA-256 mismatch: expected {expected}, got {actual}"
        )
    return expected


class _DownloadRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Drop bearer credentials before following a cross-origin download redirect.

    The official download endpoint redirects to a presigned object-storage URL.
    Sending the Authorization header there conflicts with the presigned query
    signature (S3 rejects requests carrying both auth mechanisms).
    """

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        redirected = super().redirect_request(req, fp, code, msg, headers, newurl)
        if redirected is None:
            return None
        old = urllib.parse.urlsplit(req.full_url)
        new = urllib.parse.urlsplit(redirected.full_url)
        if (old.scheme.lower(), old.netloc.lower()) != (
            new.scheme.lower(),
            new.netloc.lower(),
        ):
            redirected.remove_header("Authorization")
        return redirected


def _download_to_file(
    url: str,
    dest: Path,
    *,
    headers: dict[str, str] | None = None,
    timeout: float = _ARCHIVE_HEADERS_TIMEOUT,
    progress=None,
) -> None:
    request = urllib.request.Request(url, method="GET")
    for key, value in (headers or {}).items():
        request.add_header(key, value)
    opener = urllib.request.build_opener(_DownloadRedirectHandler())
    try:
        with opener.open(request, timeout=timeout) as response:
            try:
                total = int(response.headers.get("Content-Length", "0") or "0")
            except ValueError:
                total = 0
            downloaded = 0
            with open(dest, "wb") as handle:
                while True:
                    chunk = response.read(1 << 20)
                    if not chunk:
                        break
                    handle.write(chunk)
                    downloaded += len(chunk)
                    if progress is not None:
                        progress(downloaded, total)
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace")
        raise LicenseError(f"download HTTP {exc.code}: {detail}") from exc
    except urllib.error.URLError as exc:
        raise LicenseError(f"download failed: {exc.reason}") from exc


def _extract_archive(archive_path: Path, dest_dir: Path, platform: str) -> None:
    if str(archive_path).endswith(".zip"):
        with zipfile.ZipFile(archive_path, "r") as archive:
            root = dest_dir.resolve()
            for name in archive.namelist():
                target = (dest_dir / name).resolve()
                if not str(target).startswith(str(root) + os.sep) and target != root:
                    raise LicenseError(f"unsafe zip member path: {name}")
            archive.extractall(dest_dir)
    else:
        with tarfile.open(archive_path, "r:gz") as archive:
            for member in archive.getmembers():
                member_name = member.name.lstrip("/")
                if member_name.startswith("../") or "/../" in f"/{member_name}/":
                    raise LicenseError(f"unsafe tar member path: {member.name}")
            try:
                archive.extractall(dest_dir, filter="fully_trusted")
            except TypeError:
                archive.extractall(dest_dir)
    entries = list(dest_dir.iterdir())
    if (
        len(entries) == 1
        and entries[0].is_dir()
        and not entries[0].name.endswith(".app")
        and platform != "darwin"
    ):
        subdir = entries[0]
        for item in subdir.iterdir():
            shutil.move(str(item), str(dest_dir / item.name))
        subdir.rmdir()


def _make_executable(path: Path) -> None:
    if os.name == "nt":
        return
    try:
        mode = path.stat().st_mode
        path.chmod(mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    except OSError:
        pass


def download_pro_kernel(
    version: str,
    license_key: str,
    upstream: str,
    platform: str,
    cache_dir: str | os.PathLike,
    archive_name: str,
    work_dir: str | os.PathLike,
    *,
    progress=None,
) -> Path:
    """Download and verify the official Pro kernel, extracting it into cache_dir."""
    from .constants import binary_path_for_platform

    if not _is_valid_version(version):
        raise LicenseError(f"invalid kernel version: {version!r}")
    cache_root = Path(cache_dir)
    kernel_dir = cache_root / f"chromium-{version}-pro"
    binary_path = binary_path_for_platform(kernel_dir, platform)
    if binary_path.exists() and os.access(binary_path, os.X_OK):
        return kernel_dir

    cache_root.mkdir(parents=True, exist_ok=True)
    work_root = Path(work_dir)
    work_root.mkdir(parents=True, exist_ok=True)
    token = uuid.uuid4().hex
    archive_path = work_root / f"download-{version}-{token}.archive"
    staging_dir = cache_root / f".chromium-{version}-pro.partial-{token}"
    base = upstream.rstrip("/")
    auth_headers = {
        "Authorization": f"Bearer {license_key}",
        "X-Platform": platform,
    }
    try:
        _download_to_file(
            f"{base}/api/download/{version}",
            archive_path,
            headers=auth_headers,
            progress=progress,
        )
        manifest = _http_get_bytes(
            f"{base}/releases/pro/chromium-v{version}/SHA256SUMS"
        )
        signature = _http_get_bytes(
            f"{base}/releases/pro/chromium-v{version}/SHA256SUMS.sig"
        )
        verify_official_manifest(manifest, signature, version, archive_name, archive_path)
        staging_dir.mkdir(parents=True)
        _extract_archive(archive_path, staging_dir, platform)
        staged_binary = binary_path_for_platform(staging_dir, platform)
        if not staged_binary.exists():
            raise LicenseError(
                f"archive extracted but binary is missing at {staged_binary.name}"
            )
        _make_executable(staged_binary)
        if kernel_dir.exists():
            # Another complete install won the race; otherwise replace the debris.
            if binary_path.exists() and os.access(binary_path, os.X_OK):
                return kernel_dir
            stale = cache_root / f".chromium-{version}-pro.stale-{token}"
            try:
                os.replace(kernel_dir, stale)
            except OSError:
                shutil.rmtree(kernel_dir, ignore_errors=True)
            else:
                shutil.rmtree(stale, ignore_errors=True)
        os.replace(staging_dir, kernel_dir)
        return kernel_dir
    finally:
        archive_path.unlink(missing_ok=True)
        if staging_dir.exists():
            shutil.rmtree(staging_dir, ignore_errors=True)


# ── Patch / restore / dump / release ────────────────────────────────────────


def patch_binary(
    binary: str | os.PathLike,
    state_file: str | os.PathLike,
    *,
    backup: bool = True,
    output: str | os.PathLike | None = None,
    pubkey_offset: int | None = None,
    no_protocol_check: bool = False,
) -> dict:
    """Replace the 32-byte official public key in a kernel with the local one."""
    binary_path = Path(binary)
    if not binary_path.exists():
        raise LicenseError(f"kernel binary does not exist: {binary_path}")
    state = load_state_or_new(state_file)
    _sk_raw, local_pk_raw = ensure_local_keypair(state)
    local_pk_hex = local_pk_raw.hex()
    offset, kind = locate_key_offset(binary_path, local_pk_hex, pubkey_offset)
    if kind == "local":
        save_state(state_file, state)
        return {
            "offset": offset,
            "kind_before": "local",
            "patched": True,
            "already_patched": True,
            "sha256": file_sha256(binary_path),
            "backup_path": str(binary_path) + ".bak",
        }

    enforce_protocol_markers(binary_path, skip=no_protocol_check)
    target = Path(output) if output else binary_path
    if output and target.resolve() != binary_path.resolve():
        shutil.copyfile(binary_path, target)
        _make_executable(target)
    current = read_binary_region(target, offset, 32)
    if current.hex() != OFFICIAL_ED25519_PK_HEX:
        raise LicenseError(
            "refusing to patch: current 32 bytes are neither official nor local"
        )
    backup_path = Path(str(target) + ".bak")
    if backup and not backup_path.exists():
        shutil.copyfile(target, backup_path)
        _make_executable(backup_path)

    with open(target, "r+b") as handle:
        handle.seek(offset)
        handle.write(local_pk_raw)
        handle.flush()
        os.fsync(handle.fileno())
    after = read_binary_region(target, offset, 32)
    if after != local_pk_raw:
        raise LicenseError("patch verification failed after write")
    version = detect_version(target)
    if version and version in state.get("kernels", {}):
        entry = state["kernels"][version]
        entry["pubkey_offset"] = offset
        entry["patched_sha256"] = file_sha256(target)
    save_state(state_file, state)
    return {
        "offset": offset,
        "kind_before": kind,
        "patched": True,
        "already_patched": False,
        "sha256": file_sha256(target),
        "backup_path": str(backup_path) if backup_path.exists() else None,
        "version": version,
    }


def restore_binary(binary: str | os.PathLike) -> dict:
    binary_path = Path(binary)
    backup_path = Path(str(binary_path) + ".bak")
    if not backup_path.exists():
        raise LicenseError(f"backup not found: {backup_path}")
    shutil.copyfile(backup_path, binary_path)
    _make_executable(binary_path)
    return {
        "restored": True,
        "path": str(binary_path),
        "sha256": file_sha256(binary_path),
        "backup_path": str(backup_path),
    }


def dump_table(
    binary: str | os.PathLike,
    state_file: str | os.PathLike,
    *,
    version: str | None = None,
    refresh: bool = False,
) -> dict:
    """Locate and decrypt the kernel's fingerprint table using its TableKey."""
    binary_path = Path(binary)
    if not binary_path.exists():
        raise LicenseError(f"kernel binary does not exist: {binary_path}")
    state = load_state(state_file)
    resolved_version = resolve_version(version, binary_path, state, purpose="dump-table")
    entry = state_entry(state, resolved_version)
    table_key = bytes.fromhex(entry["table_key"])

    offset = None
    total = None
    table = None
    if not refresh:
        cached_offset = entry.get("table_offset")
        cached_total = entry.get("table_total")
        if cached_offset is not None and cached_total:
            try:
                buf = read_binary_region(binary_path, cached_offset, cached_total)
                table, _ = _decode_table_at(buf, 0, table_key, cached_total)
                offset, total = cached_offset, cached_total
            except Exception:
                table = None
    if table is None:
        try:
            offset, total, table = locate_fp_table(binary_path, table_key)
        except Exception as exc:
            raise LicenseError(
                f"fingerprint table discovery/decryption failed for {resolved_version}: {exc}"
            ) from exc
        entry["table_offset"] = offset
        entry["table_total"] = total
        save_state(state_file, state)

    missing = [key for key in ("apple", "intel", "nvidia") if key not in table]
    return {
        "version": resolved_version,
        "offset": offset,
        "total": total,
        "keys": sorted(table.keys()),
        "missing_core_keys": missing,
    }


def _decode_table_at(buf: bytes, offset: int, table_key: bytes, total: int):
    from .binary import _decode_table_at as decode

    return decode(buf, offset, table_key, total)


def release_manifest_text(version: str, archive_name: str, archive_sha256: str) -> bytes:
    return f"version={version}\n{archive_sha256}  {archive_name}\n".encode("utf-8")


def release_kernel(
    kernel_dir: str | os.PathLike,
    release_dir: str | os.PathLike,
    state_file: str | os.PathLike,
    *,
    version: str | None = None,
    archive_name: str | None = None,
    allow_official: bool = False,
    no_protocol_check: bool = False,
) -> dict:
    """Package a patched kernel directory into a locally signed release."""
    from .constants import archive_name_for_platform, binary_path_for_platform, detect_platform_tag

    kernel_path = Path(kernel_dir)
    if not kernel_path.is_dir():
        raise LicenseError(f"kernel directory does not exist: {kernel_path}")
    platform = detect_platform_tag()
    chrome = binary_path_for_platform(kernel_path, platform)
    if not chrome.exists():
        raise LicenseError(f"chrome executable not found in {kernel_path}")
    state = load_state(state_file)
    ed_sk_raw, ed_pk_raw = ensure_local_keypair(state)
    local_pk_hex = ed_pk_raw.hex()
    resolved_version = resolve_version(
        version, chrome, state, purpose="release"
    )
    resolved_archive = archive_name or archive_name_for_platform(platform)

    offset, kind = locate_key_offset(chrome, local_pk_hex)
    if kind == "official" and not allow_official:
        raise LicenseError(
            f"kernel public key at 0x{offset:x} is still official; patch it before release"
        )
    if kind == "local":
        entry = state.get("kernels", {}).get(resolved_version)
        if entry is not None:
            entry["pubkey_offset"] = offset
            entry["patched_sha256"] = file_sha256(chrome)
    enforce_protocol_markers(chrome, skip=no_protocol_check)
    save_state(state_file, state)

    out_dir = Path(release_dir) / "releases" / "pro" / f"chromium-v{resolved_version}"
    out_dir.mkdir(parents=True, exist_ok=True)
    archive_path = out_dir / resolved_archive
    tmp_archive = out_dir / f".{resolved_archive}.{uuid.uuid4().hex}.tmp"
    try:
        with tarfile.open(tmp_archive, "w:gz", format=tarfile.GNU_FORMAT) as archive:
            for name in sorted(os.listdir(kernel_path)):
                if name.endswith((".bak", ".orig")):
                    continue
                archive.add(kernel_path / name, arcname=name)
        os.replace(tmp_archive, archive_path)
    finally:
        tmp_archive.unlink(missing_ok=True)

    archive_sha = file_sha256(archive_path)
    manifest = release_manifest_text(resolved_version, resolved_archive, archive_sha)
    signature = ed25519_sign(manifest, ed_sk_raw)
    manifest_path = out_dir / "SHA256SUMS"
    sig_path = out_dir / "SHA256SUMS.sig"
    manifest_path.write_bytes(manifest)
    sig_path.write_bytes(base64.b64encode(signature))

    entry = state.get("kernels", {}).get(resolved_version)
    if entry is not None:
        entry["released_at"] = now_utc_str()
        entry["release_sha256"] = archive_sha
        save_state(state_file, state)

    return {
        "version": resolved_version,
        "archive_name": resolved_archive,
        "archive_path": str(archive_path),
        "manifest_path": str(manifest_path),
        "signature_path": str(sig_path),
        "sha256": archive_sha,
        "manifest": manifest.decode("utf-8"),
        "public_key_b64": base64.b64encode(ed_pk_raw).decode("ascii"),
        "release_dir": str(release_dir),
    }


def check_claim_official(code: str, claim_url: str = CLAIM_URL, timeout: float = 5.0) -> dict:
    """One claim poll against the official endpoint. Returns the parsed body."""
    return http_post_json(claim_url, {"code": code}, timeout=timeout)


def is_valid_claim_code(code: str) -> bool:
    return bool(CLAIM_CODE_RE.fullmatch(code or ""))


def is_valid_license_key(key: str) -> bool:
    return bool(re.fullmatch(r"cb_[A-Za-z0-9_-]+", (key or "").strip()))


def release_paths(release_dir: str | os.PathLike, version: str, archive_name: str) -> dict:
    out_dir = Path(release_dir) / "releases" / "pro" / f"chromium-v{version}"
    return {
        "dir": out_dir,
        "archive": out_dir / archive_name,
        "manifest": out_dir / "SHA256SUMS",
        "signature": out_dir / "SHA256SUMS.sig",
    }

"""Local license core: crypto, state, server, patch/release, service."""

from __future__ import annotations

import base64
import hashlib
import io
import json
import os
import socket
import tarfile
import urllib.error
import urllib.request
import uuid
from pathlib import Path

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from backend.license import crypto, provision
from backend.license.binary import locate_fp_table, locate_key_offset, read_binary_region
from backend.license.constants import OFFICIAL_ED25519_PK_HEX
from backend.license.errors import ClaimError, KernelBusyError, LicenseError
from backend.license.service import LicenseService
from backend.license.state import (
    ensure_local_keypair,
    load_state_or_new,
    normalize_state,
    save_state,
)

TABLE_KEY = b"K" * 32


def sample_table():
    return {
        "apple": ["M1 Pro", "M2 Max"],
        "intel": ["Intel(R) UHD Graphics 770"],
        "nvidia": ["GeForce RTX 5070 Ti"],
        "voices_windows": {"names": ["Microsoft David"]},
        "voices_macos": {"names": ["Samantha"]},
        "textmetrics_windows": {"digest": "00" * 32},
        "textmetrics_macos": {"digest": "11" * 32},
    }


def make_fake_binary(
    path: Path,
    *,
    table_key: bytes = TABLE_KEY,
    pubkey_hex: str = OFFICIAL_ED25519_PK_HEX,
    pubkey_offset: int = 0x800,
    table_offset: int = 0x4000,
    trailing: int = 0x10000,
):
    table = sample_table()
    plaintext = json.dumps(table, ensure_ascii=False).encode("utf-8")
    nonce = os.urandom(12)
    blob = nonce + AESGCM(table_key).encrypt(nonce, plaintext, None)
    size = max(pubkey_offset + 32, table_offset + len(blob)) + trailing
    data = bytearray(os.urandom(size))
    data[pubkey_offset:pubkey_offset + 32] = bytes.fromhex(pubkey_hex)
    data[table_offset:table_offset + len(blob)] = blob
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(bytes(data))
    os.chmod(path, 0o755)
    return table


def make_kernel_dir(
    cache: Path,
    version: str,
    *,
    table_key: bytes = TABLE_KEY,
    pubkey_hex: str = OFFICIAL_ED25519_PK_HEX,
):
    kernel_dir = cache / f"chromium-{version}-pro"
    chrome = kernel_dir / "chrome"
    table = make_fake_binary(chrome, table_key=table_key, pubkey_hex=pubkey_hex)
    (kernel_dir / "resources.pak").write_bytes(b"resources")
    return kernel_dir, chrome, table


def make_state_with_keys(state_file: Path, keys: dict[str, bytes], public_key_b64=None):
    state = {"kernels": {}}
    _sk, pk = ensure_local_keypair(state)
    for version, table_key in keys.items():
        state["kernels"][version] = {
            "table_key": table_key.hex(),
            "platform": "linux-x64",
            "fetched_at": "2026-01-01T00:00:00",
        }
    if public_key_b64 is not None:
        state["kernels"][next(iter(keys))]["pubkey_offset"] = 0x800
    save_state(state_file, state)
    return state, pk


def http_json(url: str, payload: dict | None = None, method: str | None = None):
    data = None if payload is None else json.dumps(payload).encode("utf-8")
    request = urllib.request.Request(
        url, data=data, method=method or ("POST" if payload is not None else "GET")
    )
    request.add_header("Content-Type", "application/json")
    with urllib.request.urlopen(request, timeout=5) as response:
        return response.status, json.loads(response.read().decode("utf-8"))


# ── Crypto and state ─────────────────────────────────────────────────────────


def test_crypto_roundtrip_and_version_binding():
    version = "158.0.8127.36.1"
    client_sk, client_sk_raw, client_pk_raw = crypto.x25519_gen()
    wrapped, _server_pk = crypto.wrap_table_key(TABLE_KEY, client_pk_raw, version)
    assert len(wrapped) == 92
    assert crypto.unwrap_table_key(wrapped, client_sk_raw, client_pk_raw, version) == TABLE_KEY
    with pytest.raises(Exception):
        crypto.unwrap_table_key(wrapped, client_sk_raw, client_pk_raw, "159.0.0.0.1")

    _ed_sk, sk_raw, pk_raw = crypto.ed25519_gen()
    payload = {
        "license_key_hash": crypto.sha256_hex(b"cb_test"),
        "install_id": str(uuid.uuid4()),
        "instance_id": str(uuid.uuid4()),
        "lease_id": str(uuid.uuid4()),
        "expires_at": "2026-01-01T00:00:00",
        "K_wrapped": wrapped.hex(),
    }
    token = crypto.build_token(payload, sk_raw)
    parsed, body, sig, segments = crypto.parse_token(token)
    assert segments == 2
    assert parsed == payload
    assert crypto.ed25519_verify(body, sig, pk_raw)
    assert not crypto.ed25519_verify(body + b"x", sig, pk_raw)


def test_state_migration_and_keypair_reuse(tmp_path: Path):
    key_hex = TABLE_KEY.hex()
    migrated = normalize_state(
        {
            "version": "155.0.8059.39.1",
            "table_key": key_hex,
            "local_ed25519_sk": "aa" * 32,
            "local_ed25519_pk": "bb" * 32,
        }
    )
    assert "table_key" not in migrated and "version" not in migrated
    assert migrated["kernels"]["155.0.8059.39.1"]["table_key"] == key_hex

    state_file = tmp_path / "state.json"
    save_state(state_file, {"kernels": {}})
    loaded = load_state_or_new(state_file)
    sk1, pk1 = ensure_local_keypair(loaded)
    sk2, pk2 = ensure_local_keypair(loaded)
    assert sk1 == sk2 and pk1 == pk2


# ── Local HTTP server ────────────────────────────────────────────────────────


def test_local_license_server_end_to_end(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("CLOAKBROWSER_LOCAL_LICENSE_PORT", "0")
    monkeypatch.setenv("CLOAKBROWSER_CACHE_DIR", str(tmp_path / "cache"))
    monkeypatch.setenv("CLOAKBROWSER_PLATFORM", "linux-x64")
    service = LicenseService(lambda: tmp_path)
    version = "158.0.8127.36.1"
    old_version = "157.0.0.0.1"
    state, _pk = make_state_with_keys(
        service.state_file, {version: TABLE_KEY, old_version: b"O" * 32}
    )
    # Fake release files make the highest version active in /api/download/version.
    paths = service.release_paths(version)
    paths["dir"].mkdir(parents=True, exist_ok=True)
    paths["archive"].write_bytes(b"archive-bytes")
    paths["manifest"].write_text(f"version={version}\n", encoding="utf-8")
    paths["signature"].write_bytes(base64.b64encode(b"x" * 64))

    assert service.start_server()
    base = service.server_status()["url"]
    try:
        code, validate = http_json(base + "/api/license/validate", {"license_key": "x"})
        assert code == 200 and validate["valid"] is True and validate["plan"] == "pro"

        code, latest = http_json(base + "/api/download/version")
        assert latest["version"] == version
        with urllib.request.urlopen(base + f"/api/download/{version}", timeout=5) as resp:
            assert resp.read() == b"archive-bytes"

        _csk, csk_raw, cpk_raw = crypto.x25519_gen()
        install_id, instance_id = str(uuid.uuid4()), str(uuid.uuid4())
        _code, start = http_json(
            base + "/api/license/session/start",
            {
                "license_key": "cb_test",
                "install_id": install_id,
                "instance_id": instance_id,
                "platform": "linux-x64",
                "version": version,
                "k_pub": cpk_raw.hex(),
            },
        )
        assert start["valid"] is True
        payload, body, sig, _segments = crypto.parse_token(start["token"])
        assert crypto.ed25519_verify(body, sig, bytes.fromhex(state["local_ed25519_pk"]))
        table_key = crypto.unwrap_table_key(
            bytes.fromhex(payload["K_wrapped"]), csk_raw, cpk_raw, version
        )
        assert table_key == TABLE_KEY

        _code, heartbeat = http_json(
            base + "/api/license/session/heartbeat",
            {
                "license_key": "cb_test",
                "install_id": install_id,
                "instance_id": instance_id,
                "lease_id": start["lease_id"],
            },
        )
        hb_payload, hb_body, hb_sig, _ = crypto.parse_token(heartbeat["token"])
        assert crypto.ed25519_verify(
            hb_body, hb_sig, bytes.fromhex(state["local_ed25519_pk"])
        )
        assert hb_payload["expires_at"] > payload["expires_at"]

        _code, count = http_json(
            base + "/api/license/session/count", {"license_key": "cb_test"}
        )
        assert count == {"active": 1, "limit": 9999}
        http_json(
            base + "/api/license/session/end",
            {"lease_id": start["lease_id"]},
        )
        _code, count = http_json(
            base + "/api/license/session/count", {"license_key": "cb_test"}
        )
        assert count["active"] == 0

        with pytest.raises(urllib.error.HTTPError) as exc_info:
            http_json(
                base + "/api/license/session/start",
                {
                    "license_key": "cb_test",
                    "install_id": install_id,
                    "instance_id": instance_id,
                    "platform": "linux-x64",
                    "version": "1.0.0.0",
                    "k_pub": cpk_raw.hex(),
                },
            )
        assert exc_info.value.code == 400
    finally:
        service.stop_server()
    assert not service.server_status()["running"]


# ── Binary patch / table / release / restore ────────────────────────────────


def test_patch_dump_release_and_restore(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("CLOAKBROWSER_PLATFORM", "linux-x64")
    cache = tmp_path / "cache"
    version = "158.0.8127.36.1"
    kernel_dir, chrome, table = make_kernel_dir(cache, version)
    original_sha = hashlib.sha256(chrome.read_bytes()).hexdigest()
    state_file = tmp_path / "state.json"
    state, pk_raw = make_state_with_keys(state_file, {version: TABLE_KEY})
    local_pk_hex = pk_raw.hex()

    patched = provision.patch_binary(chrome, state_file, backup=True)
    assert patched["patched"] is True and patched["kind_before"] == "official"
    assert locate_key_offset(chrome, local_pk_hex)[1] == "local"
    assert read_binary_region(chrome, patched["offset"], 32) == pk_raw
    assert chrome.with_name("chrome.bak").is_file()

    table_info = provision.dump_table(chrome, state_file, version=version)
    assert table_info["keys"] == sorted(table.keys())
    assert table_info["missing_core_keys"] == []

    release_dir = tmp_path / "release"
    release = provision.release_kernel(
        kernel_dir,
        release_dir,
        state_file,
        version=version,
        archive_name="cloakbrowser-linux-x64.tar.gz",
    )
    archive = Path(release["archive_path"])
    assert archive.is_file()
    manifest = Path(release["manifest_path"]).read_bytes()
    signature = base64.b64decode(Path(release["signature_path"]).read_bytes())
    Ed25519PublicKey.from_public_bytes(pk_raw).verify(signature, manifest)
    assert f"version={version}".encode() in manifest
    assert release["sha256"] in manifest.decode()
    names = tarfile.open(archive).getnames()
    assert "chrome" in names
    assert "chrome.bak" not in names

    # Release must reject an unpatched kernel.
    other_version = "159.0.0.0.1"
    other_dir, _other_chrome, _ = make_kernel_dir(
        cache, other_version, pubkey_hex=OFFICIAL_ED25519_PK_HEX
    )
    with pytest.raises(LicenseError, match="still official"):
        provision.release_kernel(
            other_dir, release_dir, state_file, version=other_version,
            archive_name="cloakbrowser-linux-x64.tar.gz",
        )

    restored = provision.restore_binary(chrome)
    assert restored["sha256"] == original_sha
    assert locate_key_offset(chrome, local_pk_hex)[1] == "official"

    # dump-table's cached offsets still decrypt the file after restore (table unchanged).
    assert locate_fp_table(chrome, TABLE_KEY)[2] == table


# ── LicenseService provisioning / inventory / restore ───────────────────────


def test_service_provision_flow_and_kernel_lifecycle(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    cache = tmp_path / "cache"
    monkeypatch.setenv("CLOAKBROWSER_LOCAL_LICENSE_PORT", "0")
    monkeypatch.setenv("CLOAKBROWSER_CACHE_DIR", str(cache))
    monkeypatch.setenv("CLOAKBROWSER_PLATFORM", "linux-x64")
    service = LicenseService(lambda: tmp_path)
    version = "158.0.8127.36.1"
    table_key = TABLE_KEY

    monkeypatch.setattr(
        provision,
        "fetch_latest_version",
        lambda *a, **kw: {"version": version, "requested_channel": "stable", "resolved_channel": "stable", "fallback": False},
    )

    def fake_download(version_arg, license_key, upstream, platform, cache_dir, archive_name, work_dir, progress=None):
        assert version_arg == version and license_key == "cb_test"
        kernel_dir, _chrome, _table = make_kernel_dir(Path(cache_dir), version, table_key=table_key)
        if progress:
            progress(100, 100)
        return kernel_dir

    def fake_get_key(state_file, version_arg, license_key, upstream, platform, *, binary=None, no_protocol_check=False):
        state = load_state_or_new(state_file)
        ensure_local_keypair(state)
        state.setdefault("kernels", {})[version_arg] = {
            "table_key": table_key.hex(),
            "platform": platform,
            "fetched_at": "2026-01-01T00:00:00",
        }
        save_state(state_file, state)
        return {"version": version_arg}

    monkeypatch.setattr(provision, "download_pro_kernel", fake_download)
    monkeypatch.setattr(provision, "get_table_key", fake_get_key)

    assert service.start_server()
    try:
        result = service.provision(version=None, license_key="cb_test", channel="stable")
        assert result["state"] == "succeeded", result
        assert result["version"] == version
        assert result["progress"] == 100

        active = service.active_version()
        assert active == version
        assert service.release_ready(version)
        assert (cache / f"latest_pro_version_linux-x64").read_text() == version
        assert not (cache / ".license_cache").exists()

        inventory = service.kernel_inventory([])
        entry = next(item for item in inventory["kernels"] if item["version"] == version)
        assert entry["installed"] and entry["patched"] and entry["has_table_key"]
        assert entry["table_verified"] and entry["release_ready"]
        assert entry["provisioned"] and entry["selectable"] and entry["active"]
        assert inventory["active_version"] == version

        # Profile refs: pinned and auto profiles both resolve to the active kernel.
        profiles = [
            {"id": "p1", "name": "Pinned", "browser_version": version, "status": "stopped"},
            {"id": "p2", "name": "Auto", "browser_version": None, "status": "running"},
        ]
        inventory = service.kernel_inventory(profiles)
        entry = next(item for item in inventory["kernels"] if item["version"] == version)
        assert {ref["id"] for ref in entry["profiles"]} == {"p1", "p2"}
        assert entry["in_use"] is True

        # Running profile blocks restore.
        with pytest.raises(KernelBusyError, match="Auto"):
            service.restore_version(version, profiles)

        stopped_profiles = [
            {"id": "p1", "name": "Pinned", "browser_version": version, "status": "stopped"},
        ]
        restored = service.restore_version(version, stopped_profiles)
        assert restored["ok"] is True
        assert service.active_version() is None
        assert not service.release_ready(version)
        assert not (cache / f"latest_pro_version_linux-x64").exists()
        inventory = service.kernel_inventory(stopped_profiles)
        entry = next(item for item in inventory["kernels"] if item["version"] == version)
        assert entry["patched"] is False and entry["provisioned"] is False
        assert entry["profiles"][0]["pinned"] is True

        # Patch action re-patches and regenerates the signed release.
        patched = service.patch_version(version)
        assert patched["ok"] is True and patched["active_version"] == version
        assert service.active_version() == version
        assert service.release_ready(version)
    finally:
        service.stop_server()


def test_service_inventory_lists_keyless_and_uninstalled_state(tmp_path: Path, monkeypatch):
    cache = tmp_path / "cache"
    monkeypatch.setenv("CLOAKBROWSER_CACHE_DIR", str(cache))
    monkeypatch.setenv("CLOAKBROWSER_PLATFORM", "linux-x64")
    # keyless kernel dir
    keyless_dir = cache / "chromium-146.0.7680.177.5"
    (keyless_dir).mkdir(parents=True)
    (keyless_dir / "chrome").write_bytes(b"#!/bin/sh\n")
    os.chmod(keyless_dir / "chrome", 0o755)
    service = LicenseService(lambda: tmp_path)
    make_state_with_keys(
        service.state_file,
        {"155.0.8059.39.1": TABLE_KEY, "154.0.8037.57.1": b"X" * 32},
    )
    inventory = service.kernel_inventory([])
    versions = {(item["version"], item["kind"]) for item in inventory["kernels"]}
    assert ("146.0.7680.177.5", "keyless") in versions
    assert ("155.0.8059.39.1", "pro") in versions
    assert ("154.0.8037.57.1", "pro") in versions
    keyless = next(item for item in inventory["kernels"] if item["kind"] == "keyless")
    assert keyless["selectable"] is False and keyless["patched"] is False
    pro = next(item for item in inventory["kernels"] if item["version"] == "155.0.8059.39.1")
    assert pro["installed"] is False and pro["has_table_key"] is True


def test_service_inventory_includes_known_catalog_versions(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from backend.license.constants import KNOWN_PRO_KERNEL_VERSIONS

    cache = tmp_path / "cache"
    cache.mkdir()
    monkeypatch.setenv("CLOAKBROWSER_CACHE_DIR", str(cache))
    monkeypatch.setenv("CLOAKBROWSER_PLATFORM", "linux-x64")
    service = LicenseService(lambda: tmp_path)

    inventory = service.kernel_inventory([])

    versions = [item["version"] for item in inventory["kernels"]]
    assert versions == sorted(
        set(versions), key=lambda version: tuple(int(p) for p in version.split(".")), reverse=True
    )
    by_version = {item["version"]: item for item in inventory["kernels"]}
    for version in KNOWN_PRO_KERNEL_VERSIONS:
        entry = by_version[version]
        assert entry["kind"] == "pro"
        assert entry["installed"] is False
        assert entry["provisioned"] is False
        assert entry["selectable"] is False
        assert entry["has_table_key"] is False
        assert entry["release_ready"] is False
        assert entry["path"] == str(cache / f"chromium-{version}-pro")
        assert entry["binary_path"] == str(cache / f"chromium-{version}-pro" / "chrome")
    assert inventory["installed_versions"] == []
    assert inventory["active_version"] is None


def test_service_catalog_keeps_state_metadata_for_uninstalled_version(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    cache = tmp_path / "cache"
    cache.mkdir()
    monkeypatch.setenv("CLOAKBROWSER_CACHE_DIR", str(cache))
    monkeypatch.setenv("CLOAKBROWSER_PLATFORM", "linux-x64")
    service = LicenseService(lambda: tmp_path)
    make_state_with_keys(service.state_file, {"155.0.8059.39.1": TABLE_KEY})

    inventory = service.kernel_inventory([])

    matches = [item for item in inventory["kernels"] if item["version"] == "155.0.8059.39.1"]
    assert len(matches) == 1
    entry = matches[0]
    assert entry["installed"] is False
    assert entry["has_table_key"] is True
    assert entry["provisioned"] is False


def test_download_strips_authorization_on_cross_origin_redirect(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    seen = {"initial": [], "redirected": []}

    class SignedHandler(BaseHTTPRequestHandler):
        def do_GET(self):
            seen["redirected"].append((self.path, self.headers.get("Authorization")))
            body = b"presigned-bytes"
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    signed = ThreadingHTTPServer(("127.0.0.1", 0), SignedHandler)
    threading.Thread(target=signed.serve_forever, daemon=True).start()
    signed_url = (
        f"http://127.0.0.1:{signed.server_port}/object?X-Amz-Signature=abc"
    )

    class RedirectHandler(BaseHTTPRequestHandler):
        def do_GET(self):
            seen["initial"].append(self.headers.get("Authorization"))
            self.send_response(302)
            self.send_header("Location", signed_url)
            self.end_headers()

        def log_message(self, *args):
            pass

    redirect = ThreadingHTTPServer(("127.0.0.1", 0), RedirectHandler)
    threading.Thread(target=redirect.serve_forever, daemon=True).start()
    for name in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("NO_PROXY", "127.0.0.1,localhost")
    monkeypatch.setenv("no_proxy", "127.0.0.1,localhost")

    dest = tmp_path / "archive.bin"
    try:
        provision._download_to_file(
            f"http://127.0.0.1:{redirect.server_port}/api/download/158.0.1.1.1",
            dest,
            headers={
                "Authorization": "Bearer secret",
                "X-Platform": "linux-x64",
            },
        )
    finally:
        redirect.shutdown()
        signed.shutdown()
        redirect.server_close()
        signed.server_close()

    assert seen["initial"] == ["Bearer secret"]
    assert seen["redirected"] == [("/object?X-Amz-Signature=abc", None)]
    assert dest.read_bytes() == b"presigned-bytes"


# ── Claim flow ───────────────────────────────────────────────────────────────


def test_claim_flow_ready_and_has_key(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    service = LicenseService(lambda: tmp_path)
    started = service.start_claim()
    assert started["status"] == "pending" and started["link"].startswith(
        "https://cloakbrowser.dev/#claim="
    )
    code = started["link"].split("#claim=", 1)[1]
    assert service.start_claim()["link"] == started["link"]  # reused while pending

    states = iter([{"status": "pending"}, {"status": "ready", "license_key": "cb_new_key"}])
    monkeypatch.setattr(
        provision, "check_claim_official", lambda code, claim_url=None: next(states)
    )
    assert service.poll_claim()["status"] == "pending"
    ready = service.poll_claim()
    assert ready["status"] == "ready" and ready["key"] == "cb_new_key"
    # Main saves the key, then confirms the claim.
    confirmed = service.confirm_claim()
    assert confirmed["status"] == "ready" and confirmed["link"] is None
    assert "key" not in service.poll_claim()
    assert len(code) >= 20

    fresh = service.start_claim()
    assert fresh["status"] == "pending" and fresh["link"]
    monkeypatch.setattr(
        provision, "check_claim_official", lambda code, claim_url=None: {"status": "has_key"}
    )
    result = service.poll_claim()
    assert result["status"] == "has_key" and result["link"] is None
    assert "already has a free key" in result["message"]

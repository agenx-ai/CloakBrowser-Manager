"""Tests for legacy v10 → CloakBrowser portable cookie conversion."""

from __future__ import annotations

import hashlib
import sqlite3
from pathlib import Path
from unittest.mock import MagicMock

from cryptography.hazmat.primitives import padding
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
from starlette.testclient import TestClient

from backend import database as db
from backend import main
from backend import portable_cookies
from backend.browser_manager import RunningProfile

SCHEMA = """
CREATE TABLE cookies(
    creation_utc INTEGER NOT NULL,
    host_key TEXT NOT NULL,
    top_frame_site_key TEXT NOT NULL,
    name TEXT NOT NULL,
    value TEXT NOT NULL,
    encrypted_value BLOB NOT NULL,
    path TEXT NOT NULL,
    expires_utc INTEGER NOT NULL,
    is_secure INTEGER NOT NULL,
    is_httponly INTEGER NOT NULL,
    last_access_utc INTEGER NOT NULL,
    has_expires INTEGER NOT NULL,
    is_persistent INTEGER NOT NULL,
    priority INTEGER NOT NULL,
    samesite INTEGER NOT NULL,
    source_scheme INTEGER NOT NULL,
    source_port INTEGER NOT NULL,
    last_update_utc INTEGER NOT NULL,
    source_type INTEGER NOT NULL,
    has_cross_site_ancestor INTEGER NOT NULL
)
"""


def _legacy_key() -> bytes:
    return hashlib.pbkdf2_hmac("sha1", b"peanuts", b"saltysalt", 1, 16)


def _legacy_blob(host_key: str, value: str) -> bytes:
    plaintext = hashlib.sha256(host_key.encode("utf-8")).digest() + value.encode("utf-8")
    padder = padding.PKCS7(128).padder()
    padded = padder.update(plaintext) + padder.finalize()
    encryptor = Cipher(algorithms.AES(_legacy_key()), modes.CBC(b" " * 16)).encryptor()
    return b"v10" + encryptor.update(padded) + encryptor.finalize()


def _portable_blob(host_key: str, value: str, nonce: bytes = b"\x01" * 12) -> bytes:
    plaintext = hashlib.sha256(host_key.encode("utf-8")).digest() + value.encode("utf-8")
    return portable_cookies.encrypt_portable(plaintext, nonce=nonce)


def _cookie_db(user_data_dir: Path) -> Path:
    path = user_data_dir / "Default" / "Cookies"
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(path))
    conn.executescript(SCHEMA)
    conn.commit()
    conn.close()
    return path


def _insert_cookie(
    db_path: Path,
    *,
    host_key: str,
    name: str,
    value: str = "",
    encrypted_value: bytes = b"",
    path: str = "/",
    expires_utc: int = 13477489949051292,
    is_secure: int = 1,
    is_httponly: int = 1,
    priority: int = 1,
    samesite: int = 0,
    source_scheme: int = 2,
    source_port: int = 443,
    has_cross_site_ancestor: int = 1,
) -> None:
    conn = sqlite3.connect(str(db_path))
    conn.execute(
        """
        INSERT INTO cookies (
            creation_utc, host_key, top_frame_site_key, name, value, encrypted_value,
            path, expires_utc, is_secure, is_httponly, last_access_utc, has_expires,
            is_persistent, priority, samesite, source_scheme, source_port,
            last_update_utc, source_type, has_cross_site_ancestor
        ) VALUES (?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?, ?, 0, ?)
        """,
        (
            1, host_key, name, value, sqlite3.Binary(encrypted_value), path,
            expires_utc, is_secure, is_httponly, 2, priority, samesite,
            source_scheme, source_port, 3, has_cross_site_ancestor,
        ),
    )
    conn.commit()
    conn.close()


def _rows(db_path: Path) -> list[tuple]:
    conn = sqlite3.connect(str(db_path))
    try:
        return conn.execute(
            "SELECT creation_utc, host_key, top_frame_site_key, name, value, encrypted_value, "
            "path, expires_utc, is_secure, is_httponly, last_access_utc, has_expires, "
            "is_persistent, priority, samesite, source_scheme, source_port, "
            "last_update_utc, source_type, has_cross_site_ancestor FROM cookies ORDER BY rowid"
        ).fetchall()
    finally:
        conn.close()


def test_decrypt_portable_known_vector():
    blob = bytes.fromhex(
        "706f727461626c651234881cdd82fc0a4ce23e5c01fea2c44bb0083bc0c8011d"
        "aebefdfba654f8081d39390adc77c830c4c8b2bab49a8818db71d1593fba0c4e"
        "a78be08fc8ee6ed8b9a68e3c"
    )
    plaintext = portable_cookies.decrypt_portable(blob)
    assert plaintext == hashlib.sha256(b"example.com").digest() + b"value123"


def test_status_and_migration_preserve_attributes_and_backup(tmp_path: Path):
    profile_id = "profile-1"
    user_dir = tmp_path / "profiles" / profile_id
    db_path = _cookie_db(user_dir)
    original_legacy = _legacy_blob(".example.com", "secret-value")
    portable_preexisting = _portable_blob("example.org", "already-portable", b"\x02" * 12)
    _insert_cookie(
        db_path,
        host_key=".example.com",
        name="sid",
        encrypted_value=original_legacy,
        path="/app",
        expires_utc=123456,
        is_secure=1,
        is_httponly=0,
        priority=2,
        samesite=1,
        source_scheme=1,
        source_port=80,
        has_cross_site_ancestor=0,
    )
    _insert_cookie(
        db_path,
        host_key="example.org",
        name="existing",
        encrypted_value=portable_preexisting,
    )
    _insert_cookie(
        db_path,
        host_key="plain.test",
        name="plain",
        value="plain-value",
        encrypted_value=b"",
    )
    _insert_cookie(
        db_path,
        host_key="other.test",
        name="unknown",
        encrypted_value=b"v20-unknown",
    )
    before_rows = _rows(db_path)

    status = portable_cookies.status_for_profile(user_dir)
    assert (status.exists, status.total, status.portable, status.legacy,
            status.plaintext, status.unsupported) == (True, 4, 1, 1, 1, 1)

    dry = portable_cookies.migrate_profile_cookies(
        profile_id, user_dir, tmp_path, dry_run=True
    )
    assert dry.dry_run is True
    assert dry.converted == 1
    assert dry.backup_path is None
    assert dry.status.legacy == 1
    assert _rows(db_path) == before_rows
    assert not (tmp_path / "backups").exists()

    result = portable_cookies.migrate_profile_cookies(profile_id, user_dir, tmp_path)
    assert result.dry_run is False
    assert result.converted == 1
    assert result.backup_path is not None
    backup = Path(result.backup_path)
    assert backup.is_file()
    assert backup.parent == tmp_path / "backups" / "cookies" / profile_id
    assert _rows(backup)[0][5] == original_legacy

    status_after = portable_cookies.status_for_profile(user_dir)
    assert (status_after.total, status_after.portable, status_after.legacy,
            status_after.plaintext, status_after.unsupported) == (4, 2, 0, 1, 1)

    after_rows = _rows(db_path)
    # Every non-encrypted column is preserved.
    assert [row[:5] + row[6:] for row in after_rows] == [
        row[:5] + row[6:] for row in before_rows
    ]
    converted = bytes(after_rows[0][5])
    assert converted.startswith(b"portable")
    assert portable_cookies.decrypt_portable(converted) == (
        hashlib.sha256(b".example.com").digest() + b"secret-value"
    )
    # The already-portable, plaintext, and unsupported rows are untouched.
    assert bytes(after_rows[1][5]) == portable_preexisting
    assert bytes(after_rows[2][5]) == b""
    assert bytes(after_rows[3][5]) == b"v20-unknown"

    again = portable_cookies.migrate_profile_cookies(profile_id, user_dir, tmp_path)
    assert again.converted == 0
    assert again.backup_path is None
    assert _rows(db_path) == after_rows


def test_migration_aborts_without_partial_writes_on_invalid_legacy_cookie(tmp_path: Path):
    profile_id = "profile-bad"
    user_dir = tmp_path / "profiles" / profile_id
    db_path = _cookie_db(user_dir)
    _insert_cookie(
        db_path, host_key="good.test", name="good",
        encrypted_value=_legacy_blob("good.test", "ok"),
    )
    _insert_cookie(
        db_path, host_key="bad.test", name="bad",
        encrypted_value=b"v10" + b"\x00" * 32,
    )
    before = _rows(db_path)
    try:
        portable_cookies.migrate_profile_cookies(profile_id, user_dir, tmp_path)
    except portable_cookies.PortableCookieError as exc:
        assert "bad.test bad" in str(exc)
    else:
        raise AssertionError("expected a conversion error")
    assert _rows(db_path) == before
    assert not (tmp_path / "backups").exists()


def test_portable_cookie_api_status_and_migrate(app_client: TestClient, tmp_db: Path):
    resp = app_client.post(
        "/api/profiles",
        json={"name": "Cookies", "portable_cookies": False},
    )
    assert resp.status_code == 201
    profile = resp.json()
    pid = profile["id"]
    db_path = _cookie_db(Path(profile["user_data_dir"]))
    _insert_cookie(
        db_path, host_key=".example.com", name="sid",
        encrypted_value=_legacy_blob(".example.com", "api-value"),
    )

    status_resp = app_client.get(f"/api/profiles/{pid}/cookies/portable/status")
    assert status_resp.status_code == 200
    assert status_resp.json() == {
        "profile_id": pid,
        "exists": True,
        "total": 1,
        "portable": 0,
        "legacy": 1,
        "plaintext": 0,
        "unsupported": 0,
    }

    dry = app_client.post(
        f"/api/profiles/{pid}/cookies/portable/migrate",
        json={"dry_run": True},
    )
    assert dry.status_code == 200
    assert dry.json()["dry_run"] is True
    assert dry.json()["converted"] == 1
    assert dry.json()["legacy"] == 1
    assert dry.json()["backup_path"] is None
    assert app_client.get(f"/api/profiles/{pid}").json()["portable_cookies"] is False

    migrated = app_client.post(f"/api/profiles/{pid}/cookies/portable/migrate")
    assert migrated.status_code == 200
    data = migrated.json()
    assert data["converted"] == 1
    assert data["portable"] == 1
    assert data["legacy"] == 0
    assert data["portable_cookies"] is True
    assert Path(data["backup_path"]).is_file()
    assert app_client.get(f"/api/profiles/{pid}").json()["portable_cookies"] is True

    main.browser_mgr.running[pid] = MagicMock(spec=RunningProfile)
    try:
        busy = app_client.post(f"/api/profiles/{pid}/cookies/portable/migrate")
        assert busy.status_code == 409
    finally:
        main.browser_mgr.running.pop(pid, None)


def test_portable_cookie_routes_unknown_profile(app_client: TestClient):
    assert app_client.get("/api/profiles/nope/cookies/portable/status").status_code == 404
    assert app_client.post("/api/profiles/nope/cookies/portable/migrate").status_code == 404


def test_portable_cookie_status_reports_corrupt_db_as_400(app_client: TestClient):
    resp = app_client.post("/api/profiles", json={"name": "Corrupt"})
    pid = resp.json()["id"]
    default_dir = Path(resp.json()["user_data_dir"]) / "Default"
    default_dir.mkdir(parents=True, exist_ok=True)
    (default_dir / "Cookies").write_bytes(b"not a sqlite database")
    status_resp = app_client.get(f"/api/profiles/{pid}/cookies/portable/status")
    assert status_resp.status_code == 400


def test_portable_cookie_migration_rolls_back_when_flag_update_fails(
    app_client: TestClient, monkeypatch
):
    resp = app_client.post(
        "/api/profiles",
        json={"name": "Rollback", "portable_cookies": False},
    )
    pid = resp.json()["id"]
    db_path = _cookie_db(Path(resp.json()["user_data_dir"]))
    _insert_cookie(
        db_path, host_key=".example.com", name="sid",
        encrypted_value=_legacy_blob(".example.com", "keep-me"),
    )
    monkeypatch.setattr(main.db, "update_profile", lambda *args, **kwargs: None)

    failed = app_client.post(f"/api/profiles/{pid}/cookies/portable/migrate")
    assert failed.status_code == 500
    assert "rolled back" in failed.json()["detail"]
    status = app_client.get(f"/api/profiles/{pid}/cookies/portable/status").json()
    assert status["legacy"] == 1 and status["portable"] == 0
    assert app_client.get(f"/api/profiles/{pid}").json()["portable_cookies"] is False
    assert bytes(_rows(db_path)[0][5]).startswith(b"v10")


def test_cli_rolls_back_cookies_when_enabling_flag_fails(
    tmp_db: Path, capsys, monkeypatch
):
    profile = db.create_profile("Rollback CLI", portable_cookies=False)
    db_path = _cookie_db(Path(profile["user_data_dir"]))
    _insert_cookie(
        db_path, host_key=".example.com", name="sid",
        encrypted_value=_legacy_blob(".example.com", "cli-rollback"),
    )

    def fail_enable(*args, **kwargs):
        raise portable_cookies.PortableCookieError("flag update failed")

    monkeypatch.setattr(portable_cookies, "_enable_profile_portable", fail_enable)
    code = portable_cookies.main(
        ["--data-dir", str(tmp_db), "--profile", profile["id"]]
    )
    assert code == 1
    assert "rolled back" in capsys.readouterr().err
    assert bytes(_rows(db_path)[0][5]).startswith(b"v10")
    assert db.get_profile(profile["id"])["portable_cookies"] == 0


def test_cli_dry_run_migrates_and_enables_all_selected(tmp_db: Path, capsys):
    with_cookies = db.create_profile("With Cookies", portable_cookies=False)
    without_cookies = db.create_profile("Without Cookies", portable_cookies=False)
    db_path = _cookie_db(Path(with_cookies["user_data_dir"]))
    _insert_cookie(
        db_path, host_key=".example.com", name="sid",
        encrypted_value=_legacy_blob(".example.com", "cli-value"),
    )

    code = portable_cookies.main(
        ["--data-dir", str(tmp_db), "--all", "--enable-portable", "--dry-run"]
    )
    assert code == 0
    assert "DRY-RUN" in capsys.readouterr().out
    assert db.get_profile(with_cookies["id"])["portable_cookies"] == 0
    assert db.get_profile(without_cookies["id"])["portable_cookies"] == 0
    assert bytes(_rows(db_path)[0][5]).startswith(b"v10")

    code = portable_cookies.main(
        ["--data-dir", str(tmp_db), "--all", "--enable-portable"]
    )
    assert code == 0
    assert "portable_cookies enabled" in capsys.readouterr().out
    assert db.get_profile(with_cookies["id"])["portable_cookies"] == 1
    assert db.get_profile(without_cookies["id"])["portable_cookies"] == 1
    assert bytes(_rows(db_path)[0][5]).startswith(b"portable")


def test_cli_refuses_locked_profile(tmp_db: Path, capsys):
    profile = db.create_profile("Locked", portable_cookies=False)
    user_dir = Path(profile["user_data_dir"])
    db_path = _cookie_db(user_dir)
    _insert_cookie(
        db_path, host_key=".example.com", name="sid",
        encrypted_value=_legacy_blob(".example.com", "locked-value"),
    )
    (user_dir / "SingletonLock").symlink_to("other-host-12345")

    code = portable_cookies.main(
        ["--data-dir", str(tmp_db), "--profile", profile["id"], "--enable-portable"]
    )
    assert code == 1
    assert "SingletonLock" in capsys.readouterr().err
    assert bytes(_rows(db_path)[0][5]).startswith(b"v10")
    assert db.get_profile(profile["id"])["portable_cookies"] == 0

    code = portable_cookies.main(
        ["--data-dir", str(tmp_db), "--profile", profile["id"], "--force"]
    )
    assert code == 0
    assert bytes(_rows(db_path)[0][5]).startswith(b"portable")
    assert db.get_profile(profile["id"])["portable_cookies"] == 1

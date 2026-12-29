"""Convert legacy Chromium cookies to CloakBrowser's portable cookie format.

CloakBrowser's ``--fingerprint-portable-cookies`` flag encrypts cookie values
with a fixed, machine-independent key::

    b"portable" || nonce[12] || AES-256-GCM(key, nonce, SHA256(host_key) || value)

The key is ``SHA256(b"cloakbrowser-portable-cookie-key-v1")``; GCM uses no AAD
and the result is nonce || ciphertext || tag. Legacy Linux Chromium cookies use
the ``v10`` format: AES-128-CBC with PBKDF2-HMAC-SHA1("peanuts", "saltysalt", 1),
a 16-byte space IV and the same plaintext layout.

Only ``encrypted_value`` is rewritten; every other cookie column (domain, name,
path, expiry, flags, priority, SameSite, source scheme/port, ...) is preserved.
A consistent SQLite backup is written before any change, and the conversion is
transactional and idempotent.

Run as a standalone tool inside the Manager container or against a copied data
directory::

    python backend/portable_cookies.py --data-dir /data --all --enable-portable --dry-run
    python backend/portable_cookies.py --data-dir /data --profile <id-or-name>
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import os
import sqlite3
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Sequence

from cryptography.hazmat.primitives import padding
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

PORTABLE_PREFIX = b"portable"
LEGACY_PREFIX = b"v10"
PORTABLE_KEY = hashlib.sha256(b"cloakbrowser-portable-cookie-key-v1").digest()
PORTABLE_NONCE_LEN = 12
HOST_HASH_LEN = 32

_LEGACY_KEY = hashlib.pbkdf2_hmac("sha1", b"peanuts", b"saltysalt", 1, 16)
_LEGACY_IV = b" " * 16


class PortableCookieError(RuntimeError):
    """Raised when a cookie database cannot be read or converted safely."""


@dataclass
class CookieStatus:
    exists: bool = False
    total: int = 0
    portable: int = 0
    legacy: int = 0
    plaintext: int = 0
    unsupported: int = 0


@dataclass
class MigrationResult:
    status: CookieStatus
    converted: int = 0
    backup_path: str | None = None
    dry_run: bool = False


def cookies_db_path(user_data_dir: str | Path) -> Path:
    return Path(user_data_dir) / "Default" / "Cookies"


def _classify(encrypted_value: bytes | None, value: str | None) -> str:
    if encrypted_value:
        if encrypted_value.startswith(PORTABLE_PREFIX):
            return "portable"
        if encrypted_value.startswith(LEGACY_PREFIX):
            return "legacy"
        return "unsupported"
    return "plaintext"


def _status_for_rows(rows: Sequence[tuple[Any, ...]]) -> CookieStatus:
    status = CookieStatus(exists=True, total=len(rows))
    for _rowid, _host, _name, value, encrypted_value in rows:
        kind = _classify(bytes(encrypted_value or b""), value)
        setattr(status, kind, getattr(status, kind) + 1)
    return status


def _connect(db_path: Path, *, read_only: bool = False) -> sqlite3.Connection:
    conn: sqlite3.Connection | None = None
    try:
        if read_only:
            conn = sqlite3.connect(
                f"file:{db_path.as_posix()}?mode=ro", uri=True, timeout=5.0
            )
        else:
            conn = sqlite3.connect(str(db_path), timeout=5.0)
        conn.execute("PRAGMA busy_timeout=5000")
        return conn
    except sqlite3.Error as exc:
        if conn is not None:
            conn.close()
        raise PortableCookieError(f"cannot open cookie database {db_path}: {exc}") from exc


def _has_cookies_table(conn: sqlite3.Connection) -> bool:
    return (
        conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='cookies'"
        ).fetchone()
        is not None
    )


def _read_rows(conn: sqlite3.Connection) -> list[tuple[Any, ...]]:
    return conn.execute(
        "SELECT rowid, host_key, name, value, encrypted_value FROM cookies ORDER BY rowid"
    ).fetchall()


def decrypt_legacy(blob: bytes) -> bytes:
    """Decrypt a Chromium Linux ``v10`` cookie into ``SHA256(host_key) || value``."""
    if not blob.startswith(LEGACY_PREFIX):
        raise PortableCookieError("cookie is not in the legacy v10 format")
    body = blob[len(LEGACY_PREFIX):]
    if not body or len(body) % 16:
        raise PortableCookieError("invalid legacy cookie ciphertext length")
    decryptor = Cipher(algorithms.AES(_LEGACY_KEY), modes.CBC(_LEGACY_IV)).decryptor()
    padded = decryptor.update(body) + decryptor.finalize()
    unpadder = padding.PKCS7(128).unpadder()
    try:
        return unpadder.update(padded) + unpadder.finalize()
    except ValueError as exc:
        raise PortableCookieError("invalid legacy cookie padding") from exc


def encrypt_portable(plaintext: bytes, *, nonce: bytes | None = None) -> bytes:
    """Encrypt ``SHA256(host_key) || value`` in CloakBrowser's portable format."""
    nonce = os.urandom(PORTABLE_NONCE_LEN) if nonce is None else nonce
    if len(nonce) != PORTABLE_NONCE_LEN:
        raise ValueError("portable cookie nonce must be 12 bytes")
    return PORTABLE_PREFIX + nonce + AESGCM(PORTABLE_KEY).encrypt(nonce, plaintext, None)


def decrypt_portable(blob: bytes) -> bytes:
    """Decrypt a portable cookie blob back to ``SHA256(host_key) || value``."""
    if not blob.startswith(PORTABLE_PREFIX):
        raise PortableCookieError("cookie is not in the portable format")
    rest = blob[len(PORTABLE_PREFIX):]
    if len(rest) < PORTABLE_NONCE_LEN + 16:
        raise PortableCookieError("portable cookie blob is too short")
    nonce, ciphertext = rest[:PORTABLE_NONCE_LEN], rest[PORTABLE_NONCE_LEN:]
    try:
        return AESGCM(PORTABLE_KEY).decrypt(nonce, ciphertext, None)
    except Exception as exc:
        raise PortableCookieError("portable cookie authentication failed") from exc


def _host_hash(host_key: str) -> bytes:
    return hashlib.sha256(host_key.encode("utf-8")).digest()


def _build_updates(
    rows: Sequence[tuple[Any, ...]],
) -> list[tuple[int, bytes, bytes, bytes]]:
    updates: list[tuple[int, bytes, bytes, bytes]] = []
    for rowid, host_key, name, _value, encrypted_value in rows:
        blob = bytes(encrypted_value or b"")
        if not blob.startswith(LEGACY_PREFIX):
            continue
        try:
            plaintext = decrypt_legacy(blob)
            if len(plaintext) < HOST_HASH_LEN or plaintext[:HOST_HASH_LEN] != _host_hash(str(host_key)):
                raise PortableCookieError("host key hash does not match the decrypted cookie")
            portable = encrypt_portable(plaintext)
            if decrypt_portable(portable) != plaintext:
                raise PortableCookieError("portable cookie round-trip verification failed")
        except PortableCookieError as exc:
            raise PortableCookieError(f"{host_key} {name}: {exc}") from exc
        updates.append((int(rowid), blob, portable, plaintext))
    return updates


def status_for_profile(user_data_dir: str | Path) -> CookieStatus:
    db_path = cookies_db_path(user_data_dir)
    if not db_path.is_file():
        return CookieStatus()
    conn = _connect(db_path, read_only=True)
    try:
        if not _has_cookies_table(conn):
            return CookieStatus(exists=True)
        return _status_for_rows(_read_rows(conn))
    except sqlite3.Error as exc:
        raise PortableCookieError(f"cannot read cookie database: {exc}") from exc
    finally:
        conn.close()


def _backup_cookie_db(profile_id: str, db_path: Path, data_dir: Path) -> Path:
    backup_dir = data_dir / "backups" / "cookies" / profile_id
    stamp = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    backup_path = backup_dir / f"Cookies-{stamp}.bak"
    source: sqlite3.Connection | None = None
    target: sqlite3.Connection | None = None
    try:
        backup_dir.mkdir(parents=True, exist_ok=True)
        source = _connect(db_path, read_only=True)
        target = sqlite3.connect(str(backup_path))
        source.backup(target)
        target.commit()
    except (PortableCookieError, sqlite3.Error, OSError) as exc:
        try:
            backup_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise PortableCookieError(f"could not back up cookie database: {exc}") from exc
    finally:
        if target is not None:
            target.close()
        if source is not None:
            source.close()
    return backup_path


def restore_cookie_backup(backup_path: str | Path, user_data_dir: str | Path) -> None:
    """Restore a cookie database from a backup made by migrate_profile_cookies."""
    source_path = Path(backup_path)
    if not source_path.is_file():
        raise PortableCookieError(f"cookie backup not found: {source_path}")
    db_path = cookies_db_path(user_data_dir)
    source: sqlite3.Connection | None = None
    target: sqlite3.Connection | None = None
    try:
        source = _connect(source_path, read_only=True)
        target = _connect(db_path)
        source.backup(target)
        target.commit()
    except (PortableCookieError, sqlite3.Error, OSError) as exc:
        raise PortableCookieError(f"could not restore cookie database: {exc}") from exc
    finally:
        if target is not None:
            target.close()
        if source is not None:
            source.close()


def migrate_profile_cookies(
    profile_id: str,
    user_data_dir: str | Path,
    data_dir: str | Path,
    *,
    dry_run: bool = False,
) -> MigrationResult:
    """Convert legacy v10 cookies to portable format for one stopped profile.

    ``dry_run`` decrypts and verifies the conversion but writes nothing. A
    backup of the original cookie database is created before the first change.
    """
    db_path = cookies_db_path(user_data_dir)
    if not db_path.is_file():
        return MigrationResult(status=CookieStatus(), dry_run=dry_run)

    conn = _connect(db_path, read_only=True)
    try:
        if not _has_cookies_table(conn):
            return MigrationResult(status=CookieStatus(exists=True), dry_run=dry_run)
        rows = _read_rows(conn)
    except sqlite3.Error as exc:
        raise PortableCookieError(f"cannot read cookie database: {exc}") from exc
    finally:
        conn.close()

    status_before = _status_for_rows(rows)
    updates = _build_updates(rows)
    if not updates:
        return MigrationResult(status=status_before, dry_run=dry_run)
    if dry_run:
        return MigrationResult(status=status_before, converted=len(updates), dry_run=True)

    backup_path = _backup_cookie_db(profile_id, db_path, Path(data_dir))
    conn = _connect(db_path)
    try:
        conn.execute("BEGIN IMMEDIATE")
        current = {int(row[0]): bytes(row[4] or b"") for row in _read_rows(conn)}
        for rowid, old_blob, _portable, _plaintext in updates:
            if current.get(rowid) != old_blob:
                raise PortableCookieError(
                    "cookie database changed during migration; stop the browser and retry"
                )
        for rowid, _old_blob, portable, _plaintext in updates:
            conn.execute(
                "UPDATE cookies SET encrypted_value = ? WHERE rowid = ?",
                (sqlite3.Binary(portable), rowid),
            )
        rows_after = _read_rows(conn)
        by_rowid = {int(row[0]): row for row in rows_after}
        for rowid, _old_blob, _portable, plaintext in updates:
            row = by_rowid.get(rowid)
            if row is None:
                raise PortableCookieError("cookie row disappeared during migration")
            written = bytes(row[4] or b"")
            if not written.startswith(PORTABLE_PREFIX) or decrypt_portable(written) != plaintext:
                raise PortableCookieError("cookie read-back verification failed")
        status_after = _status_for_rows(rows_after)
        conn.commit()
    except sqlite3.Error as exc:
        conn.rollback()
        raise PortableCookieError(f"cannot write cookie database: {exc}") from exc
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()

    return MigrationResult(
        status=status_after,
        converted=len(updates),
        backup_path=str(backup_path),
        dry_run=False,
    )


# ── CLI ──────────────────────────────────────────────────────────────────────


def _default_data_dir() -> Path:
    configured = os.environ.get("CLOAKBROWSER_MANAGER_DATA_DIR") or os.environ.get(
        "CLOAKBROWSER_DATA_DIR"
    )
    return Path(configured) if configured else Path("/data")


def _load_cli_profiles(data_dir: Path) -> list[dict[str, Any]]:
    db_path = data_dir / "profiles.db"
    if not db_path.is_file():
        raise SystemExit(f"profiles database not found: {db_path}")
    conn = None
    try:
        conn = sqlite3.connect(f"file:{db_path.as_posix()}?mode=ro", uri=True)
        conn.row_factory = sqlite3.Row
        rows = conn.execute(
            "SELECT id, name, portable_cookies FROM profiles ORDER BY sort_order ASC, created_at DESC"
        ).fetchall()
        return [dict(row) for row in rows]
    except sqlite3.Error as exc:
        raise SystemExit(f"cannot read profiles database {db_path}: {exc}") from exc
    finally:
        if conn is not None:
            conn.close()


def _enable_profile_portable(data_dir: Path, profile_id: str) -> None:
    db_path = data_dir / "profiles.db"
    now = dt.datetime.now(dt.timezone.utc).isoformat()
    conn = None
    try:
        conn = sqlite3.connect(str(db_path), timeout=5.0)
        cursor = conn.execute(
            "UPDATE profiles SET portable_cookies = 1, updated_at = ? WHERE id = ?",
            (now, profile_id),
        )
        if cursor.rowcount != 1:
            conn.rollback()
            raise PortableCookieError(f"profile row not found: {profile_id}")
        conn.commit()
    except PortableCookieError:
        raise
    except sqlite3.Error as exc:
        raise PortableCookieError(f"cannot enable portable_cookies: {exc}") from exc
    finally:
        if conn is not None:
            conn.close()


def _profile_locked(user_data_dir: Path) -> bool:
    return os.path.lexists(user_data_dir / "SingletonLock")


def _select_profiles(
    profiles: list[dict[str, Any]], selectors: list[str], select_all: bool
) -> list[dict[str, Any]]:
    if select_all:
        return profiles
    selected: list[dict[str, Any]] = []
    seen: set[str] = set()
    for selector in selectors:
        matches = [p for p in profiles if p["id"] == selector or p["name"] == selector]
        if not matches:
            raise SystemExit(f"profile not found: {selector}")
        if len(matches) > 1:
            raise SystemExit(
                f"profile name is ambiguous: {selector} (use the profile id instead)"
            )
        profile = matches[0]
        if profile["id"] not in seen:
            seen.add(profile["id"])
            selected.append(profile)
    return selected


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Convert legacy v10 Chromium cookies to CloakBrowser portable format."
    )
    parser.add_argument(
        "--data-dir",
        type=Path,
        default=None,
        help="Manager data directory (default: CLOAKBROWSER_MANAGER_DATA_DIR or /data)",
    )
    parser.add_argument(
        "--profile",
        action="append",
        default=[],
        metavar="ID_OR_NAME",
        help="Profile id or exact name to migrate (repeatable)",
    )
    parser.add_argument("--all", action="store_true", help="Migrate every profile")
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Check and report what would change without writing anything",
    )
    parser.add_argument(
        "--enable-portable",
        action="store_true",
        help="Set portable_cookies for selected profiles even when they have no legacy cookies",
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="Ignore a SingletonLock left in a profile directory (use only when stopped)",
    )
    args = parser.parse_args(argv)

    if args.all and args.profile:
        parser.error("choose either --all or --profile, not both")
    if not args.all and not args.profile:
        parser.error("select profiles with --all or --profile")

    data_dir = (args.data_dir or _default_data_dir()).expanduser()
    profiles = _load_cli_profiles(data_dir)
    selected = _select_profiles(profiles, args.profile, args.all)

    failed = 0
    total_converted = 0
    total_enabled = 0
    for profile in selected:
        profile_id = profile["id"]
        name = profile["name"]
        label = f"{name} ({profile_id})"
        user_data_dir = data_dir / "profiles" / profile_id
        if not args.force and _profile_locked(user_data_dir):
            print(
                f"ERROR {label}: profile appears to be running (SingletonLock); stop it first or pass --force",
                file=sys.stderr,
            )
            failed += 1
            continue
        try:
            result = migrate_profile_cookies(
                profile_id, user_data_dir, data_dir, dry_run=args.dry_run
            )
        except PortableCookieError as exc:
            print(f"ERROR {label}: {exc}", file=sys.stderr)
            failed += 1
            continue

        should_enable = bool(args.enable_portable or result.converted)
        flag_changed = False
        if not args.dry_run and should_enable and not profile["portable_cookies"]:
            try:
                _enable_profile_portable(data_dir, profile_id)
            except PortableCookieError as exc:
                rollback_note = ""
                if result.backup_path:
                    try:
                        restore_cookie_backup(result.backup_path, user_data_dir)
                        rollback_note = "; cookie conversion rolled back"
                    except PortableCookieError as restore_exc:
                        rollback_note = (
                            f"; rollback failed: {restore_exc}; backup={result.backup_path}"
                        )
                print(f"ERROR {label}: {exc}{rollback_note}", file=sys.stderr)
                failed += 1
                continue
            flag_changed = True
            total_enabled += 1

        status = result.status
        counts = (
            f"total={status.total} portable={status.portable} legacy={status.legacy} "
            f"plaintext={status.plaintext} unsupported={status.unsupported}"
        )
        if args.dry_run:
            action = f"would convert {result.converted}" if result.converted else "nothing to convert"
            if should_enable and not profile["portable_cookies"]:
                action += ", would enable portable_cookies"
            print(f"DRY-RUN {label}: {action}; {counts}")
        else:
            parts = [f"converted {result.converted}"]
            if result.backup_path:
                parts.append(f"backup={result.backup_path}")
            if flag_changed:
                parts.append("portable_cookies enabled")
            print(f"OK {label}: {', '.join(parts)}; {counts}")
        total_converted += result.converted

    if not args.dry_run:
        print(
            f"Summary: profiles={len(selected)} converted={total_converted} "
            f"flags_enabled={total_enabled} failed={failed}"
        )
    else:
        print(f"Summary: profiles={len(selected)} failed={failed} (dry run)")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())

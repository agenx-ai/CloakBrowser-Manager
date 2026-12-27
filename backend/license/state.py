"""State file (v2) persistence: local Ed25519 keypair and per-version TableKeys."""

from __future__ import annotations

import json
import os
import tempfile
import time
from pathlib import Path

from .crypto import ed25519_gen
from .errors import LicenseError


def now_utc_str(offset_s: int = 0) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(time.time() + offset_s))


def version_key(version: str):
    try:
        return tuple(int(part) for part in version.split("."))
    except ValueError:
        return (0,)


def normalize_state(state: dict) -> dict:
    """Migrate a v1 state dict into the v2 kernels dictionary in place."""
    if not isinstance(state.get("kernels"), dict):
        state["kernels"] = {}
    legacy_version = state.pop("version", None)
    legacy_key = state.pop("table_key", None)
    if legacy_version and legacy_key and legacy_version not in state["kernels"]:
        state["kernels"][legacy_version] = {
            "table_key": legacy_key,
            "platform": state.get("platform"),
            "fetched_at": state.get("created_at"),
        }
    return state


def load_state(path: str | os.PathLike, *, missing_ok: bool = False) -> dict:
    state_path = Path(path)
    if not state_path.exists():
        if missing_ok:
            return {"kernels": {}}
        raise LicenseError(f"state file does not exist: {state_path}")
    try:
        with state_path.open("r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError) as exc:
        raise LicenseError(f"cannot read state file {state_path}: {exc}") from exc
    if not isinstance(data, dict):
        raise LicenseError(f"state file {state_path} is not a JSON object")
    return normalize_state(data)


def load_state_or_new(path: str | os.PathLike) -> dict:
    return load_state(path, missing_ok=True)


def save_state(path: str | os.PathLike, state: dict) -> None:
    state_path = Path(path)
    normalize_state(state)
    state_path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        dir=str(state_path.parent), prefix=f".{state_path.name}.", suffix=".tmp"
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(state, handle, indent=2, ensure_ascii=False)
            handle.write("\n")
        os.chmod(tmp_name, 0o600)
        os.replace(tmp_name, state_path)
    except BaseException:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def ensure_local_keypair(state: dict):
    """Return (sk_raw, pk_raw), generating the keypair once and persisting it."""
    sk_hex = state.get("local_ed25519_sk")
    pk_hex = state.get("local_ed25519_pk")
    if sk_hex and pk_hex:
        return bytes.fromhex(sk_hex), bytes.fromhex(pk_hex)
    _sk, sk_raw, pk_raw = ed25519_gen()
    state["local_ed25519_sk"] = sk_raw.hex()
    state["local_ed25519_pk"] = pk_raw.hex()
    state.setdefault("created_at", now_utc_str())
    return sk_raw, pk_raw


def state_entry(state: dict, version: str, *, required: bool = True):
    entry = state.get("kernels", {}).get(version)
    if entry is None and required:
        known = ", ".join(sorted(state.get("kernels", {}), key=version_key)) or "(empty)"
        raise LicenseError(
            f"state has no TableKey for version {version}; known versions: {known}"
        )
    return entry


def pick_default_version(state: dict):
    versions = sorted(state.get("kernels", {}), key=version_key)
    return versions[-1] if versions else None

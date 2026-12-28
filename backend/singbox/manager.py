"""sing-box process manager: one configured instance = one process."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import shutil
import socket
import time
from pathlib import Path

from .config import (
    SingboxConfigError,
    apply_upstream_proxy,
    normalize_config,
)

logger = logging.getLogger("cloakbrowser.manager.singbox")

_SAFE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,80}$")


class SingboxError(RuntimeError):
    """A sing-box process or configuration operation failed."""


def _iso_now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


class SingboxManager:
    def __init__(self, data_dir_provider):
        self._data_dir_provider = data_dir_provider
        self._lock = asyncio.Lock()
        self._procs: dict[str, dict] = {}
        self._last_exits: dict[str, dict] = {}

    # ── Paths / binary ────────────────────────────────────────────────────

    @property
    def root(self) -> Path:
        return Path(self._data_dir_provider()) / "singbox"

    def work_dir(self, config_id: str) -> Path:
        if not _SAFE_ID_RE.fullmatch(config_id or ""):
            raise SingboxError("invalid sing-box config id")
        return self.root / config_id

    def config_path(self, config_id: str) -> Path:
        return self.work_dir(config_id) / "config.json"

    def log_path(self, config_id: str) -> Path:
        return self.work_dir(config_id) / "singbox.log"

    def binary_path(self) -> str | None:
        configured = os.environ.get("SINGBOX_BINARY")
        candidates: list[str | None] = []
        if configured:
            candidates.append(configured)
        candidates.append(shutil.which("sing-box"))
        candidates.append("/usr/local/bin/sing-box")
        for candidate in candidates:
            if candidate and Path(candidate).is_file() and os.access(candidate, os.X_OK):
                return str(candidate)
        return None

    def binary_available(self) -> bool:
        return self.binary_path() is not None

    # ── Port helpers ──────────────────────────────────────────────────────

    @staticmethod
    def _port_bindable(port: int) -> bool:
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                sock.bind(("127.0.0.1", port))
            return True
        except OSError:
            return False

    @staticmethod
    async def _port_open(port: int, timeout: float = 0.25) -> bool:
        try:
            reader, writer = await asyncio.wait_for(
                asyncio.open_connection("127.0.0.1", port), timeout=timeout
            )
            writer.close()
            try:
                await writer.wait_closed()
            except Exception:
                pass
            return True
        except Exception:
            return False

    def allocate_local_port(self, existing_ports: set[int] | None = None) -> int:
        """Pick a free loopback port not already assigned to another config."""
        existing = set(existing_ports or ())
        for port in range(20000, 30000):
            if port in existing or port in (8080, 18081):
                continue
            if self._port_bindable(port):
                return port
        raise SingboxError("no free local port found in 20000-29999")

    # ── Runtime helpers ───────────────────────────────────────────────────

    def _read_log_tail(self, config_id: str, lines: int = 200) -> list[str]:
        path = self.log_path(config_id)
        try:
            data = path.read_bytes()
        except OSError:
            return []
        tail = data[-128 * 1024:].decode("utf-8", "replace")
        all_lines = tail.splitlines()
        if lines <= 0:
            return []
        return all_lines[-lines:]

    def _prune_dead_locked(self, config_id: str) -> None:
        entry = self._procs.get(config_id)
        if not entry:
            return
        proc = entry["proc"]
        if proc.returncode is not None:
            self._last_exits[config_id] = {
                "exit_code": proc.returncode,
                "exited_at": _iso_now(),
                "log_tail": self._read_log_tail(config_id, 20),
            }
            self._procs.pop(config_id, None)

    def _write_config(self, config_id: str, normalized: dict) -> Path:
        work = self.work_dir(config_id)
        work.mkdir(parents=True, exist_ok=True)
        path = self.config_path(config_id)
        tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
        tmp.write_text(json.dumps(normalized, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp, path)
        return path

    # ── Start / stop ──────────────────────────────────────────────────────

    async def _start_locked(self, config_id: str, row: dict | None = None) -> dict:
        self._prune_dead_locked(config_id)
        existing = self._procs.get(config_id)
        if existing and existing["proc"].returncode is None:
            return self._runtime_status_locked(config_id)

        from .. import database as db

        if row is None:
            row = db.get_singbox_config(config_id)
        if row is None:
            raise SingboxError(f"sing-box config {config_id} not found")

        binary = self.binary_path()
        if not binary:
            raise SingboxError(
                "sing-box binary not found; install sing-box or set SINGBOX_BINARY"
            )
        port = int(row["local_port"])
        try:
            normalized = normalize_config(row["config"], port)
            normalized = apply_upstream_proxy(normalized)
        except SingboxConfigError as exc:
            raise SingboxError(str(exc)) from exc

        if not self._port_bindable(port):
            raise SingboxError(
                f"local port {port} is already in use; stop the process using it or change the port"
            )

        config_path = self._write_config(config_id, normalized)
        work = self.work_dir(config_id)
        log_path = self.log_path(config_id)
        log_path.parent.mkdir(parents=True, exist_ok=True)
        with open(log_path, "ab", buffering=0) as log_handle:
            log_handle.write(
                f"\n--- start {_iso_now()} port={port} ---\n".encode("utf-8")
            )
            try:
                proc = await asyncio.create_subprocess_exec(
                    binary,
                    "run",
                    "-c",
                    str(config_path),
                    "--directory",
                    str(work),
                    stdin=asyncio.subprocess.DEVNULL,
                    stdout=log_handle,
                    stderr=asyncio.subprocess.STDOUT,
                )
            except OSError as exc:
                raise SingboxError(f"failed to start sing-box: {exc}") from exc

        entry = {
            "proc": proc,
            "port": port,
            "started_at": _iso_now(),
            "config_path": str(config_path),
            "log_path": str(log_path),
        }
        self._procs[config_id] = entry
        self._last_exits.pop(config_id, None)

        deadline = time.monotonic() + 5.0
        ready = False
        while time.monotonic() < deadline:
            if proc.returncode is not None:
                break
            if await self._port_open(port):
                ready = True
                break
            await asyncio.sleep(0.1)
        if not ready:
            if proc.returncode is None:
                proc.terminate()
                try:
                    await asyncio.wait_for(proc.wait(), timeout=3.0)
                except asyncio.TimeoutError:
                    proc.kill()
                    await proc.wait()
            self._procs.pop(config_id, None)
            code = proc.returncode
            tail = self._read_log_tail(config_id, 15)
            detail = "\n".join(tail[-8:])
            raise SingboxError(
                f"sing-box did not listen on 127.0.0.1:{port}"
                + (f" (exit code {code})" if code is not None else " within 5s")
                + (f": {detail}" if detail else "")
            )
        logger.info(
            "Started sing-box config %s (pid=%s port=%s)", config_id, proc.pid, port
        )
        return self._runtime_status_locked(config_id)

    async def _stop_locked(self, config_id: str) -> bool:
        entry = self._procs.pop(config_id, None)
        if entry is None:
            return False
        proc = entry["proc"]
        if proc.returncode is None:
            proc.terminate()
            try:
                await asyncio.wait_for(proc.wait(), timeout=5.0)
            except asyncio.TimeoutError:
                proc.kill()
                await proc.wait()
        self._last_exits[config_id] = {
            "exit_code": proc.returncode,
            "exited_at": _iso_now(),
            "log_tail": self._read_log_tail(config_id, 20),
        }
        logger.info("Stopped sing-box config %s (pid=%s)", config_id, proc.pid)
        return True

    async def start(self, config_id: str, row: dict | None = None) -> dict:
        async with self._lock:
            return await self._start_locked(config_id, row=row)

    async def stop(self, config_id: str) -> dict:
        async with self._lock:
            await self._stop_locked(config_id)
            return self.status(config_id)

    async def restart(self, config_id: str, row: dict | None = None) -> dict:
        async with self._lock:
            await self._stop_locked(config_id)
            return await self._start_locked(config_id, row=row)

    async def ensure_running(self, config_id: str) -> int:
        async with self._lock:
            self._prune_dead_locked(config_id)
            entry = self._procs.get(config_id)
            if entry and entry["proc"].returncode is None:
                return int(entry["port"])
            runtime = await self._start_locked(config_id)
            return int(runtime["port"])

    # ── Status / logs / recovery ──────────────────────────────────────────

    def _runtime_status_locked(self, config_id: str) -> dict:
        entry = self._procs.get(config_id)
        if entry and entry["proc"].returncode is None:
            return {
                "status": "running",
                "pid": entry["proc"].pid,
                "port": entry["port"],
                "started_at": entry["started_at"],
                "config_path": entry["config_path"],
                "log_path": entry["log_path"],
                "exit_code": None,
                "last_error": None,
            }
        last_exit = self._last_exits.get(config_id) or {}
        return {
            "status": "stopped",
            "pid": None,
            "port": None,
            "started_at": None,
            "config_path": str(self.config_path(config_id)),
            "log_path": str(self.log_path(config_id)),
            "exit_code": last_exit.get("exit_code"),
            "last_error": None,
        }

    def status(self, config_id: str) -> dict:
        self._prune_dead_locked(config_id)
        return self._runtime_status_locked(config_id)

    def switch_status(self, config_id: str, new_port: int) -> dict:
        """Keep the last stopped status coherent after a DB port update."""
        last_exit = self._last_exits.get(config_id) or {}
        return {
            "status": "stopped",
            "pid": None,
            "port": None,
            "started_at": None,
            "config_path": str(self.config_path(config_id)),
            "log_path": str(self.log_path(config_id)),
            "exit_code": last_exit.get("exit_code"),
            "last_error": None,
        }

    def logs(self, config_id: str, lines: int = 200) -> list[str]:
        lines = max(1, min(int(lines), 2000))
        return self._read_log_tail(config_id, lines)

    async def recover_auto_start(self) -> None:
        from .. import database as db

        try:
            configs = db.list_singbox_configs()
        except Exception as exc:
            logger.warning("Could not list sing-box configs for auto-start: %s", exc)
            return
        for row in configs:
            if not row.get("auto_start"):
                continue
            try:
                await self.start(row["id"], row=row)
            except Exception as exc:
                logger.error(
                    "Auto-start failed for sing-box config %s (%s): %s",
                    row.get("name"),
                    row["id"],
                    exc,
                )

    async def shutdown(self) -> None:
        async with self._lock:
            for config_id in list(self._procs):
                await self._stop_locked(config_id)

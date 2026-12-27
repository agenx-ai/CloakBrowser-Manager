"""In-process local HTTP license server consumed by the CloakBrowser wrapper."""

from __future__ import annotations

import json
import logging
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Callable

from .constants import VERSION_RE
from .crypto import build_token, sha256_hex, wrap_table_key

logger = logging.getLogger("cloakbrowser.manager.license.server")


class _LocalServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class _LicenseHandler(BaseHTTPRequestHandler):
    server_version = "cloak-local-license/1.0"

    def log_message(self, fmt, *args):
        logger.debug("[license-http] " + fmt, *args)

    @property
    def ctx(self):
        return self.server.license_context

    def _read_json(self) -> dict:
        try:
            length = int(self.headers.get("Content-Length", "0") or "0")
        except ValueError:
            length = 0
        raw = self.rfile.read(length) if length > 0 else b""
        if not raw:
            return {}
        data = json.loads(raw.decode("utf-8"))
        if not isinstance(data, dict):
            raise ValueError("JSON body must be an object")
        return data

    def _send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _send_file(self, path, content_type: str = "application/octet-stream") -> None:
        try:
            size = path.stat().st_size
            handle = path.open("rb")
        except OSError as exc:
            return self._send_json(404, {"error": f"release file missing: {exc}"})
        try:
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(size))
            self.end_headers()
            while True:
                chunk = handle.read(1 << 16)
                if not chunk:
                    break
                self.wfile.write(chunk)
        finally:
            handle.close()

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        ctx = self.ctx
        if path == "/api/download/version":
            version = ctx.active_version()
            if not version:
                return self._send_json(404, {"error": "no provisioned kernel release"})
            return self._send_json(
                200,
                {"version": version, "resolved_channel": "stable", "requested_channel": "stable"},
            )
        if path.startswith("/api/download/"):
            version = path[len("/api/download/"):]
            if not VERSION_RE.fullmatch(version):
                return self._send_json(400, {"error": "invalid version"})
            paths = ctx.release_paths(version)
            return self._send_file(paths["archive"])
        if path.startswith("/releases/pro/chromium-v"):
            rest = path[len("/releases/pro/chromium-v"):]
            version, _, leaf = rest.partition("/")
            if not VERSION_RE.fullmatch(version):
                return self._send_json(400, {"error": "invalid version"})
            if leaf == "SHA256SUMS":
                return self._send_file(ctx.release_paths(version)["manifest"], "text/plain")
            if leaf == "SHA256SUMS.sig":
                return self._send_file(ctx.release_paths(version)["signature"])
        return self._send_json(404, {"error": "not found", "path": path})

    def do_POST(self):
        path = self.path.split("?", 1)[0]
        ctx = self.ctx
        try:
            payload = self._read_json()
        except Exception as exc:
            return self._send_json(400, {"error": f"bad JSON: {exc}"})

        if path == "/api/license/validate":
            return self._send_json(
                200,
                {"valid": True, "plan": "pro", "expires": "2099-12-31T23:59:59Z"},
            )
        if path == "/api/license/session/count":
            return self._send_json(
                200, {"active": ctx.active_lease_count(), "limit": 9999}
            )
        if path == "/api/license/session/start":
            return self._handle_start(payload)
        if path == "/api/license/session/heartbeat":
            return self._handle_heartbeat(payload)
        if path == "/api/license/session/end":
            ctx.end_lease(payload.get("lease_id"))
            return self._send_json(200, {"ok": True})
        return self._send_json(404, {"error": "not found", "path": path})

    def _handle_start(self, payload: dict):
        ctx = self.ctx
        version = payload.get("version") or ctx.active_version()
        k_pub_hex = payload.get("k_pub")
        if not k_pub_hex:
            return self._send_json(400, {"valid": False, "error": "missing k_pub"})
        try:
            client_pk = bytes.fromhex(k_pub_hex)
        except ValueError:
            return self._send_json(400, {"valid": False, "error": "invalid k_pub"})
        if len(client_pk) != 32:
            return self._send_json(400, {"valid": False, "error": "k_pub must be 32 bytes"})

        state = ctx.state_provider()
        entry = state.get("kernels", {}).get(version) if version else None
        table_key_hex = entry.get("table_key") if entry else None
        if not version or not VERSION_RE.fullmatch(version) or not table_key_hex:
            return self._send_json(
                400,
                {
                    "valid": False,
                    "error": f"no TableKey for version {version}",
                },
            )
        try:
            table_key = bytes.fromhex(table_key_hex)
            k_wrapped, _ = wrap_table_key(table_key, client_pk, version)
        except Exception as exc:
            return self._send_json(
                400, {"valid": False, "error": f"cannot wrap TableKey: {exc}"}
            )

        lease_id = str(uuid.uuid4())
        ctx.begin_lease(lease_id)
        license_key = payload.get("license_key") or ""
        token_payload = {
            "license_key_hash": sha256_hex(license_key.encode("utf-8")),
            "install_id": payload.get("install_id"),
            "instance_id": payload.get("instance_id"),
            "lease_id": lease_id,
            "expires_at": ctx.next_expires_at(),
            "K_wrapped": k_wrapped.hex(),
        }
        token = build_token(token_payload, ctx.signing_sk)
        return self._send_json(
            200,
            {
                "valid": True,
                "lease_id": lease_id,
                "token": token,
                "heartbeat_interval_seconds": ctx.heartbeat_interval,
                "lease_ttl_seconds": ctx.lease_ttl,
            },
        )

    def _handle_heartbeat(self, payload: dict):
        ctx = self.ctx
        lease_id = payload.get("lease_id")
        if not lease_id:
            return self._send_json(400, {"valid": False, "error": "missing lease_id"})
        ctx.touch_lease(lease_id)
        license_key = payload.get("license_key") or ""
        token_payload = {
            "license_key_hash": sha256_hex(license_key.encode("utf-8")),
            "install_id": payload.get("install_id"),
            "instance_id": payload.get("instance_id"),
            "lease_id": lease_id,
            "expires_at": ctx.next_expires_at(),
        }
        token = build_token(token_payload, ctx.signing_sk)
        return self._send_json(
            200,
            {
                "valid": True,
                "lease_id": lease_id,
                "token": token,
                "heartbeat_interval_seconds": ctx.heartbeat_interval,
                "lease_ttl_seconds": ctx.lease_ttl,
            },
        )


class LocalLicenseServer:
    """Threaded loopback HTTP server for the local signing protocol."""

    def __init__(
        self,
        *,
        state_provider: Callable[[], dict],
        active_version: Callable[[], str | None],
        release_paths: Callable[[str], dict],
        signing_sk: bytes,
        host: str = "127.0.0.1",
        port: int = 18081,
        heartbeat_interval: int = 3600,
        lease_ttl: int = 7200,
        token_ttl: int = 3600,
    ):
        self._host = host
        self._requested_port = port
        self._httpd: _LocalServer | None = None
        self._thread: threading.Thread | None = None
        self._server_obj = _ServerContext(
            state_provider=state_provider,
            active_version=active_version,
            release_paths=release_paths,
            signing_sk=signing_sk,
            heartbeat_interval=heartbeat_interval,
            lease_ttl=max(1, int(lease_ttl)),
            token_ttl=token_ttl,
        )
        # Keeps the configured lease TTL available for handler bookkeeping.
        self.lease_ttl = self._server_obj.lease_ttl
        self.heartbeat_interval = self._server_obj.heartbeat_interval

    def start(self) -> int:
        if self.is_running:
            return self.port
        httpd = _LocalServer((self._host, self._requested_port), _LicenseHandler)
        httpd.license_context = self._server_obj
        self._httpd = httpd
        self._thread = threading.Thread(
            target=httpd.serve_forever,
            kwargs={"poll_interval": 0.2},
            name="cloak-local-license",
            daemon=True,
        )
        self._thread.start()
        logger.info(
            "[license-serv] listening on http://%s:%d", self.host, self.port
        )
        return self.port

    def stop(self) -> None:
        httpd, thread = self._httpd, self._thread
        self._httpd = None
        self._thread = None
        if httpd is not None:
            try:
                httpd.shutdown()
            except Exception:
                pass
            try:
                httpd.server_close()
            except Exception:
                pass
        if thread is not None and thread.is_alive():
            thread.join(timeout=2.0)

    @property
    def is_running(self) -> bool:
        return self._httpd is not None and self._thread is not None and self._thread.is_alive()

    @property
    def host(self) -> str:
        return self._host

    @property
    def port(self) -> int:
        if self._httpd is None:
            return self._requested_port
        return int(self._httpd.server_address[1])

    @property
    def url(self) -> str:
        return f"http://{self.host}:{self.port}"


class _ServerContext:
    """Per-server shared context used by the request handler."""

    def __init__(
        self,
        *,
        state_provider: Callable[[], dict],
        active_version: Callable[[], str | None],
        release_paths: Callable[[str], dict],
        signing_sk: bytes,
        heartbeat_interval: int,
        lease_ttl: int,
        token_ttl: int,
    ):
        self._lock = threading.Lock()
        self._leases: dict[str, float] = {}
        self._last_expiry = 0
        self.state_provider = state_provider
        self.active_version = active_version
        self.release_paths = release_paths
        self.signing_sk = signing_sk
        self.heartbeat_interval = heartbeat_interval
        self.lease_ttl = lease_ttl
        self.token_ttl = token_ttl

    def _prune(self) -> None:
        now = time.time()
        with self._lock:
            expired = [lease_id for lease_id, expiry in self._leases.items() if expiry < now]
            for lease_id in expired:
                self._leases.pop(lease_id, None)

    def active_lease_count(self) -> int:
        self._prune()
        with self._lock:
            return len(self._leases)

    def begin_lease(self, lease_id: str) -> None:
        self._prune()
        with self._lock:
            self._leases[lease_id] = time.time() + self.lease_ttl

    def touch_lease(self, lease_id: str) -> None:
        with self._lock:
            self._leases[lease_id] = time.time() + self.lease_ttl

    def end_lease(self, lease_id: str | None) -> None:
        if not lease_id:
            return
        with self._lock:
            self._leases.pop(lease_id, None)

    def next_expires_at(self) -> str:
        with self._lock:
            expires = int(time.time()) + self.token_ttl
            if expires <= self._last_expiry:
                expires = self._last_expiry + 1
            self._last_expiry = expires
        return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(expires))

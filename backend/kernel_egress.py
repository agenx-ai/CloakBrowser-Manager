"""Probe the running Chromium kernel's real egress IP through CDP.

The probe reuses an existing page target and issues ``Network.loadNetworkResource``
through the kernel's network service, so proxy/transparent-proxy/sing-box routing
and DNS are exercised without opening tabs, navigating, or running page scripts.
"""

from __future__ import annotations

import asyncio
import base64
import ipaddress
import json
import logging
import re
import time
from typing import Any, Sequence

import httpx
import websockets

logger = logging.getLogger("cloakbrowser.manager")

ECHO_URLS = (
    "https://api.ipify.org?format=json",
    "https://checkip.amazonaws.com",
    "https://ifconfig.me/ip",
)
DEFAULT_PROBE_TIMEOUT = 15.0
_MAX_BODY_BYTES = 64 * 1024
_IPV4_RE = re.compile(r"\b(?:\d{1,3}\.){3}\d{1,3}\b")


def _is_ip(value: str) -> bool:
    try:
        ipaddress.ip_address(value)
    except ValueError:
        return False
    return True


def extract_exit_ip(body: str) -> str | None:
    """Parse an exit IP from JSON or plain-text echo responses."""
    text = body.strip()
    if not text:
        return None
    try:
        parsed = json.loads(text)
    except ValueError:
        parsed = None
    if isinstance(parsed, dict):
        candidate = parsed.get("ip")
        if isinstance(candidate, str) and _is_ip(candidate.strip()):
            return candidate.strip()
    first_line = text.splitlines()[0].strip()
    if _is_ip(first_line):
        return first_line
    match = _IPV4_RE.search(text)
    if match and _is_ip(match.group(0)):
        return match.group(0)
    return None


def select_page_target(targets: list[dict[str, Any]]) -> dict[str, Any] | None:
    """Pick an existing page target, preferring a neutral blank tab."""
    pages = [
        target
        for target in targets
        if isinstance(target, dict)
        and target.get("type") == "page"
        and target.get("webSocketDebuggerUrl")
    ]
    if not pages:
        return None
    for url in ("about:blank", "chrome://newtab/", "chrome://newtab"):
        for target in pages:
            if target.get("url") == url:
                return target
    return pages[0]


class _CDPConnection:
    def __init__(self, ws: Any):
        self._ws = ws
        self._next_id = 0

    async def call(
        self, method: str, params: dict[str, Any] | None = None, *, timeout: float = 8.0
    ) -> dict[str, Any]:
        self._next_id += 1
        message_id = self._next_id
        await self._ws.send(
            json.dumps({"id": message_id, "method": method, "params": params or {}})
        )
        while True:
            raw = await asyncio.wait_for(self._ws.recv(), timeout=timeout)
            if isinstance(raw, bytes):
                raw = raw.decode("utf-8", "replace")
            message = json.loads(raw)
            if message.get("id") != message_id:
                continue
            if "error" in message:
                detail = message["error"]
                if isinstance(detail, dict):
                    detail = detail.get("message") or detail
                raise RuntimeError(f"CDP {method} failed: {detail}")
            return message.get("result") or {}


async def _read_stream(cdp: _CDPConnection, handle: str | None) -> str:
    if not handle:
        return ""
    chunks: list[str] = []
    total = 0
    try:
        for _ in range(64):
            result = await cdp.call("IO.read", {"handle": handle})
            data = result.get("data") or ""
            if result.get("base64Encoded") and data:
                data = base64.b64decode(data).decode("utf-8", "replace")
            chunks.append(data)
            total += len(data)
            if result.get("eof") or not data or total >= _MAX_BODY_BYTES:
                break
    finally:
        try:
            await cdp.call("IO.close", {"handle": handle})
        except Exception:
            pass
    return "".join(chunks)


async def _fetch_targets(cdp_port: int) -> list[dict[str, Any]]:
    async with httpx.AsyncClient() as client:
        response = await client.get(
            f"http://127.0.0.1:{cdp_port}/json/list", timeout=5.0
        )
        response.raise_for_status()
        data = response.json()
    return data if isinstance(data, list) else []


async def _probe_on_target(
    ws_url: str, echo_urls: Sequence[str]
) -> dict[str, Any]:
    started = time.monotonic()
    try:
        async with websockets.connect(
            ws_url,
            max_size=None,
            ping_interval=None,
            ping_timeout=None,
            open_timeout=5.0,
        ) as ws:
            cdp = _CDPConnection(ws)
            tree = await cdp.call("Page.getFrameTree")
            frame_id = tree["frameTree"]["frame"]["id"]
            last_error = ""
            for url in echo_urls:
                try:
                    loaded = await cdp.call(
                        "Network.loadNetworkResource",
                        {
                            "frameId": frame_id,
                            "url": url,
                            "options": {
                                "disableCache": True,
                                "includeCredentials": False,
                            },
                        },
                    )
                    resource = loaded.get("resource") or {}
                    if not resource.get("success"):
                        last_error = f"{url}: request failed"
                        continue
                    status = resource.get("httpStatusCode")
                    if status != 200:
                        last_error = f"{url}: HTTP {status}"
                        continue
                    body = await _read_stream(cdp, resource.get("stream"))
                    ip = extract_exit_ip(body)
                    if not ip:
                        last_error = f"{url}: no IP in response"
                        continue
                    return {
                        "ok": True,
                        "ip": ip,
                        "latency_ms": round((time.monotonic() - started) * 1000),
                    }
                except Exception as exc:
                    last_error = f"{url}: {exc}"
            return {
                "ok": False,
                "error": (
                    f"Could not determine kernel exit IP: {last_error}"
                    if last_error
                    else "Could not determine kernel exit IP"
                ),
            }
    except Exception as exc:
        logger.warning("Kernel egress probe failed: %s", exc)
        return {"ok": False, "error": f"Kernel egress probe failed: {exc}"}


async def probe_kernel_egress(
    cdp_port: int,
    *,
    timeout: float = DEFAULT_PROBE_TIMEOUT,
    echo_urls: Sequence[str] = ECHO_URLS,
) -> dict[str, Any]:
    """Return the exit IP observed by the running kernel's network service."""
    try:
        targets = await _fetch_targets(cdp_port)
    except Exception as exc:
        logger.warning("Kernel egress target lookup failed: %s", exc)
        return {"ok": False, "error": f"Could not inspect the running kernel: {exc}"}
    target = select_page_target(targets)
    if target is None:
        return {"ok": False, "error": "No page target available in the running kernel"}
    ws_url = str(target.get("webSocketDebuggerUrl") or "")
    if not ws_url:
        return {"ok": False, "error": "No page target available in the running kernel"}
    try:
        return await asyncio.wait_for(
            _probe_on_target(ws_url, echo_urls), timeout=timeout
        )
    except asyncio.TimeoutError:
        return {"ok": False, "error": "Kernel egress probe timed out"}

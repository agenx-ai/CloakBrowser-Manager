"""Tests for the CDP-based kernel egress probe."""

from __future__ import annotations

import asyncio
import json
from unittest.mock import AsyncMock

import pytest

from backend import kernel_egress as ke


def test_extract_exit_ip_parses_json_and_plain_text():
    assert ke.extract_exit_ip('{"ip":"203.0.113.7"}') == "203.0.113.7"
    assert ke.extract_exit_ip("198.51.100.2\n") == "198.51.100.2"
    assert ke.extract_exit_ip("2001:db8::1\n") == "2001:db8::1"
    assert ke.extract_exit_ip("no address here") is None


def test_select_page_target_prefers_blank_page():
    targets = [
        {"type": "service_worker", "url": "https://example.com", "webSocketDebuggerUrl": "ws://sw"},
        {"type": "page", "url": "https://example.com", "webSocketDebuggerUrl": "ws://page1"},
        {"type": "page", "url": "about:blank", "webSocketDebuggerUrl": "ws://blank"},
    ]
    assert ke.select_page_target(targets)["url"] == "about:blank"
    assert ke.select_page_target([{"type": "service_worker", "webSocketDebuggerUrl": "ws://sw"}]) is None


class _FakeCDPWebSocket:
    def __init__(self, *, responses):
        self._queue: asyncio.Queue[str] = asyncio.Queue()
        self.calls: list[tuple[str, dict]] = []
        self._responses = responses
        self._io_reads = 0

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        return False

    async def send(self, raw: str):
        message = json.loads(raw)
        method = message["method"]
        params = message.get("params") or {}
        self.calls.append((method, params))
        if method == "Page.getFrameTree":
            result = {"frameTree": {"frame": {"id": "frame-1"}}}
        elif method == "Network.loadNetworkResource":
            result = self._responses(params["url"])
        elif method == "IO.read":
            self._io_reads += 1
            if self._io_reads == 1:
                result = {"data": '{"ip":"203.0.113.9"}', "eof": False}
            else:
                result = {"data": "", "eof": True}
        elif method == "IO.close":
            result = {}
        else:
            result = {}
        await self._queue.put(json.dumps({"id": message["id"], "result": result}))

    async def recv(self):
        return await self._queue.get()


@pytest.mark.asyncio
async def test_probe_kernel_egress_uses_existing_page_network(monkeypatch):
    fake_ws = _FakeCDPWebSocket(
        responses=lambda url: {
            "resource": {"success": True, "httpStatusCode": 200, "stream": "7"}
        }
    )
    monkeypatch.setattr(
        ke,
        "_fetch_targets",
        AsyncMock(
            return_value=[
                {
                    "type": "page",
                    "url": "about:blank",
                    "webSocketDebuggerUrl": "ws://127.0.0.1:9222/devtools/page/abc",
                }
            ]
        ),
    )
    monkeypatch.setattr(ke.websockets, "connect", lambda *a, **kw: fake_ws)

    result = await ke.probe_kernel_egress(9222, echo_urls=("https://echo.test/ip",))

    assert result["ok"] is True
    assert result["ip"] == "203.0.113.9"
    assert result["latency_ms"] >= 0
    methods = [method for method, _params in fake_ws.calls]
    assert "Target.createTarget" not in methods
    assert methods[0] == "Page.getFrameTree"
    load_params = next(
        params for method, params in fake_ws.calls if method == "Network.loadNetworkResource"
    )
    assert load_params["frameId"] == "frame-1"
    assert load_params["options"] == {"disableCache": True, "includeCredentials": False}
    assert "IO.close" in methods


@pytest.mark.asyncio
async def test_probe_kernel_egress_falls_back_to_next_echo_url(monkeypatch):
    class FallbackWS(_FakeCDPWebSocket):
        async def send(self, raw: str):
            message = json.loads(raw)
            if message["method"] == "Network.loadNetworkResource":
                url = message["params"]["url"]
                if "bad" in url:
                    self.calls.append((message["method"], message.get("params") or {}))
                    await self._queue.put(
                        json.dumps(
                            {
                                "id": message["id"],
                                "result": {
                                    "resource": {"success": False, "httpStatusCode": 0}
                                },
                            }
                        )
                    )
                    return
            await super().send(raw)

    fake_ws = FallbackWS(
        responses=lambda url: {
            "resource": {"success": True, "httpStatusCode": 200, "stream": "8"}
        }
    )
    monkeypatch.setattr(
        ke,
        "_fetch_targets",
        AsyncMock(
            return_value=[
                {"type": "page", "url": "about:blank", "webSocketDebuggerUrl": "ws://page"}
            ]
        ),
    )
    monkeypatch.setattr(ke.websockets, "connect", lambda *a, **kw: fake_ws)

    result = await ke.probe_kernel_egress(
        9222, echo_urls=("https://bad.test/ip", "https://good.test/ip")
    )

    assert result["ok"] is True
    assert result["ip"] == "203.0.113.9"
    urls = [
        params["url"]
        for method, params in fake_ws.calls
        if method == "Network.loadNetworkResource"
    ]
    assert urls == ["https://bad.test/ip", "https://good.test/ip"]


@pytest.mark.asyncio
async def test_probe_kernel_egress_without_page_target(monkeypatch):
    monkeypatch.setattr(ke, "_fetch_targets", AsyncMock(return_value=[]))

    result = await ke.probe_kernel_egress(9222)

    assert result["ok"] is False
    assert "No page target" in result["error"]

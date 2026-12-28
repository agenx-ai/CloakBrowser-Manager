"""sing-box configuration validation and template helpers."""

from __future__ import annotations

import copy
import os
from typing import Any


class SingboxConfigError(ValueError):
    """Invalid sing-box JSON configuration."""


UPSTREAM_PROXY_ENV = "SINGBOX_UPSTREAM_PROXY"
UPSTREAM_PROXY_TAG = "upstream-proxy"
LOCAL_PROXY_USERNAME = "cloakbrowser"
LOCAL_PROXY_PASSWORD = "cloakbrowser-local"
_UPSTREAM_PROXY_OUTBOUND_TYPES = {
    "vless",
    "vmess",
    "trojan",
    "shadowsocks",
    "socks",
    "http",
}


DEFAULT_VLESS_TEMPLATE: dict[str, Any] = {
    "log": {"level": "warn"},
    "outbounds": [
        {
            "type": "vless",
            "tag": "vless-out",
            "server": "vpn.example.com",
            "server_port": 443,
            "uuid": "00000000-0000-0000-0000-000000000000",
            "flow": "xtls-rprx-vision",
            "tls": {
                "enabled": True,
                "server_name": "vpn.example.com",
                "utls": {"enabled": True, "fingerprint": "chrome"},
            },
        }
    ],
}


def template() -> dict[str, Any]:
    return copy.deepcopy(DEFAULT_VLESS_TEMPLATE)


def _normalize_port(value: Any, label: str) -> int:
    if isinstance(value, bool):
        raise SingboxConfigError(f"{label} must be a port number")
    if isinstance(value, str) and value.strip().isdigit():
        value = int(value.strip())
    if not isinstance(value, int) or not (1 <= value <= 65535):
        raise SingboxConfigError(f"{label} must be between 1 and 65535")
    return value


def _validate_vless(outbound: dict[str, Any], index: int) -> None:
    label = f"outbounds[{index}] (vless)"
    server = outbound.get("server")
    if not isinstance(server, str) or not server.strip():
        raise SingboxConfigError(f"{label} requires a non-empty server")
    if "server_port" not in outbound:
        raise SingboxConfigError(f"{label} requires server_port")
    outbound["server_port"] = _normalize_port(outbound["server_port"], f"{label}.server_port")
    uuid = outbound.get("uuid")
    if not isinstance(uuid, str) or not uuid.strip():
        raise SingboxConfigError(f"{label} requires a non-empty uuid")
    tls = outbound.get("tls")
    if tls is not None and not isinstance(tls, dict):
        raise SingboxConfigError(f"{label}.tls must be an object")
    transport = outbound.get("transport")
    if transport is not None and not isinstance(transport, dict):
        raise SingboxConfigError(f"{label}.transport must be an object")


def normalize_config(config: Any, local_port: int) -> dict[str, Any]:
    """Validate a user sing-box config and inject Manager's local mixed inbound.

    The returned config listens on 127.0.0.1:<local_port> with tag ``manager-in``
    and routes to the first outbound by default. User outbounds/route rules are
    preserved; extra inbounds are preserved unless they collide with our port.
    """
    if not isinstance(config, dict):
        raise SingboxConfigError("config must be a JSON object")
    normalized = copy.deepcopy(config)
    local_port = _normalize_port(local_port, "local_port")

    inbounds = normalized.get("inbounds")
    if inbounds is None:
        inbounds = []
    if not isinstance(inbounds, list):
        raise SingboxConfigError("inbounds must be an array")

    outbounds = normalized.get("outbounds")
    if not isinstance(outbounds, list) or not outbounds:
        raise SingboxConfigError("outbounds must be a non-empty array")
    used_tags: set[str] = set()
    for index, outbound in enumerate(outbounds):
        if not isinstance(outbound, dict):
            raise SingboxConfigError(f"outbounds[{index}] must be an object")
        outbound_type = outbound.get("type")
        if not isinstance(outbound_type, str) or not outbound_type.strip():
            raise SingboxConfigError(f"outbounds[{index}] requires a type")
        tag = outbound.get("tag")
        if not isinstance(tag, str) or not tag.strip():
            candidate = f"outbound-{index}"
            suffix = 1
            while candidate in used_tags:
                suffix += 1
                candidate = f"outbound-{index}-{suffix}"
            outbound["tag"] = candidate
            tag = candidate
        elif tag in used_tags:
            raise SingboxConfigError(f"duplicate outbound tag: {tag}")
        used_tags.add(tag)
        if outbound_type.strip().lower() == "vless":
            _validate_vless(outbound, index)

    kept_inbounds: list[Any] = []
    for index, inbound in enumerate(inbounds):
        if not isinstance(inbound, dict):
            raise SingboxConfigError(f"inbounds[{index}] must be an object")
        if inbound.get("tag") == "manager-in":
            continue
        inbound_port = inbound.get("listen_port", inbound.get("port"))
        if inbound_port == local_port:
            raise SingboxConfigError(
                f"inbounds[{index}] uses local_port {local_port}; choose another port"
            )
        kept_inbounds.append(inbound)
    kept_inbounds.append(
        {
            "type": "mixed",
            "tag": "manager-in",
            "listen": "127.0.0.1",
            "listen_port": local_port,
            "users": [
                {
                    "username": LOCAL_PROXY_USERNAME,
                    "password": LOCAL_PROXY_PASSWORD,
                }
            ],
        }
    )
    normalized["inbounds"] = kept_inbounds

    route = normalized.get("route")
    if route is None:
        route = {}
    if not isinstance(route, dict):
        raise SingboxConfigError("route must be an object")
    if not route.get("final"):
        route["final"] = outbounds[0]["tag"]
    normalized["route"] = route
    return normalized


def upstream_proxy_url() -> str:
    """Return the configured global upstream proxy URL, or empty when unset."""
    return os.environ.get(UPSTREAM_PROXY_ENV, "").strip()


def apply_upstream_proxy(
    config: dict[str, Any], upstream_url: str | None = None
) -> dict[str, Any]:
    """Chain proxy outbounds through a global upstream SOCKS/HTTP proxy."""
    url = (upstream_url if upstream_url is not None else upstream_proxy_url()).strip()
    if not url:
        return config
    from .proxy_url import parse_proxy_url

    try:
        node = parse_proxy_url(url)
    except SingboxConfigError as exc:
        raise SingboxConfigError(f"invalid {UPSTREAM_PROXY_ENV}: {exc}") from exc
    if node.protocol not in ("socks5", "http"):
        raise SingboxConfigError(
            f"{UPSTREAM_PROXY_ENV} must use socks5:// or http://"
        )

    normalized = copy.deepcopy(config)
    outbounds = normalized.get("outbounds")
    if not isinstance(outbounds, list) or not outbounds:
        raise SingboxConfigError("outbounds must be a non-empty array")

    tags = {
        outbound.get("tag")
        for outbound in outbounds
        if isinstance(outbound, dict) and isinstance(outbound.get("tag"), str)
    }
    tag = UPSTREAM_PROXY_TAG
    suffix = 1
    while tag in tags:
        tag = f"{UPSTREAM_PROXY_TAG}-{suffix}"
        suffix += 1

    attached = 0
    for outbound in outbounds:
        if not isinstance(outbound, dict):
            continue
        if str(outbound.get("type", "")).strip().lower() not in _UPSTREAM_PROXY_OUTBOUND_TYPES:
            continue
        if outbound.get("detour"):
            continue
        outbound["detour"] = tag
        attached += 1
    if attached:
        outbounds.append(node.outbound(tag))
    return normalized


def local_proxy_url(port: int) -> str:
    """Return the authenticated HTTP proxy URL for a config's local inbound."""
    return f"http://{LOCAL_PROXY_USERNAME}:{LOCAL_PROXY_PASSWORD}@127.0.0.1:{port}"

"""Parse proxy share URLs into sing-box outbound configs."""

from __future__ import annotations

import uuid
from dataclasses import asdict, dataclass, field
from typing import Any
from urllib.parse import parse_qsl, unquote, urlsplit

from .config import SingboxConfigError

SUPPORTED_PROTOCOLS = ("vless", "socks5", "http")


@dataclass
class ProxyNode:
    protocol: str
    host: str
    port: int
    name: str = ""
    username: str = ""
    password: str = ""
    uuid: str = ""
    transport: str = ""
    security: str = ""
    flow: str = ""
    server_name: str = ""
    public_key: str = ""
    short_id: str = ""
    alpn: list[str] = field(default_factory=list)
    insecure: bool = False
    path: str = ""
    ws_host: str = ""
    service_name: str = ""
    extra: dict[str, str] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    def outbound(self, tag: str = "proxy-out") -> dict[str, Any]:
        if not self.host or not self.port:
            raise SingboxConfigError("proxy host and port are required")
        out: dict[str, Any] = {
            "type": self.protocol,
            "tag": tag,
            "server": self.host,
            "server_port": self.port,
        }
        if self.protocol in ("socks5", "http"):
            if self.protocol == "socks5":
                out["type"] = "socks"
                out["version"] = "5"
            if self.username:
                out["username"] = self.username
            if self.password:
                out["password"] = self.password
            return out
        if self.protocol != "vless":
            raise SingboxConfigError(f"unsupported proxy protocol: {self.protocol}")
        try:
            uuid.UUID(self.uuid)
        except (ValueError, AttributeError) as exc:
            raise SingboxConfigError(f"invalid VLESS UUID: {exc}") from exc
        out["uuid"] = self.uuid
        if self.flow:
            out["flow"] = self.flow
        security = self.security or "none"
        if security not in ("none", "tls", "reality"):
            raise SingboxConfigError(f"unsupported security: {security}")
        if security in ("tls", "reality"):
            tls: dict[str, Any] = {"enabled": True, "insecure": self.insecure}
            if self.server_name:
                tls["server_name"] = self.server_name
            if self.alpn:
                tls["alpn"] = list(self.alpn)
            if security == "reality":
                if not self.public_key:
                    raise SingboxConfigError("reality public_key is required")
                tls["reality"] = {
                    "enabled": True,
                    "public_key": self.public_key,
                    "short_id": self.short_id,
                }
                tls["utls"] = {"enabled": True, "fingerprint": "chrome"}
            out["tls"] = tls
        transport = self.transport or ""
        if transport in ("", "tcp", "raw", "none"):
            pass
        elif transport == "ws":
            ws: dict[str, Any] = {"type": "ws", "path": self.path}
            if self.ws_host:
                ws["headers"] = {"Host": self.ws_host}
            out["transport"] = ws
        elif transport == "grpc":
            out["transport"] = {"type": "grpc", "service_name": self.service_name}
        else:
            raise SingboxConfigError(f"unsupported transport: {transport}")
        return out


def _decode(value: str) -> str:
    try:
        return unquote(value, encoding="utf-8", errors="strict")
    except UnicodeDecodeError as exc:
        raise SingboxConfigError(f"invalid UTF-8 in proxy URL: {exc}") from exc


def _parse_port(value: str, protocol: str) -> int:
    if not value:
        if protocol == "http":
            return 80
        raise SingboxConfigError("proxy port is required")
    try:
        port = int(value)
    except ValueError as exc:
        raise SingboxConfigError(f"invalid proxy port: {value}") from exc
    if not 1 <= port <= 65535:
        raise SingboxConfigError("proxy port must be between 1 and 65535")
    return port


def parse_proxy_url(raw: str) -> ProxyNode:
    if not isinstance(raw, str) or not raw.strip():
        raise SingboxConfigError("proxy URL is required")
    try:
        parsed = urlsplit(raw.strip())
        protocol = parsed.scheme.lower()
        if not protocol:
            raise SingboxConfigError("proxy URL requires a scheme")
        if protocol not in SUPPORTED_PROTOCOLS:
            raise SingboxConfigError(f"unsupported proxy protocol: {protocol}")
        host = (parsed.hostname or "").strip()
        if not host:
            raise SingboxConfigError("proxy host is required")
        try:
            explicit_port = parsed.port
        except ValueError as exc:
            raise SingboxConfigError(f"invalid proxy port: {exc}") from exc
        port = explicit_port if explicit_port is not None else _parse_port("", protocol)
        if not 1 <= port <= 65535:
            raise SingboxConfigError("proxy port must be between 1 and 65535")
        node = ProxyNode(
            protocol=protocol,
            host=host,
            port=port,
            name=_decode(parsed.fragment),
        )
        if protocol == "vless":
            node.uuid = _decode(parsed.username or "")
            node.security = "none"
        else:
            node.username = _decode(parsed.username or "")
            node.password = _decode(parsed.password or "")
        try:
            pairs = parse_qsl(
                parsed.query,
                keep_blank_values=True,
                encoding="utf-8",
                errors="strict",
            )
        except UnicodeDecodeError as exc:
            raise SingboxConfigError(f"invalid UTF-8 in proxy URL query: {exc}") from exc
        for key, value in pairs:
            if key in ("type", "transport"):
                node.transport = value
            elif key == "security":
                node.security = value
            elif key == "flow":
                node.flow = value
            elif key in ("sni", "server_name"):
                node.server_name = value
            elif key == "pbk":
                node.public_key = value
            elif key == "sid":
                node.short_id = value
            elif key == "alpn":
                node.alpn = [part for part in value.split(",") if part]
            elif key in ("allowInsecure", "insecure"):
                node.insecure = value == "1" or value.lower() == "true"
            elif key == "path":
                node.path = value
            elif key == "host":
                node.ws_host = value
            elif key in ("serviceName", "service_name"):
                node.service_name = value
            else:
                node.extra[key] = value
    except SingboxConfigError:
        raise
    except ValueError as exc:
        raise SingboxConfigError(f"invalid proxy URL: {exc}") from exc
    node.outbound("validate")
    return node


def proxy_config_from_url(raw: str) -> dict[str, Any]:
    node = parse_proxy_url(raw)
    return {
        "log": {"level": "warn"},
        "outbounds": [node.outbound("proxy-out")],
    }

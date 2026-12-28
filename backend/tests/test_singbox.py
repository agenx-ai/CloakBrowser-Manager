"""sing-box config/process management, kernel APIs and AIO Manager wiring."""

from __future__ import annotations

import asyncio
import json
import os
import socket
import sqlite3
import sys
import time
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pytest
from starlette.testclient import TestClient

from backend import database as db
from backend import main
from backend import settings_store
from backend.license import provision
from backend.singbox.config import (
    DEFAULT_VLESS_TEMPLATE,
    LOCAL_PROXY_PASSWORD,
    LOCAL_PROXY_USERNAME,
    SingboxConfigError,
    apply_upstream_proxy,
    local_proxy_url,
    normalize_config,
    template,
)
from backend.singbox.manager import SingboxError, SingboxManager
from backend.singbox.proxy_url import parse_proxy_url, proxy_config_from_url


# ── Config validation ────────────────────────────────────────────────────────


def test_normalize_config_injects_local_mixed_inbound_and_route():
    normalized = normalize_config(template(), 21000)
    inbound = next(item for item in normalized["inbounds"] if item.get("tag") == "manager-in")
    assert inbound == {
        "type": "mixed",
        "tag": "manager-in",
        "listen": "127.0.0.1",
        "listen_port": 21000,
        "users": [
            {
                "username": LOCAL_PROXY_USERNAME,
                "password": LOCAL_PROXY_PASSWORD,
            }
        ],
    }
    assert normalized["outbounds"][0]["tag"] == "vless-out"
    assert normalized["route"]["final"] == "vless-out"


def test_normalize_config_keeps_user_inbounds_and_routes():
    config = {
        "inbounds": [{"type": "mixed", "tag": "manager-in", "listen": "127.0.0.1", "listen_port": 1}],
        "outbounds": [
            {"type": "vless", "server": "a.example", "server_port": "443", "uuid": "u-1"},
            {"type": "direct", "tag": "direct"},
        ],
        "route": {"rules": [{"domain": ["example.com"], "outbound": "direct"}], "final": "direct"},
    }
    normalized = normalize_config(config, 21000)
    assert normalized["outbounds"][0]["server_port"] == 443
    assert normalized["outbounds"][0]["tag"] == "outbound-0"
    assert normalized["route"]["final"] == "direct"
    assert [item["tag"] for item in normalized["inbounds"]] == ["manager-in"]
    assert normalized["inbounds"][0]["listen_port"] == 21000


@pytest.mark.parametrize(
    "config, pattern",
    [
        ({}, "outbounds"),
        ({"outbounds": []}, "non-empty"),
        ({"outbounds": [{"type": "vless", "server_port": 443, "uuid": "u"}]}, "server"),
        ({"outbounds": [{"type": "vless", "server": "h", "uuid": "u"}]}, "server_port"),
        ({"outbounds": [{"type": "vless", "server": "h", "server_port": 443}]}, "uuid"),
        ({"outbounds": [{"type": "direct", "tag": "x"}, {"type": "direct", "tag": "x"}]}, "duplicate"),
        (
            {
                "inbounds": [{"type": "mixed", "listen_port": 21000}],
                "outbounds": [{"type": "direct", "tag": "direct"}],
            },
            "local_port",
        ),
    ],
)
def test_normalize_config_rejects_bad_input(config, pattern):
    with pytest.raises(SingboxConfigError, match=pattern):
        normalize_config(config, 21000)


def test_apply_upstream_proxy_chains_proxy_outbounds():
    base = normalize_config(template(), 21000)
    chained = apply_upstream_proxy(base, "socks5://10.20.35.182:1180")
    assert "detour" not in base["outbounds"][0]
    assert chained["outbounds"][0]["detour"] == "upstream-proxy"
    assert chained["route"]["final"] == "vless-out"
    assert chained["outbounds"][-1] == {
        "type": "socks",
        "tag": "upstream-proxy",
        "server": "10.20.35.182",
        "server_port": 1180,
        "version": "5",
    }

    http_chained = apply_upstream_proxy(base, "http://user:pass@proxy.example:8080")
    assert http_chained["outbounds"][-1] == {
        "type": "http",
        "tag": "upstream-proxy",
        "server": "proxy.example",
        "server_port": 8080,
        "username": "user",
        "password": "pass",
    }


def test_apply_upstream_proxy_skips_direct_and_existing_detour_and_avoids_tag_collision():
    config = normalize_config(
        {
            "outbounds": [
                {
                    "type": "vless",
                    "server": "a.example",
                    "server_port": 443,
                    "uuid": "11111111-1111-1111-1111-111111111111",
                },
                {"type": "socks", "tag": "upstream-proxy", "server": "other", "server_port": 1080},
                {"type": "direct", "tag": "direct"},
                {
                    "type": "vless",
                    "tag": "manual",
                    "server": "b.example",
                    "server_port": 443,
                    "uuid": "22222222-2222-2222-2222-222222222222",
                    "detour": "direct",
                },
            ],
            "route": {"final": "outbound-0"},
        },
        21000,
    )
    chained = apply_upstream_proxy(config, "socks5://10.20.35.182:1180")
    outbounds = {item.get("tag"): item for item in chained["outbounds"]}
    assert outbounds["outbound-0"]["detour"] == "upstream-proxy-1"
    assert "detour" not in outbounds["direct"]
    assert outbounds["manual"]["detour"] == "direct"
    assert outbounds["upstream-proxy-1"]["type"] == "socks"


def test_apply_upstream_proxy_ignores_empty_and_rejects_invalid():
    config = normalize_config(template(), 21000)
    assert apply_upstream_proxy(config, "") is config
    with pytest.raises(SingboxConfigError, match="SINGBOX_UPSTREAM_PROXY"):
        apply_upstream_proxy(config, "ftp://proxy.example:21")
    with pytest.raises(SingboxConfigError, match="socks5:// or http://"):
        apply_upstream_proxy(
            config,
            "vless://11111111-1111-1111-1111-111111111111@vpn.example.com:443",
        )


# ── Proxy URL parsing ────────────────────────────────────────────────────────


VLESS_REFERENCE_URL = (
    "vless://e3052826-64c9-444a-b51f-506e57aeb885@vlss0.xxxx.cn:444"
    "?headerType=none&type=raw&encryption=none&flow=xtls-rprx-vision"
    "&security=tls&alpn=http%2F1.1&sni=vlss0.xxxx.cn&allowInsecure=1"
    "#Vless%EF%BC%9Atro0.xxxx.cn"
)


def test_parse_vless_reference_url_to_outbound():
    node = parse_proxy_url(VLESS_REFERENCE_URL)
    assert node.protocol == "vless"
    assert node.host == "vlss0.xxxx.cn" and node.port == 444
    assert node.uuid == "e3052826-64c9-444a-b51f-506e57aeb885"
    assert node.name == "Vless：tro0.xxxx.cn"
    assert node.transport == "raw" and node.security == "tls"
    assert node.alpn == ["http/1.1"] and node.insecure is True
    assert node.outbound("out-1") == {
        "type": "vless",
        "tag": "out-1",
        "server": "vlss0.xxxx.cn",
        "server_port": 444,
        "uuid": "e3052826-64c9-444a-b51f-506e57aeb885",
        "flow": "xtls-rprx-vision",
        "tls": {
            "enabled": True,
            "insecure": True,
            "server_name": "vlss0.xxxx.cn",
            "alpn": ["http/1.1"],
        },
    }
    config = proxy_config_from_url(VLESS_REFERENCE_URL)
    assert config["log"] == {"level": "warn"}
    assert config["outbounds"][0]["tag"] == "proxy-out"


def test_parse_vless_ws_reality_and_grpc():
    node = parse_proxy_url(
        "vless://11111111-1111-1111-1111-111111111111@vpn.example.com:443"
        "?type=ws&security=reality&pbk=pubkey&sid=ab&path=%2Fws"
        "&host=cdn.example.com&sni=example.com&flow=xtls-rprx-vision"
        "#Tokyo"
    )
    outbound = node.outbound("proxy-out")
    assert outbound["transport"] == {
        "type": "ws",
        "path": "/ws",
        "headers": {"Host": "cdn.example.com"},
    }
    assert outbound["tls"]["reality"] == {
        "enabled": True,
        "public_key": "pubkey",
        "short_id": "ab",
    }
    assert outbound["tls"]["utls"] == {"enabled": True, "fingerprint": "chrome"}

    grpc = parse_proxy_url(
        "vless://11111111-1111-1111-1111-111111111111@vpn.example.com:443"
        "?type=grpc&serviceName=svc&security=tls"
    ).outbound("proxy-out")
    assert grpc["transport"] == {"type": "grpc", "service_name": "svc"}


@pytest.mark.parametrize(
    "url, expected",
    [
        (
            "socks5://user:p%40ss@[::1]:1080",
            {
                "type": "socks",
                "tag": "proxy-out",
                "server": "::1",
                "server_port": 1080,
                "version": "5",
                "username": "user",
                "password": "p@ss",
            },
        ),
        (
            "http://proxy.example",
            {
                "type": "http",
                "tag": "proxy-out",
                "server": "proxy.example",
                "server_port": 80,
            },
        ),
    ],
)
def test_parse_socks_and_http_urls(url, expected):
    assert parse_proxy_url(url).outbound("proxy-out") == expected


@pytest.mark.parametrize(
    "url, pattern",
    [
        ("", "required"),
        ("ftp://host:21", "unsupported proxy protocol"),
        ("socks5://host", "port"),
        ("vless://not-a-uuid@host:443", "UUID"),
        ("vless://11111111-1111-1111-1111-111111111111@host:443?security=xtls", "unsupported security"),
        ("vless://11111111-1111-1111-1111-111111111111@host:443?type=kcp", "unsupported transport"),
        ("vless://11111111-1111-1111-1111-111111111111@host:443?security=reality", "public_key"),
    ],
)
def test_parse_proxy_url_rejects_invalid(url, pattern):
    with pytest.raises(SingboxConfigError, match=pattern):
        parse_proxy_url(url)


# ── Process lifecycle ────────────────────────────────────────────────────────


def _write_fake_singbox(path: Path) -> None:
    path.write_text(
        f"""#!{sys.executable}
import json, signal, socket, sys
cfg_path = sys.argv[sys.argv.index("-c") + 1]
with open(cfg_path) as fh:
    cfg = json.load(fh)
inbound = [i for i in cfg["inbounds"] if i.get("tag") == "manager-in"][0]
port = inbound["listen_port"]
print("listening {{}}".format(port), flush=True)
srv = socket.socket()
srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
srv.bind(("127.0.0.1", port))
srv.listen(5)
srv.settimeout(0.2)
stop = False
def on_term(*_args):
    global stop
    stop = True
signal.signal(signal.SIGTERM, on_term)
while not stop:
    try:
        conn, _ = srv.accept()
        conn.close()
    except socket.timeout:
        pass
    except OSError:
        break
print("stopped", flush=True)
""",
        encoding="utf-8",
    )
    os.chmod(path, 0o755)


def test_singbox_manager_one_process_per_config(tmp_db: Path, tmp_path: Path, monkeypatch):
    binary = tmp_path / "fake-sing-box"
    _write_fake_singbox(binary)
    monkeypatch.setenv("SINGBOX_BINARY", str(binary))
    manager = SingboxManager(lambda: tmp_db)

    port1 = manager.allocate_local_port(set())
    port2 = manager.allocate_local_port({port1})
    assert port1 != port2

    row1 = db.create_singbox_config("one", "socks5://127.0.0.1:1080", template(), port1)
    row2 = db.create_singbox_config("two", "socks5://127.0.0.1:1080", template(), port2)

    async def scenario():
        status1 = await manager.start(row1["id"], row=row1)
        status2 = await manager.start(row2["id"], row=row2)
        assert status1["status"] == "running" and status1["pid"]
        assert status2["status"] == "running" and status2["pid"]
        assert status1["pid"] != status2["pid"]
        assert status1["port"] == port1 and status2["port"] == port2
        # A profile launch calls ensure_running: same process, no duplicate.
        assert await manager.ensure_running(row1["id"]) == port1
        assert manager.status(row1["id"])["pid"] == status1["pid"]
        assert any("listening" in line for line in manager.logs(row1["id"], 50))

        stopped = await manager.stop(row1["id"])
        assert stopped["status"] == "stopped"
        # The other instance keeps running.
        assert manager.status(row2["id"])["status"] == "running"

        restarted = await manager.restart(row2["id"], row=row2)
        assert restarted["status"] == "running"
        assert restarted["pid"] != status2["pid"]

        await manager.shutdown()
        assert manager.status(row2["id"])["status"] == "stopped"

    asyncio.run(scenario())


def test_singbox_manager_auto_start_and_failure(tmp_db: Path, tmp_path: Path, monkeypatch):
    binary = tmp_path / "fake-sing-box"
    _write_fake_singbox(binary)
    monkeypatch.setenv("SINGBOX_BINARY", str(binary))
    manager = SingboxManager(lambda: tmp_db)
    port = manager.allocate_local_port(set())
    row = db.create_singbox_config("auto", "socks5://127.0.0.1:1080", template(), port, auto_start=True)

    async def scenario():
        await manager.recover_auto_start()
        assert manager.status(row["id"])["status"] == "running"
        await manager.shutdown()
        assert manager.status(row["id"])["status"] == "stopped"

    asyncio.run(scenario())

    # Missing binary is a clear error.
    monkeypatch.setenv("SINGBOX_BINARY", str(tmp_path / "does-not-exist"))
    manager2 = SingboxManager(lambda: tmp_db)
    with pytest.raises(SingboxError, match="binary not found"):
        asyncio.run(manager2.start(row["id"], row=row))

    # A port already held by another process is refused rather than silently shared.
    monkeypatch.setenv("SINGBOX_BINARY", str(binary))
    sock = socket.socket()
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind(("127.0.0.1", port))
    sock.listen(1)
    try:
        with pytest.raises(SingboxError, match="already in use"):
            asyncio.run(manager2.start(row["id"], row=row))
    finally:
        sock.close()


def test_singbox_manager_applies_global_upstream_proxy_from_env(
    tmp_db: Path, tmp_path: Path, monkeypatch
):
    binary = tmp_path / "fake-sing-box"
    _write_fake_singbox(binary)
    monkeypatch.setenv("SINGBOX_BINARY", str(binary))
    monkeypatch.delenv("SINGBOX_UPSTREAM_PROXY", raising=False)
    manager = SingboxManager(lambda: tmp_db)
    port = manager.allocate_local_port(set())
    row = db.create_singbox_config("upstream", "socks5://127.0.0.1:1080", template(), port)

    async def scenario():
        await manager.start(row["id"], row=row)
        direct = json.loads(manager.config_path(row["id"]).read_text())
        assert all("detour" not in item for item in direct["outbounds"])
        await manager.stop(row["id"])

        monkeypatch.setenv("SINGBOX_UPSTREAM_PROXY", "socks5://10.20.35.182:1180")
        await manager.start(row["id"], row=row)
        chained = json.loads(manager.config_path(row["id"]).read_text())
        assert chained["outbounds"][0]["detour"] == "upstream-proxy"
        assert chained["outbounds"][-1]["server"] == "10.20.35.182"
        assert chained["outbounds"][-1]["server_port"] == 1180
        await manager.stop(row["id"])

        monkeypatch.setenv("SINGBOX_UPSTREAM_PROXY", "ftp://10.20.35.182:21")
        with pytest.raises(SingboxError, match="SINGBOX_UPSTREAM_PROXY"):
            await manager.start(row["id"], row=row)
        await manager.shutdown()

    asyncio.run(scenario())


# ── Database migration ───────────────────────────────────────────────────────


def test_profile_table_migration_adds_new_columns_and_keeps_data(tmp_path: Path, monkeypatch):
    db_file = tmp_path / "profiles.db"
    monkeypatch.setattr(db, "DB_PATH", db_file)
    monkeypatch.setattr(db, "DATA_DIR", tmp_path)
    conn = sqlite3.connect(str(db_file))
    conn.executescript(
        """
        CREATE TABLE profiles (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            fingerprint_seed INTEGER NOT NULL,
            proxy TEXT,
            timezone TEXT,
            locale TEXT,
            screen_width INTEGER DEFAULT 1920,
            screen_height INTEGER DEFAULT 1080,
            gpu_family TEXT NOT NULL DEFAULT 'auto',
            humanize BOOLEAN DEFAULT 0,
            human_preset TEXT DEFAULT 'default',
            geoip BOOLEAN DEFAULT 1,
            clipboard_sync BOOLEAN DEFAULT 1,
            auto_launch BOOLEAN DEFAULT 0,
            color_scheme TEXT,
            launch_args TEXT NOT NULL DEFAULT '[]',
            extension_paths TEXT NOT NULL DEFAULT '[]',
            allow_3p_cookies BOOLEAN DEFAULT 1,
            search_engine TEXT NOT NULL DEFAULT 'google',
            capture_preview BOOLEAN DEFAULT 1,
            restore_session BOOLEAN DEFAULT 1,
            transparent_proxy BOOLEAN DEFAULT 0,
            portable_cookies BOOLEAN DEFAULT 0,
            notes TEXT,
            user_data_dir TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            sort_order INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE profile_tags (
            profile_id TEXT REFERENCES profiles(id) ON DELETE CASCADE,
            tag TEXT NOT NULL,
            color TEXT,
            PRIMARY KEY (profile_id, tag)
        );
        CREATE TABLE artifacts (
            id TEXT PRIMARY KEY,
            profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
            name TEXT NOT NULL,
            size INTEGER NOT NULL DEFAULT 0,
            kind TEXT NOT NULL DEFAULT 'upload',
            state TEXT NOT NULL DEFAULT 'ready',
            content_type TEXT,
            created_at TEXT NOT NULL,
            picker_name TEXT
        );
        INSERT INTO profiles (id, name, fingerprint_seed, user_data_dir, created_at, updated_at, sort_order)
        VALUES ('p1', 'Existing', 12345, '/data/profiles/p1', '2026-01-01', '2026-01-01', 0);
        INSERT INTO profile_tags (profile_id, tag, color) VALUES ('p1', 'work', '#fff');
        """
    )
    conn.commit()
    conn.close()

    db.init_db()
    profile = db.get_profile("p1")
    assert profile is not None
    assert profile["name"] == "Existing" and profile["fingerprint_seed"] == 12345
    assert profile["tags"] == [{"tag": "work", "color": "#fff"}]
    assert profile["browser_version"] is None and profile["singbox_config_id"] is None
    assert db.list_singbox_configs() == []
    updated = db.update_profile("p1", browser_version="158.0.8127.36.1")
    assert updated["browser_version"] == "158.0.8127.36.1"


def test_singbox_table_migration_adds_url_column(tmp_db: Path):
    conn = sqlite3.connect(str(db.DB_PATH))
    conn.execute("DROP TABLE singbox_configs")
    conn.execute(
        """
        CREATE TABLE singbox_configs (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            config_json TEXT NOT NULL,
            local_port INTEGER NOT NULL UNIQUE,
            auto_start BOOLEAN NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        )
        """
    )
    conn.execute(
        "INSERT INTO singbox_configs VALUES ('legacy', 'Old', ?, 20001, 0, '2026-01-01', '2026-01-01')",
        (json.dumps({"outbounds": [{"type": "socks", "server": "h", "server_port": 1080}]}),),
    )
    conn.commit()
    conn.close()

    db.init_db()
    row = db.get_singbox_config("legacy")
    assert row is not None and row["url"] == ""
    assert row["config"]["outbounds"][0]["type"] == "socks"


# ── API routes ───────────────────────────────────────────────────────────────


def test_singbox_api_crud_and_profile_reference(app_client: TestClient, monkeypatch):
    monkeypatch.setattr(main.singbox_manager, "binary_path", lambda: None)
    vless_url = (
        "vless://11111111-1111-1111-1111-111111111111@vpn.example.com:443"
        "?type=ws&security=tls&sni=vpn.example.com&path=%2Fws"
    )

    status = app_client.get("/api/singbox/status").json()
    assert status["binary_available"] is False and status["configs_total"] == 0

    preview = app_client.post("/api/singbox/parse-url", json={"url": vless_url})
    assert preview.status_code == 200
    assert preview.json()["protocol"] == "vless"
    assert preview.json()["host"] == "vpn.example.com"
    bad_preview = app_client.post(
        "/api/singbox/parse-url", json={"url": "vless://not-a-uuid@host:443"}
    )
    assert bad_preview.status_code == 400 and "UUID" in bad_preview.json()["detail"]

    created = app_client.post(
        "/api/singbox/configs",
        json={"name": "VLESS", "url": vless_url, "auto_start": False},
    )
    assert created.status_code == 201, created.text
    config = created.json()
    assert config["status"] == "stopped" and config["local_port"] >= 20000
    assert config["binary_available"] is False
    assert config["url"] == vless_url
    outbound = config["config"]["outbounds"][0]
    assert outbound["type"] == "vless" and outbound["server"] == "vpn.example.com"
    assert outbound["transport"] == {"type": "ws", "path": "/ws"}
    inbound = [i for i in config["config"]["inbounds"] if i["tag"] == "manager-in"]
    assert inbound[0]["listen_port"] == config["local_port"]

    # Explicit conflicting port is rejected.
    conflict = app_client.post(
        "/api/singbox/configs",
        json={"name": "Other", "url": vless_url, "local_port": config["local_port"]},
    )
    assert conflict.status_code == 409

    # Invalid proxy URL is rejected with a useful message.
    invalid = app_client.post(
        "/api/singbox/configs",
        json={"name": "Bad", "url": "vless://not-a-uuid@vpn.example.com:443"},
    )
    assert invalid.status_code == 400 and "UUID" in invalid.json()["detail"]

    # Missing binary makes start fail cleanly.
    start = app_client.post(f"/api/singbox/configs/{config['id']}/start")
    assert start.status_code == 400 and "binary not found" in start.json()["detail"]

    # Profile association is validated and blocks config deletion.
    profile = app_client.post(
        "/api/profiles",
        json={"name": "Via box", "singbox_config_id": config["id"]},
    )
    assert profile.status_code == 201
    assert profile.json()["singbox_config_id"] == config["id"]
    assert profile.json()["transparent_proxy"] is True

    explicit_off = app_client.post(
        "/api/profiles",
        json={
            "name": "Via box off",
            "singbox_config_id": config["id"],
            "transparent_proxy": False,
        },
    )
    assert explicit_off.status_code == 201
    assert explicit_off.json()["transparent_proxy"] is False

    reassociated = app_client.put(
        f"/api/profiles/{explicit_off.json()['id']}",
        json={"singbox_config_id": config["id"]},
    )
    assert reassociated.status_code == 200
    assert reassociated.json()["transparent_proxy"] is True
    assert app_client.delete(f"/api/profiles/{explicit_off.json()['id']}").status_code == 200

    missing = app_client.post(
        "/api/profiles", json={"name": "Missing box", "singbox_config_id": "nope"}
    )
    assert missing.status_code == 400

    blocked = app_client.delete(f"/api/singbox/configs/{config['id']}")
    assert blocked.status_code == 409 and "Via box" in blocked.json()["detail"]

    socks_url = "socks5://user:pass@proxy.example:1080"
    updated = app_client.put(
        f"/api/singbox/configs/{config['id']}",
        json={"name": "Renamed", "auto_start": True, "url": socks_url},
    )
    assert updated.status_code == 200
    assert updated.json()["name"] == "Renamed" and updated.json()["auto_start"] is True
    assert updated.json()["url"] == socks_url
    assert updated.json()["config"]["outbounds"][0]["type"] == "socks"

    detached = app_client.put(
        f"/api/profiles/{profile.json()['id']}", json={"singbox_config_id": None}
    )
    assert detached.status_code == 200 and detached.json()["singbox_config_id"] is None
    deleted = app_client.delete(f"/api/singbox/configs/{config['id']}")
    assert deleted.status_code == 200 and deleted.json() == {"ok": True}
    assert app_client.get("/api/singbox/configs").json() == []


def test_kernel_profile_validation_and_license_status(app_client: TestClient, monkeypatch):
    bad_version = app_client.post(
        "/api/profiles", json={"name": "Pin", "browser_version": "158.0.8127.36.1"}
    )
    assert bad_version.status_code == 400
    bad_format = app_client.post(
        "/api/profiles", json={"name": "Pin", "browser_version": "not-a-version"}
    )
    assert bad_format.status_code == 400

    status = app_client.get("/api/license/status")
    assert status.status_code == 200
    body = status.json()
    assert body["key_set"] is False
    assert body["local_server"]["running"] is True
    assert body["local_server"]["port"] > 0
    assert body["active_version"] is None
    assert body["claim"]["status"] == "idle"

    kernels = app_client.get("/api/kernels")
    assert kernels.status_code == 200
    assert kernels.json()["active_version"] is None

    monkeypatch.setattr(
        main.license_service,
        "check_latest",
        lambda *a, **kw: {"current": None, "latest": "158.0.8127.36.1", "update_available": True},
    )
    latest = app_client.get("/api/kernels/latest")
    assert latest.status_code == 200
    assert latest.json()["latest"] == "158.0.8127.36.1"


def test_claim_poll_saves_key_and_starts_provisioning(
    app_client: TestClient, tmp_db: Path, monkeypatch: pytest.MonkeyPatch
):
    settings_path = tmp_db / "settings.json"
    monkeypatch.setattr(settings_store, "_settings_path", lambda: settings_path)
    monkeypatch.setattr(main.browser_mgr, "license_key", None)
    started = []

    def fake_start_provision(version=None):
        started.append(version)
        return True

    monkeypatch.setattr(main, "_start_provision_task", fake_start_provision)
    monkeypatch.setattr(
        provision,
        "check_claim_official",
        lambda code, claim_url=None: {"status": "ready", "license_key": "cb_claimed_key"},
    )

    start = app_client.post("/api/license/claim/start")
    assert start.status_code == 200
    assert start.json()["status"] == "pending"
    assert start.json()["link"].startswith("https://cloakbrowser.dev/#claim=")

    polled = app_client.post("/api/license/claim/poll")
    assert polled.status_code == 200
    body = polled.json()
    assert body["status"] == "ready" and body["key_saved"] is True
    assert body["provision_started"] is True
    assert main.browser_mgr.license_key == "cb_claimed_key"
    assert json.loads(settings_path.read_text())["license_key"] == "cb_claimed_key"
    assert "key" not in body
    assert started == [None]

    status = app_client.get("/api/license/status").json()
    assert status["key_set"] is True and status["claim"]["status"] == "ready"


def test_provision_endpoints_require_key_and_dispatch(
    app_client: TestClient, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setattr(main.browser_mgr, "license_key", None)
    no_key = app_client.post("/api/license/provision", json={})
    assert no_key.status_code == 400
    no_key_kernel = app_client.post("/api/kernels/provision", json={})
    assert no_key_kernel.status_code == 400

    monkeypatch.setattr(main.browser_mgr, "license_key", "cb_test_key")
    calls = []

    def fake_start_provision(version=None):
        calls.append(version)
        return True

    monkeypatch.setattr(main, "_start_provision_task", fake_start_provision)
    resp = app_client.post("/api/kernels/provision", json={"version": "159.0.0.0.1"})
    assert resp.status_code == 202 and resp.json()["started"] is True
    assert calls == ["159.0.0.0.1"]
    bad = app_client.post("/api/kernels/provision", json={"version": "bad"})
    assert bad.status_code == 400


def test_profile_launch_uses_singbox_local_proxy():
    from backend.browser_manager import BrowserManager, _validate_transparent_proxy
    from backend.runtime import RuntimeConfig

    mgr = BrowserManager(
        RuntimeConfig("linux", "docker", "vnc", Path("/tmp/manager-test"))
    )

    async def scenario():
        with pytest.MonkeyPatch.context() as mp:
            from backend import singbox

            mp.setattr(singbox.singbox_manager, "ensure_running", AsyncMock(return_value=21000))
            proxy = await mgr._resolve_profile_proxy(
                {"singbox_config_id": "box-1", "proxy": "http://ignored:8080"}
            )
            assert proxy == local_proxy_url(21000)
            _validate_transparent_proxy(proxy)
        assert await mgr._resolve_profile_proxy({"proxy": "http://host:8080"}) == "http://host:8080"

    asyncio.run(scenario())


def test_browser_manager_launch_passes_browser_version(monkeypatch, tmp_path):
    from backend import browser_manager as bm
    from backend.runtime import RuntimeConfig

    runtime = RuntimeConfig("windows", "native", "native-window", tmp_path / "data")
    mgr = bm.BrowserManager(runtime_config=runtime, license_key="cb_test")
    captured = {}

    class FakeContext:
        _cloak_denial_path = None
        pages = []

        async def add_init_script(self, *args, **kwargs):
            return None

        def on(self, *args, **kwargs):
            return None

    async def fake_launch(**kwargs):
        captured.update(kwargs)
        return FakeContext()

    monkeypatch.setattr(bm, "launch_persistent_context_async", fake_launch)
    monkeypatch.setattr(bm, "_init_profile_defaults", lambda path: None)
    monkeypatch.setattr(mgr, "_wait_for_cdp", AsyncMock())
    monkeypatch.setattr(mgr, "_reserve_cdp_port", lambda: 19001)
    monkeypatch.setattr(mgr, "_release_cdp_port", lambda port: None)
    monkeypatch.setattr(mgr, "_capture_screenshot", AsyncMock())
    monkeypatch.setattr(mgr, "_screenshot_loop", AsyncMock())
    monkeypatch.setattr(mgr, "_close_context", AsyncMock())

    profile = {
        "id": "p-version",
        "name": "Versioned",
        "user_data_dir": str(tmp_path / "profile"),
        "fingerprint_seed": 1,
        "browser_version": "158.0.8127.36.1",
        "capture_preview": False,
        "restore_session": False,
    }

    async def scenario():
        running = await mgr.launch(profile)
        assert running.cdp_port == 19001
        assert captured["browser_version"] == "158.0.8127.36.1"
        mgr.running.pop("p-version", None)

    asyncio.run(scenario())

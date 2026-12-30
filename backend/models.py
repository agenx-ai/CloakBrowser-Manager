"""Pydantic models for profile CRUD operations."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

from .runtime import HostOS, RuntimeMode, ViewerMode


def _validate_cdp_token(value: str) -> str:
    if len(value) < 16 or len(value) > 128 or any(
        ord(char) < 0x21 or ord(char) > 0x7E for char in value
    ):
        raise ValueError(
            "cdp_token must be 16-128 visible ASCII characters without whitespace"
        )
    return value


class ProfileCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str
    fingerprint_seed: int | None = None
    proxy: str | None = None
    timezone: str | None = None
    locale: str | None = None
    screen_width: int = 1920
    screen_height: int = 1080
    gpu_family: Literal["auto", "nvidia", "intel"] = "auto"
    humanize: bool = True
    human_preset: Literal["default", "careful"] = "default"
    geoip: bool = True
    clipboard_sync: bool = True
    auto_launch: bool = False
    color_scheme: Literal["light", "dark", "no-preference"] | None = None
    launch_args: list[str] = Field(default_factory=list)
    extension_paths: list[str] = Field(default_factory=list)
    allow_3p_cookies: bool = True
    search_engine: Literal["google", "bing", "duckduckgo", "none"] = "google"
    capture_preview: bool = True
    restore_session: bool = True
    transparent_proxy: bool = False
    portable_cookies: bool = True
    notes: str | None = None
    tags: list[TagCreate] | None = None
    # Exact installed/provisioned Pro kernel version, or None for the active one.
    browser_version: str | None = None
    # sing-box config instance whose local mixed inbound carries this profile.
    singbox_config_id: str | None = None
    # Per-profile credential for this profile's CDP endpoints; blank auto-generates.
    cdp_token: str | None = None

    @field_validator("cdp_token", mode="before")
    @classmethod
    def normalize_cdp_token(cls, value: object) -> object:
        if value is None:
            return None
        if isinstance(value, str):
            if not value.strip():
                return None
            return _validate_cdp_token(value)
        return value


class ProfileUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str | None = None
    fingerprint_seed: int | None = None
    proxy: str | None = Field(default=None)
    timezone: str | None = Field(default=None)
    locale: str | None = Field(default=None)
    screen_width: int | None = None
    screen_height: int | None = None
    gpu_family: Literal["auto", "nvidia", "intel"] | None = None
    humanize: bool | None = None
    human_preset: Literal["default", "careful"] | None = None
    geoip: bool | None = None
    clipboard_sync: bool | None = None
    auto_launch: bool | None = None
    color_scheme: Literal["light", "dark", "no-preference"] | None = Field(default=None)
    launch_args: list[str] | None = None
    extension_paths: list[str] | None = None
    allow_3p_cookies: bool | None = None
    search_engine: Literal["google", "bing", "duckduckgo", "none"] | None = None
    capture_preview: bool | None = None
    restore_session: bool | None = None
    transparent_proxy: bool | None = None
    portable_cookies: bool | None = None
    notes: str | None = Field(default=None)
    tags: list[TagCreate] | None = None
    browser_version: str | None = None
    singbox_config_id: str | None = None
    cdp_token: str | None = None

    @field_validator("gpu_family", "search_engine", mode="before")
    @classmethod
    def reject_null_choice(cls, value: object) -> object:
        if value is None:
            raise ValueError("value cannot be null")
        return value

    @field_validator("cdp_token", mode="before")
    @classmethod
    def validate_cdp_token(cls, value: object) -> object:
        if value is None:
            raise ValueError(
                "cdp_token must be 16-128 visible ASCII characters without whitespace"
            )
        if isinstance(value, str):
            return _validate_cdp_token(value)
        return value


class ArtifactResponse(BaseModel):
    id: str
    profile_id: str
    name: str
    size: int
    kind: str
    state: str
    content_type: str | None = None
    created_at: str
    # The name this file carries in the container's file-chooser view; stable for its lifetime.
    picker_name: str
    # Where the file is visible to the browser process, for CDP calls that take a path.
    container_path: str


class ProfileDuplicateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    # Also copy the source's user_data_dir (cookies, logged-in sessions, history,
    # local storage) so the clone launches as the same identity AND the same
    # session. Off by default: the clone starts with fresh, empty browser state.
    include_browser_state: bool = False


class TagCreate(BaseModel):
    tag: str
    color: str | None = None


class TagResponse(BaseModel):
    tag: str
    color: str | None = None


class ReorderRequest(BaseModel):
    ordered_ids: list[str]


class ProfileResponse(BaseModel):
    id: str
    name: str
    fingerprint_seed: int
    proxy: str | None = None
    timezone: str | None = None
    locale: str | None = None
    screen_width: int = 1920
    screen_height: int = 1080
    gpu_family: Literal["auto", "nvidia", "intel"] = "auto"
    humanize: bool = True
    human_preset: str = "default"
    geoip: bool = True
    clipboard_sync: bool = True
    auto_launch: bool = False

    @field_validator("clipboard_sync", mode="before")
    @classmethod
    def coerce_clipboard_sync(cls, v: object) -> bool:
        return True if v is None else bool(v)

    color_scheme: str | None = None
    launch_args: list[str] = Field(default_factory=list)
    extension_paths: list[str] = Field(default_factory=list)
    allow_3p_cookies: bool = True
    search_engine: Literal["google", "bing", "duckduckgo", "none"] = "google"
    capture_preview: bool = True
    restore_session: bool = True
    transparent_proxy: bool = False
    portable_cookies: bool = True
    notes: str | None = None
    browser_version: str | None = None
    singbox_config_id: str | None = None
    cdp_token: str
    user_data_dir: str
    created_at: str
    updated_at: str
    sort_order: int = 0
    tags: list[TagResponse] = Field(default_factory=list)
    status: str = "stopped"
    runtime_mode: RuntimeMode = "docker"
    viewer_mode: ViewerMode = "vnc"
    vnc_ws_port: int | None = None
    cdp_url: str | None = None
    # Set when the profile's last launch closed on a license denial (out of
    # seats / bad key). {message, reason, upgrade_url?}. Cleared on next launch.
    last_error: dict[str, str] | None = None


class LaunchResponse(BaseModel):
    profile_id: str
    status: str = "running"
    runtime_mode: RuntimeMode
    viewer_mode: ViewerMode
    vnc_ws_port: int | None = None
    display: str | None = None
    cdp_url: str | None = None


class PortableCookieStatusResponse(BaseModel):
    profile_id: str
    exists: bool = False
    total: int = 0
    portable: int = 0
    legacy: int = 0
    plaintext: int = 0
    unsupported: int = 0


class PortableCookieMigrateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    dry_run: bool = False


class PortableCookieMigrateResponse(PortableCookieStatusResponse):
    dry_run: bool = False
    converted: int = 0
    backup_path: str | None = None
    portable_cookies: bool = True


class StatusResponse(BaseModel):
    running_count: int
    binary_version: str
    license_tier: str = "none"
    profiles_total: int
    host_os: HostOS
    runtime_mode: RuntimeMode
    viewer_mode: ViewerMode
    windows_fonts_present: int | None = None
    windows_fonts_required: int | None = None
    windows_fonts_complete: bool | None = None


class UpdateCheckResponse(BaseModel):
    current: str
    latest: str | None = None
    update_available: bool = False
    release_url: str | None = None


class RuntimeConfigResponse(BaseModel):
    sidebar_width: str


class SettingsResponse(BaseModel):
    license_key_set: bool
    license_key_masked: str | None = None
    release_channel: str = "stable"


class SettingsUpdate(BaseModel):
    # None = leave unchanged; "" = clear the license key.
    license_key: str | None = None
    release_channel: str | None = None


class ProfileStatusResponse(BaseModel):
    status: str
    runtime_mode: RuntimeMode
    viewer_mode: ViewerMode
    vnc_ws_port: int | None = None
    display: str | None = None
    cdp_url: str | None = None


class ClipboardRequest(BaseModel):
    text: str = Field(max_length=1_048_576)


class ProxyTestRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    proxy: str = Field(min_length=1, max_length=512)


class ProxyTestResponse(BaseModel):
    ok: bool
    ip: str | None = None
    country: str | None = None
    city: str | None = None
    timezone: str | None = None
    latency_ms: int | None = None
    error: str | None = None


class ProfileEgressResponse(ProxyTestResponse):
    checked_at: str
    cached: bool = False


class LoginRequest(BaseModel):
    token: str


# ── sing-box ─────────────────────────────────────────────────────────────────


class SingboxConfigCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str
    url: str
    local_port: int | None = None
    auto_start: bool = False

    @field_validator("name")
    @classmethod
    def name_not_blank(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("name is required")
        return value


class SingboxConfigUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str | None = None
    url: str | None = None
    local_port: int | None = None
    auto_start: bool | None = None

    @field_validator("name")
    @classmethod
    def name_not_blank(cls, value: str | None) -> str | None:
        if value is None:
            return value
        value = value.strip()
        if not value:
            raise ValueError("name cannot be empty")
        return value


class SingboxProxyUrlRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    url: str


# ── license / kernels ────────────────────────────────────────────────────────


class ProvisionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    version: str | None = None


class LicenseStatusResponse(BaseModel):
    key_set: bool = False
    key_masked: str | None = None
    release_channel: str = "stable"
    platform: str
    upstream: str
    cache_dir: str
    release_dir: str
    local_pubkey: str | None = None
    local_server: dict[str, Any]
    active_version: str | None = None
    state_versions: list[str] = Field(default_factory=list)
    provisioned_versions: list[str] = Field(default_factory=list)
    installed_versions: list[str] = Field(default_factory=list)
    claim: dict[str, Any]
    provision: dict[str, Any]

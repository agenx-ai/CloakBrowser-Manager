/**
 * API client for CloakBrowser Manager backend.
 */

export type HostOS = "windows" | "macos" | "linux";
export type RuntimeMode = "native" | "docker";
export type ViewerMode = "native-window" | "vnc";

export interface ProfileFile {
  id: string;
  profile_id: string;
  name: string;
  size: number;
  kind: string;
  state: string;
  content_type: string | null;
  created_at: string;
  /** Where the browser process sees the file, for CDP calls that take a path. */
  container_path: string;
}

export interface Profile {
  id: string;
  name: string;
  fingerprint_seed: number;
  proxy: string | null;
  timezone: string | null;
  locale: string | null;
  screen_width: number;
  screen_height: number;
  gpu_family: "auto" | "nvidia" | "intel";
  humanize: boolean;
  human_preset: string;
  geoip: boolean;
  clipboard_sync: boolean;
  auto_launch: boolean;
  color_scheme: string | null;
  launch_args: string[];
  extension_paths: string[];
  allow_3p_cookies: boolean;
  search_engine: "google" | "bing" | "duckduckgo" | "none";
  capture_preview: boolean;
  restore_session: boolean;
  transparent_proxy: boolean;
  portable_cookies: boolean;
  notes: string | null;
  browser_version: string | null;
  singbox_config_id: string | null;
  cdp_token: string;
  user_data_dir: string;
  created_at: string;
  updated_at: string;
  sort_order: number;
  tags: { tag: string; color: string | null }[];
  status: "running" | "stopped" | "starting";
  runtime_mode: RuntimeMode;
  viewer_mode: ViewerMode;
  vnc_ws_port: number | null;
  cdp_url: string | null;
  // Set when the last launch closed on a license denial (out of seats / bad
  // key). Cleared on the next launch. Shown under the Launch button.
  last_error: LaunchDenial | null;
}

export interface LaunchDenial {
  message: string;
  reason: "seat_limit" | "license" | "launch";
  upgrade_url?: string;
}

export interface ProfileCreateData {
  name: string;
  fingerprint_seed?: number | null;
  proxy?: string | null;
  timezone?: string | null;
  locale?: string | null;
  screen_width?: number;
  screen_height?: number;
  gpu_family?: "auto" | "nvidia" | "intel";
  humanize?: boolean;
  human_preset?: string;
  geoip?: boolean;
  clipboard_sync?: boolean;
  auto_launch?: boolean;
  color_scheme?: string | null;
  launch_args?: string[];
  extension_paths?: string[];
  allow_3p_cookies?: boolean;
  search_engine?: "google" | "bing" | "duckduckgo" | "none";
  capture_preview?: boolean;
  restore_session?: boolean;
  transparent_proxy?: boolean;
  portable_cookies?: boolean;
  notes?: string | null;
  tags?: { tag: string; color: string | null }[];
  browser_version?: string | null;
  singbox_config_id?: string | null;
  cdp_token?: string | null;
}

export interface PortableCookieStatus {
  profile_id: string;
  exists: boolean;
  total: number;
  portable: number;
  legacy: number;
  plaintext: number;
  unsupported: number;
}

export interface PortableCookieMigration extends PortableCookieStatus {
  dry_run: boolean;
  converted: number;
  backup_path: string | null;
  portable_cookies: boolean;
}

export interface LaunchResult {
  profile_id: string;
  status: string;
  runtime_mode: RuntimeMode;
  viewer_mode: ViewerMode;
  vnc_ws_port: number | null;
  display: string | null;
  cdp_url: string | null;
}

export interface ProxyTestResult {
  ok: boolean;
  ip?: string | null;
  country?: string | null;
  city?: string | null;
  timezone?: string | null;
  latency_ms?: number | null;
  error?: string | null;
}

export interface ProfileEgressResult extends ProxyTestResult {
  checked_at: string;
  cached: boolean;
}

export interface SystemStatus {
  running_count: number;
  binary_version: string;
  license_tier: string; // "pro" | "free" | "none"
  profiles_total: number;
  host_os: HostOS;
  runtime_mode: RuntimeMode;
  viewer_mode: ViewerMode;
  windows_fonts_present: number | null;
  windows_fonts_required: number | null;
  windows_fonts_complete: boolean | null;
}

export interface UpdateInfo {
  current: string;
  latest: string | null;
  update_available: boolean;
  release_url: string | null;
}

export interface RuntimeConfig {
  sidebar_width: string;
}

export interface ManagerSettings {
  license_key_set: boolean;
  license_key_masked: string | null;
  release_channel: string; // "stable" | "preview"
}

export interface SettingsUpdate {
  license_key?: string | null; // omit = unchanged; "" = clear
  release_channel?: string | null;
}


// ── sing-box ────────────────────────────────────────────────────────────────

export interface SingboxConfig {
  id: string;
  name: string;
  url: string;
  config: Record<string, unknown>;
  local_port: number;
  auto_start: boolean;
  created_at: string;
  updated_at: string;
  status: "running" | "stopped";
  pid: number | null;
  port: number | null;
  started_at: string | null;
  config_path: string;
  log_path: string;
  exit_code: number | null;
  last_error: string | null;
  binary_available: boolean;
}

export interface SingboxStatus {
  binary_available: boolean;
  binary_path: string | null;
  running_count: number;
  configs_total: number;
}

export interface SingboxLogs {
  lines: string[];
  log_path: string;
}

export interface ProxyNode {
  protocol: string;
  host: string;
  port: number;
  name: string;
  username: string;
  password: string;
  uuid: string;
  transport: string;
  security: string;
  flow: string;
  server_name: string;
  public_key: string;
  short_id: string;
  alpn: string[];
  insecure: boolean;
  path: string;
  ws_host: string;
  service_name: string;
  extra: Record<string, string>;
}

export interface SingboxConfigCreate {
  name: string;
  url: string;
  local_port?: number | null;
  auto_start?: boolean;
}

export interface SingboxConfigUpdate {
  name?: string;
  url?: string;
  local_port?: number;
  auto_start?: boolean;
}

// ── license / kernels ───────────────────────────────────────────────────────

export interface ProvisionState {
  state: "idle" | "running" | "succeeded" | "failed";
  step: string | null;
  progress: number;
  version: string | null;
  message: string | null;
  error: string | null;
  started_at: string | null;
  finished_at: string | null;
}

export interface ClaimState {
  status: "idle" | "pending" | "ready" | "has_key" | "expired";
  link: string | null;
  created_at: string | null;
  message: string | null;
}

export interface LicenseStatus {
  key_set: boolean;
  key_masked: string | null;
  release_channel: string;
  platform: string;
  upstream: string;
  cache_dir: string;
  release_dir: string;
  local_pubkey: string | null;
  local_server: {
    running: boolean;
    host: string;
    port: number;
    url: string;
    error: string | null;
  };
  active_version: string | null;
  state_versions: string[];
  provisioned_versions: string[];
  installed_versions: string[];
  claim: ClaimState;
  provision: ProvisionState;
}

export interface ClaimPollResult extends ClaimState {
  key_saved?: boolean;
  key_masked?: string;
  provision_started?: boolean;
  claim?: ClaimState;
}

export interface KernelProfileRef {
  id: string;
  name: string;
  pinned: boolean;
  status: "running" | "stopped";
}

export interface KernelInfo {
  version: string;
  kind: "pro" | "keyless";
  path: string;
  binary_path: string;
  installed: boolean;
  patched: boolean | null;
  patched_kind: "official" | "local" | "none" | null;
  pubkey_offset: number | null;
  patch_error: string | null;
  restore_available: boolean;
  has_table_key: boolean;
  table_verified: boolean;
  release_ready: boolean;
  active: boolean;
  selectable: boolean;
  provisioned: boolean;
  in_use: boolean;
  profiles: KernelProfileRef[];
}

export interface KernelInventory {
  platform: string;
  cache_dir: string;
  release_dir: string;
  active_version: string | null;
  local_pubkey: string | null;
  local_pubkey_b64: string | null;
  local_server: LicenseStatus["local_server"];
  installed_versions: string[];
  kernels: KernelInfo[];
}

export interface LatestKernelCheck {
  version: string;
  requested_channel: string;
  resolved_channel: string;
  fallback: boolean;
  current: string | null;
  latest: string;
  update_available: boolean;
  installed_versions: string[];
  provisioned_versions: string[];
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    // Set when the backend returns a structured detail (e.g. a launch blocked
    // by a license/seat problem): "seat_limit" | "license", plus an upgrade URL.
    public reason?: string,
    public upgradeUrl?: string,
  ) {
    super(message);
  }
}

// Global 401 callback — set by App to trigger login page on auth failure
let _onUnauthorized: (() => void) | null = null;
export function setOnUnauthorized(cb: (() => void) | null) {
  _onUnauthorized = cb;
}

async function request<T>(
  path: string,
  options?: RequestInit,
): Promise<T> {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  if (!res.ok) {
    if (res.status === 401 && _onUnauthorized) {
      _onUnauthorized();
      throw new ApiError(401, "Unauthorized");
    }
    const body = await res.json().catch(() => ({ detail: res.statusText }));
    const detail = body.detail;
    // FastAPI detail is usually a string, but license/seat denials return an
    // object {message, reason, upgrade_url} so the UI can show a CTA.
    if (detail && typeof detail === "object") {
      throw new ApiError(
        res.status,
        detail.message || res.statusText,
        detail.reason,
        detail.upgrade_url,
      );
    }
    throw new ApiError(res.status, detail || res.statusText);
  }
  return res.json();
}

export const api = {
  authStatus: () =>
    request<{ auth_required: boolean; authenticated: boolean }>("/api/auth/status"),

  login: (token: string) =>
    request<{ ok: boolean }>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ token }),
    }),

  logout: () =>
    request<{ ok: boolean }>("/api/auth/logout", { method: "POST" }),

  listProfiles: () => request<Profile[]>("/api/profiles"),

  reorderProfiles: (ids: string[]) =>
    request<{ ok: boolean }>("/api/profiles/reorder", {
      method: "POST",
      body: JSON.stringify({ ordered_ids: ids }),
    }),

  getProfile: (id: string) => request<Profile>(`/api/profiles/${id}`),

  createProfile: (data: ProfileCreateData) =>
    request<Profile>("/api/profiles", {
      method: "POST",
      body: JSON.stringify(data),
    }),

  testProxy: (proxy: string) =>
    request<ProxyTestResult>("/api/profiles/test-proxy", {
      method: "POST",
      body: JSON.stringify({ proxy }),
    }),

  getProfileEgress: (id: string, refresh = false, signal?: AbortSignal) =>
    request<ProfileEgressResult>(
      `/api/profiles/${id}/egress${refresh ? "?refresh=true" : ""}`,
      { signal },
    ),

  updateProfile: (id: string, data: Partial<ProfileCreateData>) =>
    request<Profile>(`/api/profiles/${id}`, {
      method: "PUT",
      body: JSON.stringify(data),
    }),

  getPortableCookieStatus: (id: string) =>
    request<PortableCookieStatus>(`/api/profiles/${id}/cookies/portable/status`),

  migratePortableCookies: (id: string, dryRun = false) =>
    request<PortableCookieMigration>(`/api/profiles/${id}/cookies/portable/migrate`, {
      method: "POST",
      body: JSON.stringify({ dry_run: dryRun }),
    }),

  deleteProfile: (id: string) =>
    request<{ ok: boolean }>(`/api/profiles/${id}`, { method: "DELETE" }),

  resetProfile: (id: string) =>
    request<Profile>(`/api/profiles/${id}/reset`, { method: "POST" }),

  duplicateProfile: (id: string, includeBrowserState = false) =>
    request<Profile>(`/api/profiles/${id}/duplicate`, {
      method: "POST",
      body: JSON.stringify({ include_browser_state: includeBrowserState }),
    }),

  listProfileFiles: (id: string) =>
    request<ProfileFile[]>(`/api/profiles/${id}/files`),

  uploadProfileFile: async (id: string, file: File): Promise<ProfileFile> => {
    // The file is the body itself, streamed as-is. Its name travels in a header, URL-encoded,
    // because header values cannot carry arbitrary Unicode.
    const res = await fetch(`/api/profiles/${id}/files`, {
      method: "POST",
      body: file,
      headers: {
        "X-File-Name": encodeURIComponent(file.name),
        "Content-Type": file.type || "application/octet-stream",
      },
    });
    if (!res.ok) {
      if (res.status === 401 && _onUnauthorized) {
        _onUnauthorized();
        throw new ApiError(401, "Unauthorized");
      }
      const body = await res.json().catch(() => ({ detail: res.statusText }));
      const detail = typeof body.detail === "string" ? body.detail : res.statusText;
      throw new ApiError(res.status, detail);
    }
    return res.json();
  },

  deleteProfileFile: (id: string, fileId: string) =>
    request<{ ok: boolean }>(`/api/profiles/${id}/files/${fileId}`, { method: "DELETE" }),

  profileFileUrl: (id: string, fileId: string) => `/api/profiles/${id}/files/${fileId}`,

  launchProfile: (id: string) =>
    request<LaunchResult>(`/api/profiles/${id}/launch`, { method: "POST" }),

  stopProfile: (id: string) =>
    request<{ ok: boolean }>(`/api/profiles/${id}/stop`, { method: "POST" }),

  getStatus: () => request<SystemStatus>("/api/status"),

  getConfig: () => request<RuntimeConfig>("/api/config"),

  checkUpdate: () => request<UpdateInfo>("/api/update-check"),

  openExternal: (url: string) =>
    request<{ ok: boolean }>("/api/open-external", {
      method: "POST",
      body: JSON.stringify({ url }),
    }),

  shutdown: () =>
    request<{ ok: boolean; message?: string }>("/api/shutdown", { method: "POST" }),

  getSettings: () => request<ManagerSettings>("/api/settings"),

  updateSettings: (data: SettingsUpdate) =>
    request<SystemStatus>("/api/settings", {
      method: "PUT",
      body: JSON.stringify(data),
    }),

  setClipboard: (id: string, text: string) =>
    request<{ ok: boolean }>(`/api/profiles/${id}/clipboard`, {
      method: "POST",
      body: JSON.stringify({ text }),
    }),

  getClipboard: (id: string) =>
    request<{ text: string }>(`/api/profiles/${id}/clipboard`),

  // ── sing-box ──────────────────────────────────────────────────────────────

  getSingboxStatus: () => request<SingboxStatus>("/api/singbox/status"),

  parseSingboxProxyUrl: (url: string) =>
    request<ProxyNode>("/api/singbox/parse-url", {
      method: "POST",
      body: JSON.stringify({ url }),
    }),

  listSingboxConfigs: () => request<SingboxConfig[]>("/api/singbox/configs"),

  createSingboxConfig: (data: SingboxConfigCreate) =>
    request<SingboxConfig>("/api/singbox/configs", {
      method: "POST",
      body: JSON.stringify(data),
    }),

  updateSingboxConfig: (id: string, data: SingboxConfigUpdate) =>
    request<SingboxConfig>(`/api/singbox/configs/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(data),
    }),

  deleteSingboxConfig: (id: string) =>
    request<{ ok: boolean }>(`/api/singbox/configs/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),

  startSingboxConfig: (id: string) =>
    request<SingboxConfig>(`/api/singbox/configs/${encodeURIComponent(id)}/start`, {
      method: "POST",
    }),

  stopSingboxConfig: (id: string) =>
    request<SingboxConfig>(`/api/singbox/configs/${encodeURIComponent(id)}/stop`, {
      method: "POST",
    }),

  restartSingboxConfig: (id: string) =>
    request<SingboxConfig>(`/api/singbox/configs/${encodeURIComponent(id)}/restart`, {
      method: "POST",
    }),

  getSingboxLogs: (id: string, lines = 200) =>
    request<SingboxLogs>(
      `/api/singbox/configs/${encodeURIComponent(id)}/logs?lines=${lines}`,
    ),

  // ── license / kernels ─────────────────────────────────────────────────────

  getLicenseStatus: () => request<LicenseStatus>("/api/license/status"),

  startLicenseClaim: () =>
    request<ClaimState>("/api/license/claim/start", { method: "POST" }),

  pollLicenseClaim: () =>
    request<ClaimPollResult>("/api/license/claim/poll", { method: "POST" }),

  getLicenseProvision: () => request<ProvisionState>("/api/license/provision"),

  provisionKernel: (version?: string | null) =>
    request<{ started: boolean; provision: ProvisionState }>(
      "/api/license/provision",
      {
        method: "POST",
        body: JSON.stringify(version ? { version } : {}),
      },
    ),

  listKernels: () => request<KernelInventory>("/api/kernels"),

  checkLatestKernel: () => request<LatestKernelCheck>("/api/kernels/latest"),

  patchKernel: (version: string) =>
    request<{ ok: boolean; version: string; active_version: string | null }>(
      `/api/kernels/${encodeURIComponent(version)}/patch`,
      { method: "POST" },
    ),

  restoreKernel: (version: string) =>
    request<{ ok: boolean; version: string; active_version: string | null }>(
      `/api/kernels/${encodeURIComponent(version)}/restore`,
      { method: "POST" },
    ),
};

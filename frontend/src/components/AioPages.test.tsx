import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, type KernelInfo, type KernelInventory, type LicenseStatus, type SingboxConfig } from "../lib/api";
import { ProxiesPage } from "./ProxiesPage";
import { KernelsPage } from "./KernelsPage";
import { SettingsPanel } from "./SettingsPanel";

const config: SingboxConfig = {
  id: "cfg1",
  name: "US VLESS",
  url: "vless://11111111-1111-1111-1111-111111111111@vpn.example.com:443?security=tls",
  config: {
    outbounds: [
      {
        type: "vless",
        tag: "vless-out",
        server: "vpn.example.com",
        server_port: 443,
        uuid: "11111111-1111-1111-1111-111111111111",
      },
    ],
  },
  local_port: 20123,
  auto_start: false,
  created_at: "2026-12-27T00:00:00Z",
  updated_at: "2026-12-27T00:00:00Z",
  status: "stopped",
  pid: null,
  port: null,
  started_at: null,
  config_path: "/data/singbox/cfg1/config.json",
  log_path: "/data/singbox/cfg1/singbox.log",
  exit_code: null,
  last_error: null,
  binary_available: true,
};

const license: LicenseStatus = {
  key_set: true,
  key_masked: "cb_test…abcd",
  release_channel: "stable",
  platform: "linux-x64",
  upstream: "https://cloakbrowser.dev",
  cache_dir: "/data/cache",
  release_dir: "/data/cloak-license/release",
  local_pubkey: "89d4cb3e1234567890abcdef1234567890abcdef1234567890abcdef12345678",
  local_server: {
    running: true,
    host: "127.0.0.1",
    port: 18081,
    url: "http://127.0.0.1:18081",
    error: null,
  },
  active_version: "158.0.8127.36.1",
  state_versions: ["158.0.8127.36.1"],
  provisioned_versions: ["158.0.8127.36.1"],
  installed_versions: ["158.0.8127.36.1"],
  claim: { status: "idle", link: null, created_at: null, message: null },
  provision: {
    state: "idle",
    step: null,
    progress: 0,
    version: null,
    message: null,
    error: null,
    started_at: null,
    finished_at: null,
  },
};

const inventory: KernelInventory = {
  platform: "linux-x64",
  cache_dir: "/data/cache",
  release_dir: "/data/cloak-license/release",
  active_version: "158.0.8127.36.1",
  local_pubkey: license.local_pubkey,
  local_pubkey_b64: "iUyTro==",
  local_server: license.local_server,
  installed_versions: ["158.0.8127.36.1"],
  kernels: [
    {
      version: "158.0.8127.36.1",
      kind: "pro",
      path: "/data/cache/chromium-158.0.8127.36.1-pro",
      binary_path: "/data/cache/chromium-158.0.8127.36.1-pro/chrome",
      installed: true,
      patched: true,
      patched_kind: "local",
      pubkey_offset: 0x1234,
      patch_error: null,
      restore_available: true,
      has_table_key: true,
      table_verified: true,
      release_ready: true,
      active: true,
      selectable: true,
      provisioned: true,
      in_use: false,
      profiles: [{ id: "p1", name: "Work", pinned: false, status: "stopped" }],
    },
  ],
};

beforeEach(() => {
  vi.stubGlobal("confirm", vi.fn(() => true));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("ProxiesPage", () => {
  it("lists sing-box configs and starts an instance", async () => {
    vi.spyOn(api, "listSingboxConfigs").mockResolvedValue([config]);
    vi.spyOn(api, "getSingboxStatus").mockResolvedValue({
      binary_available: true,
      binary_path: "/usr/local/bin/sing-box",
      running_count: 0,
      configs_total: 1,
    });
    const startSpy = vi
      .spyOn(api, "startSingboxConfig")
      .mockResolvedValue({ ...config, status: "running", pid: 42 });

    render(<ProxiesPage />);

    expect(await screen.findByText("US VLESS")).toBeTruthy();
    expect(screen.getByText("Stopped")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Start/ }));
    await waitFor(() => expect(startSpy).toHaveBeenCalledWith("cfg1"));
  });

  it("parses a proxy URL and creates a new config with auto port", async () => {
    const url =
      "vless://11111111-1111-1111-1111-111111111111@vpn.example.com:443?type=ws&security=reality&pbk=pubkey&sid=ab";
    vi.spyOn(api, "listSingboxConfigs").mockResolvedValue([]);
    vi.spyOn(api, "getSingboxStatus").mockResolvedValue({
      binary_available: true,
      binary_path: "/usr/local/bin/sing-box",
      running_count: 0,
      configs_total: 0,
    });
    const parseSpy = vi.spyOn(api, "parseSingboxProxyUrl").mockResolvedValue({
      protocol: "vless",
      host: "vpn.example.com",
      port: 443,
      name: "",
      username: "",
      password: "",
      uuid: "11111111-1111-1111-1111-111111111111",
      transport: "ws",
      security: "reality",
      flow: "",
      server_name: "",
      public_key: "pubkey",
      short_id: "ab",
      alpn: [],
      insecure: false,
      path: "",
      ws_host: "",
      service_name: "",
      extra: {},
    });
    const createSpy = vi
      .spyOn(api, "createSingboxConfig")
      .mockResolvedValue({ ...config, id: "cfg2", name: "JP VLESS", url });

    render(<ProxiesPage />);

    const newButtons = await screen.findAllByRole("button", {
      name: /New config/,
    });
    fireEvent.click(newButtons[0]);

    fireEvent.change(screen.getByPlaceholderText("e.g. VLESS US-1"), {
      target: { value: "JP VLESS" },
    });
    fireEvent.change(screen.getByPlaceholderText(/vless:\/\//), {
      target: { value: url },
    });
    fireEvent.click(screen.getByRole("button", { name: /Parse & preview/ }));
    await waitFor(() => expect(parseSpy).toHaveBeenCalledWith(url));

    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() =>
      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "JP VLESS",
          url,
          auto_start: false,
        }),
      ),
    );
    expect(createSpy.mock.calls[0][0].local_port).toBeUndefined();
  });
});

describe("KernelsPage", () => {
  it("shows inventory, usage and patch restore", async () => {
    vi.spyOn(api, "listKernels").mockResolvedValue(inventory);
    vi.spyOn(api, "getLicenseStatus").mockResolvedValue(license);
    const restoreSpy = vi.spyOn(api, "restoreKernel").mockResolvedValue({
      ok: true,
      version: "158.0.8127.36.1",
      active_version: null,
    });

    render(<KernelsPage />);

    expect(await screen.findByText("Patched (local key)")).toBeTruthy();
    expect(screen.getByText("Work")).toBeTruthy();
    expect(screen.getByText("Active")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Restore patch/ }));
    await waitFor(() =>
      expect(restoreSpy).toHaveBeenCalledWith("158.0.8127.36.1"),
    );
  });

  it("checks the latest kernel and provisions it", async () => {
    vi.spyOn(api, "listKernels").mockResolvedValue(inventory);
    vi.spyOn(api, "getLicenseStatus").mockResolvedValue(license);
    const checkSpy = vi.spyOn(api, "checkLatestKernel").mockResolvedValue({
      version: "159.0.0.0.1",
      requested_channel: "stable",
      resolved_channel: "stable",
      fallback: false,
      current: "158.0.8127.36.1",
      latest: "159.0.0.0.1",
      update_available: true,
      installed_versions: inventory.installed_versions,
      provisioned_versions: license.provisioned_versions,
    });
    const provisionSpy = vi.spyOn(api, "provisionKernel").mockResolvedValue({
      started: true,
      provision: {
        ...license.provision,
        state: "running",
        step: "resolving",
        progress: 1,
        version: "159.0.0.0.1",
      },
    });

    render(<KernelsPage />);
    await screen.findByText("Patched (local key)");

    fireEvent.click(screen.getByRole("button", { name: /Check latest/ }));
    await waitFor(() => expect(checkSpy).toHaveBeenCalled());
    expect(await screen.findByText(/Newer kernel available/)).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: /Download & provision 159\.0\.0\.0\.1/ }),
    );
    await waitFor(() =>
      expect(provisionSpy).toHaveBeenCalledWith("159.0.0.0.1"),
    );
  });
  it("refreshes all kernel data and downloads a historical row", async () => {
    const historical: KernelInfo = {
      version: "156.0.8078.47.8",
      kind: "pro",
      path: "/data/cache/chromium-156.0.8078.47.8-pro",
      binary_path: "/data/cache/chromium-156.0.8078.47.8-pro/chrome",
      installed: false,
      patched: null,
      patched_kind: null,
      pubkey_offset: null,
      patch_error: null,
      restore_available: false,
      has_table_key: false,
      table_verified: false,
      release_ready: false,
      active: false,
      selectable: false,
      provisioned: false,
      in_use: false,
      profiles: [],
    };
    const listSpy = vi.spyOn(api, "listKernels").mockResolvedValue({
      ...inventory,
      kernels: [...inventory.kernels, historical],
    });
    vi.spyOn(api, "getLicenseStatus").mockResolvedValue(license);
    const checkSpy = vi.spyOn(api, "checkLatestKernel").mockResolvedValue({
      version: "159.0.8154.58.4",
      requested_channel: "stable",
      resolved_channel: "stable",
      fallback: false,
      current: "158.0.8127.36.1",
      latest: "159.0.8154.58.4",
      update_available: true,
      installed_versions: inventory.installed_versions,
      provisioned_versions: license.provisioned_versions,
    });
    const provisionSpy = vi.spyOn(api, "provisionKernel").mockResolvedValue({
      started: true,
      provision: {
        ...license.provision,
        state: "running",
        step: "resolving",
        progress: 1,
        version: "156.0.8078.47.8",
      },
    });

    render(<KernelsPage />);

    const heading = await screen.findByText("156.0.8078.47.8");
    const row = heading.closest("div.rounded-lg") as HTMLElement;
    expect(within(row).getByText("Not installed")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Refresh all/ }));
    await waitFor(() => expect(checkSpy).toHaveBeenCalled());
    expect(listSpy.mock.calls.length).toBeGreaterThanOrEqual(2);

    fireEvent.click(
      within(row).getByRole("button", { name: /Download & provision/ }),
    );
    await waitFor(() =>
      expect(provisionSpy).toHaveBeenCalledWith("156.0.8078.47.8"),
    );
  });
});

describe("SettingsPanel GitHub claim", () => {
  it("starts a claim and shows the GitHub login link", async () => {
    vi.spyOn(api, "getSettings").mockResolvedValue({
      license_key_set: false,
      license_key_masked: null,
      release_channel: "stable",
    });
    vi.spyOn(api, "getLicenseStatus").mockResolvedValue({
      ...license,
      key_set: false,
      key_masked: null,
    });
    const startSpy = vi.spyOn(api, "startLicenseClaim").mockResolvedValue({
      status: "pending",
      link: "https://cloakbrowser.dev/#claim=abc123",
      created_at: "2026-12-27T00:00:00Z",
      message: "Open the link, sign in with GitHub and confirm your email",
    });

    render(<SettingsPanel onClose={vi.fn()} onSaved={vi.fn()} />);
    const button = await screen.findByRole("button", {
      name: /Login with GitHub/,
    });
    fireEvent.click(button);

    await waitFor(() => expect(startSpy).toHaveBeenCalled());
    const link = await screen.findByRole("link", {
      name: "Open GitHub login",
    });
    expect(link.getAttribute("href")).toBe(
      "https://cloakbrowser.dev/#claim=abc123",
    );
  });
});

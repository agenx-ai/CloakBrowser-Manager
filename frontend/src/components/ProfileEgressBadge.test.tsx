import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, type Profile, type ProfileEgressResult } from "../lib/api";
import { ProfileEgressBadge } from "./ProfileEgressBadge";

function profile(overrides: Partial<Profile> = {}): Profile {
  return {
    id: "profile-1",
    name: "Egress Profile",
    fingerprint_seed: 1,
    proxy: null,
    timezone: null,
    locale: null,
    screen_width: 1920,
    screen_height: 1080,
    gpu_family: "auto",
    humanize: false,
    human_preset: "default",
    geoip: false,
    clipboard_sync: true,
    auto_launch: false,
    color_scheme: null,
    launch_args: [],
    extension_paths: [],
    allow_3p_cookies: true,
    search_engine: "google",
    capture_preview: true,
    restore_session: true,
    transparent_proxy: false,
    portable_cookies: false,
    notes: null,
    browser_version: null,
    singbox_config_id: null,
    user_data_dir: "/data/profiles/profile-1",
    created_at: "",
    updated_at: "",
    sort_order: 0,
    tags: [],
    status: "running",
    runtime_mode: "docker",
    viewer_mode: "vnc",
    vnc_ws_port: null,
    cdp_url: null,
    last_error: null,
    ...overrides,
  };
}

function egress(overrides: Partial<ProfileEgressResult> = {}): ProfileEgressResult {
  return {
    ok: true,
    ip: "150.230.107.230",
    country: "US",
    city: "Los Angeles",
    timezone: "America/Los_Angeles",
    latency_ms: 42,
    error: null,
    checked_at: "2026-12-28T12:00:00Z",
    cached: false,
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ProfileEgressBadge", () => {
  it("loads and displays the profile exit IP with refresh", async () => {
    const spy = vi
      .spyOn(api, "getProfileEgress")
      .mockResolvedValueOnce(egress())
      .mockResolvedValueOnce(
        egress({ ip: "203.0.113.9", country: "JP", city: "Tokyo" }),
      );

    render(<ProfileEgressBadge profile={profile()} />);
    expect(screen.getByText("Checking...")).toBeTruthy();

    await waitFor(() => {
      expect(screen.getByText("US · 150.230.107.230")).toBeTruthy();
    });
    expect(screen.getByTitle(/Los Angeles/)).toBeTruthy();
    expect(spy).toHaveBeenCalledWith("profile-1", false);

    fireEvent.click(screen.getByRole("button", { name: "Refresh kernel IP" }));

    await waitFor(() => {
      expect(spy).toHaveBeenLastCalledWith("profile-1", true);
    });
    await waitFor(() => {
      expect(screen.getByText("JP · 203.0.113.9")).toBeTruthy();
    });
  });

  it("shows an unavailable state and error tooltip", async () => {
    vi.spyOn(api, "getProfileEgress").mockResolvedValue(
      egress({ ok: false, ip: null, country: null, error: "proxy unreachable" }),
    );

    render(<ProfileEgressBadge profile={profile()} />);

    await waitFor(() => {
      expect(screen.getByText("Unavailable")).toBeTruthy();
    });
    expect(screen.getByTitle("proxy unreachable")).toBeTruthy();
  });

  it("does not probe and shows not running when the profile is stopped", () => {
    const spy = vi.spyOn(api, "getProfileEgress");

    render(<ProfileEgressBadge profile={profile({ status: "stopped" })} />);

    expect(screen.getByText("Not running")).toBeTruthy();
    expect(spy).not.toHaveBeenCalled();
    const refresh = screen.getByRole("button", {
      name: "Refresh kernel IP",
    }) as HTMLButtonElement;
    expect(refresh.disabled).toBe(true);
  });

  it("clears the shown IP when the profile stops", async () => {
    vi.spyOn(api, "getProfileEgress").mockResolvedValue(egress());

    const { rerender } = render(<ProfileEgressBadge profile={profile()} />);
    await waitFor(() => {
      expect(screen.getByText("US · 150.230.107.230")).toBeTruthy();
    });

    rerender(<ProfileEgressBadge profile={profile({ status: "stopped" })} />);

    expect(screen.getByText("Not running")).toBeTruthy();
    expect(screen.queryByText("US · 150.230.107.230")).toBeNull();
  });

  it("reloads when the selected profile changes", async () => {
    const spy = vi
      .spyOn(api, "getProfileEgress")
      .mockResolvedValue(egress());

    const { rerender } = render(<ProfileEgressBadge profile={profile()} />);
    await waitFor(() => {
      expect(spy).toHaveBeenCalledWith("profile-1", false);
    });

    spy.mockResolvedValueOnce(
      egress({ ip: "198.51.100.20", country: "SG", city: "Singapore" }),
    );
    rerender(
      <ProfileEgressBadge profile={profile({ id: "profile-2", name: "Second" })} />,
    );

    await waitFor(() => {
      expect(spy).toHaveBeenLastCalledWith("profile-2", false);
    });
    await waitFor(() => {
      expect(screen.getByText("SG · 198.51.100.20")).toBeTruthy();
    });
  });
});

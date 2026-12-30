import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { KernelInfo, Profile, SingboxConfig } from "../lib/api";
import { ProfileList } from "./ProfileList";

function profile(overrides: Partial<Profile>): Profile {
  return {
    id: "profile-1",
    name: "Base Profile",
    fingerprint_seed: 12345,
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
    notes: null,
    cdp_token: "cbp_abcdefghijklmnopqrstuv",
    user_data_dir: "/data/profiles/profile-1",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    sort_order: 0,
    tags: [],
    status: "stopped",
    runtime_mode: "docker",
    viewer_mode: "vnc",
    vnc_ws_port: null,
    cdp_url: null,
    last_error: null,
    ...overrides,
  };
}

function renderList(
  profiles: Profile[],
  options: { singboxConfigs?: SingboxConfig[]; kernels?: KernelInfo[] } = {},
) {
  render(
    <ProfileList
      profiles={profiles}
      selectedId={null}
      onSelect={vi.fn()}
      onNew={vi.fn()}
      onReorder={vi.fn()}
      singboxConfigs={options.singboxConfigs ?? []}
      kernels={options.kernels ?? []}
    />,
  );
}

function singboxConfig(overrides: Partial<SingboxConfig> = {}): SingboxConfig {
  return {
    id: "cfg-1",
    name: "vls1",
    url: "",
    config: {},
    local_port: 20000,
    auto_start: true,
    created_at: "",
    updated_at: "",
    status: "stopped",
    pid: null,
    port: null,
    started_at: null,
    config_path: "",
    log_path: "",
    exit_code: null,
    last_error: null,
    binary_available: true,
    ...overrides,
  };
}

function kernelInfo(overrides: Partial<KernelInfo> = {}): KernelInfo {
  return {
    version: "159.0.8154.58.4",
    kind: "pro",
    path: "",
    binary_path: "",
    installed: true,
    patched: true,
    patched_kind: "local",
    pubkey_offset: 0,
    patch_error: null,
    restore_available: false,
    has_table_key: true,
    table_verified: true,
    release_ready: true,
    active: true,
    selectable: true,
    provisioned: true,
    in_use: false,
    profiles: [],
    ...overrides,
  };
}

function pressed(name: RegExp): string | null {
  return screen.getByRole("button", { name }).getAttribute("aria-pressed");
}

describe("ProfileList", () => {
  it("keeps tag names out of text search", () => {
    renderList([
      profile({
        id: "tagged",
        name: "Tagged Account",
        tags: [{ tag: "claude", color: null }],
      }),
      profile({ id: "plain", name: "Plain Account" }),
    ]);

    fireEvent.change(screen.getByPlaceholderText("Search profiles..."), {
      target: { value: "claude" },
    });

    expect(screen.queryByText("Tagged Account")).toBeNull();
    expect(screen.queryByText("Plain Account")).toBeNull();
    expect(screen.queryByText("No matches")).not.toBeNull();
  });

  it("defaults to All and toggles All and Ungrouped as mutually exclusive filters", () => {
    renderList([
      profile({ id: "plain", name: "Plain Account" }),
      profile({
        id: "claude",
        name: "Claude Account",
        tags: [{ tag: "claude", color: null }],
      }),
      profile({
        id: "team",
        name: "Team Account",
        tags: [{ tag: "team", color: null }],
      }),
    ]);

    expect(pressed(/^All\s+3$/)).toBe("true");
    expect(pressed(/^Ungrouped\s+1$/)).toBe("false");
    expect(screen.queryByText("Plain Account")).not.toBeNull();
    expect(screen.queryByText("Claude Account")).not.toBeNull();
    expect(screen.queryByText("Team Account")).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /^Ungrouped\s+1$/ }));

    expect(pressed(/^All\s+3$/)).toBe("false");
    expect(pressed(/^Ungrouped\s+1$/)).toBe("true");
    expect(screen.queryByText("Plain Account")).not.toBeNull();
    expect(screen.queryByText("Claude Account")).toBeNull();
    expect(screen.queryByText("Team Account")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /^All\s+3$/ }));

    expect(pressed(/^All\s+3$/)).toBe("true");
    expect(pressed(/^Ungrouped\s+1$/)).toBe("false");
    expect(screen.queryByText("Claude Account")).not.toBeNull();
    expect(screen.queryByText("Team Account")).not.toBeNull();
  });

  it("filters ordinary tags with multi-select AND semantics and returns to All when cleared", () => {
    renderList([
      profile({
        id: "claude",
        name: "Claude Account",
        tags: [{ tag: "claude", color: null }],
      }),
      profile({
        id: "team",
        name: "Team Account",
        tags: [{ tag: "team", color: null }],
      }),
      profile({
        id: "both",
        name: "Claude Team Account",
        tags: [
          { tag: "claude", color: null },
          { tag: "team", color: null },
        ],
      }),
    ]);

    fireEvent.click(screen.getByRole("button", { name: /^claude\s+2$/ }));

    expect(pressed(/^claude\s+2$/)).toBe("true");
    expect(screen.queryByText("Claude Account")).not.toBeNull();
    expect(screen.queryByText("Claude Team Account")).not.toBeNull();
    expect(screen.queryByText("Team Account")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /^team\s+2$/ }));

    expect(pressed(/^claude\s+2$/)).toBe("true");
    expect(pressed(/^team\s+2$/)).toBe("true");
    expect(screen.queryByText("Claude Team Account")).not.toBeNull();
    expect(screen.queryByText("Claude Account")).toBeNull();
    expect(screen.queryByText("Team Account")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /^team\s+2$/ }));
    fireEvent.click(screen.getByRole("button", { name: /^claude\s+2$/ }));

    expect(pressed(/^All\s+3$/)).toBe("true");
    expect(screen.queryByText("Claude Account")).not.toBeNull();
    expect(screen.queryByText("Team Account")).not.toBeNull();
  });

  it("wraps tag filters instead of using horizontal scrolling", () => {
    renderList([
      profile({
        id: "claude",
        name: "Claude Account",
        tags: [{ tag: "claude", color: null }],
      }),
    ]);

    const filterGroup = screen.getByRole("group", { name: "Profile tag filters" });
    expect(filterGroup.className).toContain("flex-wrap");
    expect(filterGroup.className).not.toContain("overflow-x-auto");
  });

  it("filters profiles by notes and keeps notes in the row tooltip", () => {
    renderList([
      profile({ id: "noted", name: "Noted Account", notes: "billing appeal sent" }),
      profile({ id: "unrelated", name: "Unrelated Account", notes: "clean" }),
    ]);

    const notedItem = screen.getByText("Noted Account").closest("button");
    expect(notedItem?.getAttribute("title")).toContain("Notes: billing appeal sent");

    fireEvent.change(screen.getByPlaceholderText("Search profiles..."), {
      target: { value: "appeal" },
    });

    expect(screen.queryByText("Noted Account")).not.toBeNull();
    expect(screen.queryByText("Unrelated Account")).toBeNull();
  });

  it("renders two-line rows with basic configuration metadata", () => {
    renderList(
      [
        profile({
          id: "compact",
          name: "Compact Account",
          timezone: "Asia/Shanghai",
          locale: "zh-CN",
          proxy: "http://user:secret@127.0.0.1:7890/path",
          notes: "team note",
          tags: [{ tag: "team", color: null }],
        }),
      ],
      { kernels: [kernelInfo()] },
    );

    const item = screen.getByText("Compact Account").closest("button");
    expect(item).not.toBeNull();
    expect(item?.children).toHaveLength(2);
    expect(item?.textContent).toContain(
      "Asia/Shanghai · zh-CN · 159.0.8154.58.4 · 127.0.0.1:7890",
    );
    expect(item?.textContent).not.toContain("secret");
    expect(item?.getAttribute("title")).toContain("Notes: team note");
    expect(item?.getAttribute("title")).toContain("Tags: team");

    const itemQueries = within(item as HTMLElement);
    expect(itemQueries.getByTitle("team")).toBeTruthy();
    expect(itemQueries.queryByText("team")).toBeNull();
  });

  it("shows auto fallbacks and sing-box config names", () => {
    renderList(
      [
        profile({ id: "auto", name: "Auto Account" }),
        profile({
          id: "pinned",
          name: "Pinned Account",
          browser_version: "158.0.8127.36.1",
          singbox_config_id: "cfg-1",
        }),
      ],
      {
        singboxConfigs: [singboxConfig({ name: "vls-main" })],
        kernels: [kernelInfo()],
      },
    );

    const autoItem = screen.getByText("Auto Account").closest("button");
    expect(autoItem?.textContent).toContain(
      "TZ auto · Locale auto · 159.0.8154.58.4 · Direct",
    );

    const pinnedItem = screen.getByText("Pinned Account").closest("button");
    expect(pinnedItem?.textContent).toContain("158.0.8127.36.1 · vls-main");
    expect(pinnedItem?.getAttribute("title")).toContain("158.0.8127.36.1 (pinned)");
  });

  it("disables drag ordering while a tag filter is active", () => {
    renderList([
      profile({
        id: "team",
        name: "Team Account",
        tags: [{ tag: "team", color: null }],
      }),
    ]);

    const row = screen.getByText("Team Account").closest("button");
    expect(row?.className).toContain("cursor-grab");

    fireEvent.click(screen.getByRole("button", { name: /^team\s+1$/ }));

    expect(row?.className).not.toContain("cursor-grab");
  });
});

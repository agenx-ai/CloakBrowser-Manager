import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Profile, SingboxConfig } from "../lib/api";
import { ProfileForm } from "./ProfileForm";

function profile(status: Profile["status"]): Profile {
  return {
    id: "p1",
    name: "Work",
    fingerprint_seed: 1,
    proxy: null,
    timezone: null,
    locale: null,
    screen_width: 1920,
    screen_height: 1080,
    gpu_family: "auto",
    humanize: false,
    human_preset: "default",
    geoip: true,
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
    tags: [],
    user_data_dir: "/data/profiles/p1",
    created_at: "",
    updated_at: "",
    status,
  } as unknown as Profile;
}

function renderForm(status: Profile["status"]) {
  const onDuplicate = vi.fn().mockResolvedValue(undefined);
  render(
    <ProfileForm
      profile={profile(status)}
      hostOs="linux"
      viewerMode="vnc"
      onSave={vi.fn()}
      onDuplicate={onDuplicate}
      onCancel={vi.fn()}
    />,
  );
  return onDuplicate;
}

describe("ProfileForm defaults", () => {
  it("enables transparent proxy by default when a sing-box config is selected", () => {
    const singboxConfig = {
      id: "cfg-1",
      name: "vls1",
      url: "vless://11111111-1111-1111-1111-111111111111@vpn.example.com:443",
      config: {},
      local_port: 20000,
      auto_start: false,
      created_at: "",
      updated_at: "",
      status: "running",
      pid: 1,
      port: 20000,
      started_at: null,
      config_path: "",
      log_path: "",
      exit_code: null,
      last_error: null,
      binary_available: true,
    } as SingboxConfig;
    render(
      <ProfileForm
        profile={null}
        hostOs="linux"
        viewerMode="vnc"
        onSave={vi.fn()}
        onCancel={vi.fn()}
        singboxConfigs={[singboxConfig]}
      />,
    );
    const transparent = screen.getByLabelText(
      /Transparent proxy connection/,
    ) as HTMLInputElement;
    expect(transparent.checked).toBe(false);

    const select = screen.getByText(/vls1/).closest("select") as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "cfg-1" } });
    expect(transparent.checked).toBe(true);

    fireEvent.click(transparent);
    expect(transparent.checked).toBe(false);
  });

  it("enables human-like behavior by default for new profiles", () => {
    render(
      <ProfileForm
        profile={null}
        hostOs="linux"
        viewerMode="vnc"
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    const checkbox = screen.getByLabelText(
      /Human-like mouse, keyboard, and scroll behavior/,
    ) as HTMLInputElement;
    expect(checkbox.checked).toBe(true);
  });
});

describe("ProfileForm read-only mode", () => {
  it("shows running configuration as read-only", () => {
    render(
      <ProfileForm
        profile={profile("running")}
        hostOs="linux"
        viewerMode="vnc"
        readOnly
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    expect(
      screen.getByText(/Configuration is read-only until the profile is stopped/),
    ).toBeTruthy();
    const name = screen.getByDisplayValue("Work") as HTMLInputElement;
    expect((name.closest("fieldset") as HTMLFieldSetElement).disabled).toBe(true);
    const save = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
  });
});

describe("ProfileForm duplicate split button", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("Escape closes the menu and returns focus to the trigger", () => {
    renderForm("stopped");
    const trigger = screen.getByLabelText("Duplicate options");
    fireEvent.click(trigger);
    const item = screen.getByRole("menuitem", { name: /Settings and fingerprint only/ });
    item.focus();
    expect(document.activeElement).toBe(item);

    fireEvent.keyDown(document, { key: "Escape" });

    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("closes on an outside click", () => {
    renderForm("stopped");
    fireEvent.click(screen.getByLabelText("Duplicate options"));
    expect(screen.getByRole("menu")).toBeTruthy();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("offers browser state only for a stopped profile", () => {
    renderForm("running");
    fireEvent.click(screen.getByLabelText("Duplicate options"));
    const item = screen.getByRole("menuitem", { name: /With browser state/ }) as HTMLButtonElement;
    expect(item.disabled).toBe(true);
    expect(screen.getByText("Stop the profile first")).toBeTruthy();
  });

  it("the button itself is a config-only copy; the menu item asks for state", async () => {
    vi.stubGlobal("confirm", vi.fn(() => true));
    const onDuplicate = renderForm("stopped");
    const trigger = screen.getByLabelText("Duplicate options") as HTMLButtonElement;

    fireEvent.click(screen.getByTitle("Duplicate settings and fingerprint only"));
    expect(onDuplicate).toHaveBeenLastCalledWith(false);
    // Both halves are disabled while a duplicate is in flight
    await waitFor(() => expect(trigger.disabled).toBe(false));

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitem", { name: /With browser state/ }));
    expect(onDuplicate).toHaveBeenLastCalledWith(true);
    expect(screen.queryByRole("menu")).toBeNull();
  });
});

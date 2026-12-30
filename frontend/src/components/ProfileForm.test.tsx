import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api";
import type { Profile, PortableCookieStatus, SingboxConfig } from "../lib/api";
import { ProfileForm } from "./ProfileForm";

const emptyCookieStatus: PortableCookieStatus = {
  profile_id: "p1",
  exists: true,
  total: 0,
  portable: 0,
  legacy: 0,
  plaintext: 0,
  unsupported: 0,
};

beforeEach(() => {
  vi.spyOn(api, "getPortableCookieStatus").mockResolvedValue(emptyCookieStatus);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "clipboard");
});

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
    browser_version: null,
    singbox_config_id: null,
    cdp_token: "cbp_abcdefghijklmnopqrstuv",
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

describe("ProfileForm portable cookies", () => {
  it("defaults new profiles to portable cookies", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(
      <ProfileForm
        profile={null}
        hostOs="linux"
        viewerMode="vnc"
        onSave={onSave}
        onCancel={vi.fn()}
      />,
    );
    const checkbox = screen.getByLabelText(/Portable cookies/) as HTMLInputElement;
    expect(checkbox.checked).toBe(true);

    fireEvent.change(screen.getByPlaceholderText("e.g. Amazon Seller #1"), {
      target: { value: "New Profile" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() =>
      expect(onSave).toHaveBeenCalledWith(
        expect.objectContaining({ portable_cookies: true }),
      ),
    );
  });

  it("prompts to convert old cookies when enabling portable cookies", async () => {
    const legacyStatus: PortableCookieStatus = {
      ...emptyCookieStatus,
      total: 3,
      legacy: 3,
    };
    const migrate = vi
      .spyOn(api, "getPortableCookieStatus")
      .mockResolvedValue(legacyStatus);
    const migrateCookies = vi.spyOn(api, "migratePortableCookies").mockResolvedValue({
      ...emptyCookieStatus,
      total: 3,
      portable: 3,
      legacy: 0,
      dry_run: false,
      converted: 3,
      backup_path: "/data/backups/cookies/p1/Cookies-test.bak",
      portable_cookies: true,
    });

    render(
      <ProfileForm
        profile={profile("stopped")}
        hostOs="linux"
        viewerMode="vnc"
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    expect(await screen.findByText(/3 old-format cookie\(s\) can be converted/)).toBeTruthy();

    fireEvent.click(screen.getByLabelText(/Portable cookies/));
    expect(await screen.findByText(/3 cookie\(s\) in this profile use the old format/)).toBeTruthy();
    expect(migrate).toHaveBeenCalledWith("p1");
    expect(migrateCookies).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Enable without converting" }));
    expect((screen.getByLabelText(/Portable cookies/) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText(/old-format cookie\(s\) were left unchanged/)).toBeTruthy();
    expect(migrateCookies).not.toHaveBeenCalled();
  });

  it("converts old cookies and enables the setting", async () => {
    const legacyStatus: PortableCookieStatus = {
      ...emptyCookieStatus,
      total: 3,
      legacy: 3,
    };
    vi.spyOn(api, "getPortableCookieStatus").mockResolvedValue(legacyStatus);
    const migrateCookies = vi.spyOn(api, "migratePortableCookies").mockResolvedValue({
      ...emptyCookieStatus,
      total: 3,
      portable: 3,
      legacy: 0,
      dry_run: false,
      converted: 3,
      backup_path: "/data/backups/cookies/p1/Cookies-test.bak",
      portable_cookies: true,
    });

    render(
      <ProfileForm
        profile={profile("stopped")}
        hostOs="linux"
        viewerMode="vnc"
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    expect(await screen.findByText(/3 old-format cookie\(s\) can be converted/)).toBeTruthy();

    fireEvent.click(screen.getByLabelText(/Portable cookies/));
    fireEvent.click(await screen.findByRole("button", { name: "Convert & enable" }));

    await waitFor(() => expect(migrateCookies).toHaveBeenCalledWith("p1"));
    expect((screen.getByLabelText(/Portable cookies/) as HTMLInputElement).checked).toBe(true);
    expect(await screen.findByText(/Converted 3 cookie\(s\) to the portable format/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Convert & enable" })).toBeNull();
  });

  it("keeps the checkbox off when the conversion prompt is cancelled", async () => {
    vi.spyOn(api, "getPortableCookieStatus").mockResolvedValue({
      ...emptyCookieStatus,
      total: 2,
      legacy: 2,
    });
    const migrateCookies = vi.spyOn(api, "migratePortableCookies");

    render(
      <ProfileForm
        profile={profile("stopped")}
        hostOs="linux"
        viewerMode="vnc"
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    fireEvent.click(await screen.findByLabelText(/Portable cookies/));
    const prompt = await screen.findByText(/2 cookie\(s\) in this profile use the old format/);
    fireEvent.click(within(prompt.parentElement as HTMLElement).getByRole("button", { name: "Cancel" }));

    expect((screen.getByLabelText(/Portable cookies/) as HTMLInputElement).checked).toBe(false);
    expect(screen.queryByRole("button", { name: "Convert & enable" })).toBeNull();
    expect(migrateCookies).not.toHaveBeenCalled();
  });

  it("shows a conversion error without enabling the checkbox", async () => {
    vi.spyOn(api, "getPortableCookieStatus").mockResolvedValue({
      ...emptyCookieStatus,
      total: 1,
      legacy: 1,
    });
    vi.spyOn(api, "migratePortableCookies").mockRejectedValue(
      new Error("migration failed"),
    );

    render(
      <ProfileForm
        profile={profile("stopped")}
        hostOs="linux"
        viewerMode="vnc"
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    fireEvent.click(await screen.findByLabelText(/Portable cookies/));
    fireEvent.click(await screen.findByRole("button", { name: "Convert & enable" }));

    expect((await screen.findByRole("alert")).textContent).toContain("Cookie conversion failed");
    expect((screen.getByLabelText(/Portable cookies/) as HTMLInputElement).checked).toBe(false);
    expect(screen.getByRole("button", { name: "Convert & enable" })).toBeTruthy();
  });

  it("converts from the inline button without toggling first", async () => {
    vi.spyOn(api, "getPortableCookieStatus").mockResolvedValue({
      ...emptyCookieStatus,
      total: 2,
      legacy: 2,
    });
    const migrateCookies = vi.spyOn(api, "migratePortableCookies").mockResolvedValue({
      ...emptyCookieStatus,
      total: 2,
      portable: 2,
      legacy: 0,
      dry_run: false,
      converted: 2,
      backup_path: null,
      portable_cookies: true,
    });

    render(
      <ProfileForm
        profile={profile("stopped")}
        hostOs="linux"
        viewerMode="vnc"
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Convert cookies" }));
    await waitFor(() => expect(migrateCookies).toHaveBeenCalledWith("p1"));
    await waitFor(() =>
      expect((screen.getByLabelText(/Portable cookies/) as HTMLInputElement).checked).toBe(true),
    );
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

describe("ProfileForm CDP auth token", () => {
  it("copies the profile CDP info from the header even when read-only", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    render(
      <ProfileForm
        profile={profile("running")}
        hostOs="linux"
        viewerMode="vnc"
        readOnly
        onSave={vi.fn()}
        onDelete={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    const copyButton = screen.getByRole("button", {
      name: "Copy CDP connection info",
    }) as HTMLButtonElement;
    expect(copyButton.disabled).toBe(false);
    fireEvent.click(copyButton);

    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        [
          "CloakBrowser Profile Info:",
          "- Profile Name: Work",
          `- Profile CDP: ${window.location.origin}/api/profiles/p1/cdp`,
          "- Authorization: Bearer cbp_abcdefghijklmnopqrstuv",
        ].join("\n"),
      ),
    );
  });

  it("loads the token and disables the field while running", async () => {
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
    const token = screen.getByLabelText("CDP Auth Token") as HTMLInputElement;
    expect(token.value).toBe("cbp_abcdefghijklmnopqrstuv");
    const fieldset = token.closest("fieldset") as HTMLFieldSetElement;
    expect(fieldset.disabled).toBe(true);
    const generate = screen.getByRole("button", {
      name: "Generate random CDP token",
    }) as HTMLButtonElement;
    expect(generate.closest("fieldset")).toBe(fieldset);
    await waitFor(() => expect(api.getPortableCookieStatus).toHaveBeenCalled());
  });

  it("generates a random token and saves it", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(
      <ProfileForm
        profile={profile("stopped")}
        hostOs="linux"
        viewerMode="vnc"
        onSave={onSave}
        onCancel={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Generate random CDP token" }));
    const token = (screen.getByLabelText("CDP Auth Token") as HTMLInputElement).value;
    expect(token).toMatch(/^cbp_[A-Za-z0-9_-]{22}$/);

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ cdp_token: token })),
    );
  });

  it("saves a manually entered token", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(
      <ProfileForm
        profile={profile("stopped")}
        hostOs="linux"
        viewerMode="vnc"
        onSave={onSave}
        onCancel={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText("CDP Auth Token"), {
      target: { value: "manual-token-1234567890" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(onSave).toHaveBeenCalledWith(
        expect.objectContaining({ cdp_token: "manual-token-1234567890" }),
      ),
    );
  });

  it("rejects an empty or invalid token before saving", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(
      <ProfileForm
        profile={profile("stopped")}
        hostOs="linux"
        viewerMode="vnc"
        onSave={onSave}
        onCancel={vi.fn()}
      />,
    );
    const token = screen.getByLabelText("CDP Auth Token") as HTMLInputElement;
    fireEvent.change(token, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toMatch(/16-128 visible ASCII/);

    fireEvent.change(token, { target: { value: "has space 1234567890" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toMatch(/16-128 visible ASCII/);
  });

  it("leaves the token blank for the server to generate on create", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(
      <ProfileForm
        profile={null}
        hostOs="linux"
        viewerMode="vnc"
        onSave={onSave}
        onCancel={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByPlaceholderText("e.g. Amazon Seller #1"), {
      target: { value: "New Profile" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0].cdp_token).toBeUndefined();
  });
});

describe("ProfileForm duplicate split button", () => {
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

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import { api, type Profile } from "./lib/api";
import { useProfiles } from "./hooks/useProfiles";

vi.mock("./lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      authStatus: vi.fn(),
      getConfig: vi.fn(),
      getStatus: vi.fn(),
      checkUpdate: vi.fn(),
      logout: vi.fn(),
      listSingboxConfigs: vi.fn(),
      listKernels: vi.fn(),
      getProfileEgress: vi.fn(),
    },
    setOnUnauthorized: vi.fn(),
  };
});

vi.mock("./hooks/useProfiles", () => ({
  useProfiles: vi.fn(),
}));

vi.mock("./components/ProfileViewer", () => ({
  ProfileViewer: () => <div>VNC viewer</div>,
}));

vi.mock("./components/NativeWindowStatus", () => ({
  NativeWindowStatus: () => <div>Native window</div>,
}));

const mockApi = api as typeof api & {
  authStatus: ReturnType<typeof vi.fn>;
  getConfig: ReturnType<typeof vi.fn>;
  getStatus: ReturnType<typeof vi.fn>;
  checkUpdate: ReturnType<typeof vi.fn>;
  logout: ReturnType<typeof vi.fn>;
  listSingboxConfigs: ReturnType<typeof vi.fn>;
  listKernels: ReturnType<typeof vi.fn>;
  getProfileEgress: ReturnType<typeof vi.fn>;
};
const mockUseProfiles = useProfiles as ReturnType<typeof vi.fn>;

function profileFixture(overrides: Partial<Profile> = {}): Profile {
  return {
    id: "profile-1",
    name: "Profile",
    fingerprint_seed: 1,
    proxy: null,
    timezone: null,
    locale: null,
    screen_width: 1920,
    screen_height: 1080,
    gpu_family: "auto",
    humanize: true,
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
    transparent_proxy: true,
    portable_cookies: false,
    notes: null,
    browser_version: null,
    singbox_config_id: null,
    cdp_token: "cbp_abcdefghijklmnopqrstuv",
    user_data_dir: "/data/profiles/profile-1",
    created_at: "",
    updated_at: "",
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

beforeEach(() => {
  mockApi.authStatus.mockResolvedValue({ auth_required: false, authenticated: false });
  mockApi.getConfig.mockResolvedValue({ sidebar_width: "20rem" });
  mockApi.getStatus.mockRejectedValue(new Error("not available in unit test"));
  mockApi.checkUpdate.mockRejectedValue(new Error("not available in unit test"));
  mockApi.logout.mockResolvedValue({ ok: true });
  mockApi.listSingboxConfigs.mockResolvedValue([]);
  mockApi.listKernels.mockResolvedValue({ kernels: [] });
  mockApi.getProfileEgress.mockResolvedValue({
    ok: false,
    error: "egress not available in unit test",
    checked_at: "",
    cached: false,
  });
  mockUseProfiles.mockReturnValue({
    profiles: [],
    loading: false,
    error: null,
    refresh: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
    reorder: vi.fn(),
    launch: vi.fn(),
    stop: vi.fn(),
    reset: vi.fn(),
    duplicate: vi.fn(),
  });
});

describe("App", () => {
  it("applies the configured sidebar width", async () => {
    window.localStorage.clear();
    render(<App />);

    const sidebar = await screen.findByLabelText("Profile sidebar");

    await waitFor(() => expect(mockApi.getConfig).toHaveBeenCalled());
    await waitFor(() => expect(sidebar.getAttribute("style")).toContain("width: 320px"));
  });

  it("uses the widened default sidebar width when runtime config is unavailable", async () => {
    window.localStorage.clear();
    mockApi.getConfig.mockRejectedValue(new Error("unavailable"));
    render(<App />);

    const sidebar = await screen.findByLabelText("Profile sidebar");
    expect(sidebar.getAttribute("style")).toContain("width: 320px");
  });

  it("keeps the profile sidebar visible on Proxies and Kernels pages", async () => {
    window.localStorage.clear();
    mockApi.listSingboxConfigs.mockRejectedValue(new Error("skip"));
    vi.spyOn(api, "getSingboxStatus").mockRejectedValue(new Error("skip"));
    mockApi.listKernels.mockRejectedValue(new Error("skip"));
    vi.spyOn(api, "getLicenseStatus").mockRejectedValue(new Error("skip"));
    render(<App />);

    const sidebar = await screen.findByLabelText("Profile sidebar");
    fireEvent.click(screen.getByRole("button", { name: "Proxies" }));
    expect(screen.getByLabelText("Profile sidebar")).toBe(sidebar);
    fireEvent.click(screen.getByRole("button", { name: "Kernels" }));
    expect(screen.getByLabelText("Profile sidebar")).toBe(sidebar);
  });

  it("keeps configuration view accessible while a profile is running", async () => {
    window.localStorage.clear();
    const runningProfile = profileFixture({
      id: "running-1",
      name: "Running Profile",
      user_data_dir: "/data/profiles/running-1",
      status: "running",
      vnc_ws_port: 6100,
    });
    mockUseProfiles.mockReturnValue({
      profiles: [runningProfile],
      loading: false,
      error: null,
      refresh: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(),
      reorder: vi.fn(),
      launch: vi.fn(),
      stop: vi.fn(),
      reset: vi.fn(),
      duplicate: vi.fn(),
    });
    mockApi.listSingboxConfigs.mockRejectedValue(new Error("skip"));
    mockApi.listKernels.mockRejectedValue(new Error("skip"));
    render(<App />);

    fireEvent.click(await screen.findByText("Running Profile"));

    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "Browser",
      "Configuration",
    ]);
    expect(screen.getAllByRole("tablist")).toHaveLength(1);
    const browserTab = screen.getByRole("tab", { name: "Browser" });
    const tablist = screen.getByRole("tablist");
    expect(
      screen.getAllByText("Running Profile").some(
        (node) => Boolean(tablist.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING),
      ),
    ).toBe(true);
    const configTab = screen.getByRole("tab", { name: "Configuration" });
    expect(browserTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("VNC viewer")).toBeTruthy();

    fireEvent.click(configTab);

    await waitFor(() =>
      expect(screen.getByText(/Configuration is read-only until the profile is stopped/)).toBeTruthy(),
    );
    const name = screen.getByDisplayValue("Running Profile") as HTMLInputElement;
    expect((name.closest("fieldset") as HTMLFieldSetElement).disabled).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("shows the selected profile egress IP in the top bar", async () => {
    window.localStorage.clear();
    mockUseProfiles.mockReturnValue({
      profiles: [
        profileFixture({
          id: "egress-1",
          name: "Egress Profile",
          status: "running",
        }),
      ],
      loading: false,
      error: null,
      refresh: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(),
      reorder: vi.fn(),
      launch: vi.fn(),
      stop: vi.fn(),
      reset: vi.fn(),
      duplicate: vi.fn(),
    });
    mockApi.getProfileEgress.mockResolvedValue({
      ok: true,
      ip: "203.0.113.5",
      country: "US",
      city: "Ashburn",
      timezone: "America/New_York",
      latency_ms: 30,
      error: null,
      checked_at: "2026-12-28T12:00:00Z",
      cached: false,
    });
    render(<App />);

    fireEvent.click(await screen.findByText("Egress Profile"));

    await waitFor(() => {
      expect(screen.getByText("US · 203.0.113.5")).toBeTruthy();
    });
    expect(mockApi.getProfileEgress).toHaveBeenCalledWith(
      "egress-1",
      false,
      expect.any(AbortSignal),
    );
  });

  it("keeps a single egress badge when switching pages", async () => {
    window.localStorage.clear();
    mockUseProfiles.mockReturnValue({
      profiles: [
        profileFixture({
          id: "egress-1",
          name: "Egress Profile",
          status: "running",
        }),
      ],
      loading: false,
      error: null,
      refresh: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(),
      reorder: vi.fn(),
      launch: vi.fn(),
      stop: vi.fn(),
      reset: vi.fn(),
      duplicate: vi.fn(),
    });
    mockApi.getProfileEgress.mockResolvedValue({
      ok: true,
      ip: "203.0.113.5",
      country: "US",
      city: "Ashburn",
      timezone: "America/New_York",
      latency_ms: 30,
      error: null,
      checked_at: "2026-12-28T12:00:00Z",
      cached: false,
    });
    render(<App />);

    fireEvent.click(await screen.findByText("Egress Profile"));
    await waitFor(() => {
      expect(screen.getByText("US · 203.0.113.5")).toBeTruthy();
    });
    const callsAfterSelect = mockApi.getProfileEgress.mock.calls.length;

    for (let i = 0; i < 2; i += 1) {
      fireEvent.click(screen.getByRole("button", { name: "Proxies" }));
      fireEvent.click(screen.getByRole("button", { name: "Profiles" }));
    }

    expect(screen.getAllByText("US · 203.0.113.5")).toHaveLength(1);
    expect(
      screen.getAllByRole("button", { name: /Refresh kernel exit IP/ }),
    ).toHaveLength(1);
    expect(mockApi.getProfileEgress).toHaveBeenCalledTimes(callsAfterSelect);
  });

  it("replaces the egress badge when switching profiles", async () => {
    window.localStorage.clear();
    mockUseProfiles.mockReturnValue({
      profiles: [
        profileFixture({ id: "p-a", name: "Profile A", status: "running" }),
        profileFixture({ id: "p-b", name: "Profile B", status: "running" }),
      ],
      loading: false,
      error: null,
      refresh: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(),
      reorder: vi.fn(),
      launch: vi.fn(),
      stop: vi.fn(),
      reset: vi.fn(),
      duplicate: vi.fn(),
    });
    mockApi.getProfileEgress.mockResolvedValue({
      ok: true,
      ip: "203.0.113.5",
      country: "US",
      city: "Ashburn",
      timezone: "America/New_York",
      latency_ms: 30,
      error: null,
      checked_at: "2026-12-28T12:00:00Z",
      cached: false,
    });
    render(<App />);

    fireEvent.click(await screen.findByText("Profile A"));
    await waitFor(() => expect(screen.getAllByText("US · 203.0.113.5")).toHaveLength(1));
    fireEvent.click(screen.getByText("Profile B"));
    await waitFor(() => expect(mockApi.getProfileEgress).toHaveBeenCalledTimes(2));

    expect(screen.getAllByText("US · 203.0.113.5")).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: /Refresh kernel exit IP/ })).toHaveLength(1);
  });

  it("shows a launching profile consistently in the sidebar and top bar", async () => {
    window.localStorage.clear();
    mockUseProfiles.mockReturnValue({
      profiles: [
        profileFixture({ id: "starting-1", name: "Starting", status: "starting" }),
      ],
      loading: false,
      error: null,
      refresh: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(),
      reorder: vi.fn(),
      launch: vi.fn(),
      stop: vi.fn(),
      reset: vi.fn(),
      duplicate: vi.fn(),
    });
    render(<App />);

    fireEvent.click(await screen.findByText("Starting"));

    expect(screen.getAllByTitle("starting").length).toBeGreaterThanOrEqual(2);
    const launchButton = screen.getByRole("button", {
      name: /Launching\.\.\./,
    }) as HTMLButtonElement;
    expect(launchButton.disabled).toBe(true);
    expect(
      (screen.getByRole("tab", { name: "Browser" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      screen.getByText(/Configuration is read-only until the profile is stopped/),
    ).toBeTruthy();
  });

  it("does not switch tabs on another profile when a launch finishes", async () => {
    window.localStorage.clear();
    let resolveLaunch!: (value: unknown) => void;
    const launch = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveLaunch = resolve;
        }),
    );
    mockUseProfiles.mockReturnValue({
      profiles: [
        profileFixture({ id: "p-a", name: "Profile A", status: "stopped" }),
        profileFixture({ id: "p-b", name: "Profile B", status: "stopped" }),
      ],
      loading: false,
      error: null,
      refresh: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(),
      reorder: vi.fn(),
      launch,
      stop: vi.fn(),
      reset: vi.fn(),
      duplicate: vi.fn(),
    });
    render(<App />);

    fireEvent.click(await screen.findByText("Profile A"));
    fireEvent.click(screen.getByRole("button", { name: /^Launch$/ }));
    fireEvent.click(screen.getByText("Profile B"));
    await act(async () => {
      resolveLaunch({ profile_id: "p-a", status: "running" });
    });

    expect(
      screen.getByRole("tab", { name: "Configuration" }).getAttribute("aria-selected"),
    ).toBe("true");
    expect(
      (screen.getByRole("tab", { name: "Browser" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("switches to Browser when a launched profile becomes running", async () => {
    window.localStorage.clear();
    const makeProfiles = (status: Profile["status"]) => ({
      profiles: [profileFixture({ id: "p-a", name: "Profile A", status })],
      loading: false,
      error: null,
      refresh: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(),
      reorder: vi.fn(),
      launch: vi.fn().mockResolvedValue({ profile_id: "p-a", status: "starting" }),
      stop: vi.fn(),
      reset: vi.fn(),
      duplicate: vi.fn(),
    });
    mockUseProfiles.mockReturnValue(makeProfiles("stopped"));
    const { rerender } = render(<App />);

    fireEvent.click(await screen.findByText("Profile A"));
    fireEvent.click(screen.getByRole("button", { name: /^Launch$/ }));
    await waitFor(() =>
      expect(
        mockUseProfiles.mock.results[0]?.value.launch,
      ).toHaveBeenCalled(),
    );
    mockUseProfiles.mockReturnValue(makeProfiles("starting"));
    rerender(<App />);
    expect(
      screen.getByRole("tab", { name: "Configuration" }).getAttribute("aria-selected"),
    ).toBe("true");
    mockUseProfiles.mockReturnValue(makeProfiles("running"));
    rerender(<App />);

    await waitFor(() => {
      expect(
        screen.getByRole("tab", { name: "Browser" }).getAttribute("aria-selected"),
      ).toBe("true");
    });
  });

  it("resizes the sidebar by dragging its separator", async () => {
    window.localStorage.clear();
    render(<App />);
    const sidebar = await screen.findByLabelText("Profile sidebar");
    await waitFor(() => expect(sidebar.getAttribute("style")).toContain("width: 320px"));
    const handle = screen.getByRole("separator", {
      name: "Resize profile sidebar",
    });
    fireEvent.pointerDown(handle, { button: 0, clientX: 320 });
    fireEvent.pointerMove(window, { clientX: 400 });
    fireEvent.pointerUp(window, { clientX: 400 });
    await waitFor(() => expect(sidebar.getAttribute("style")).toContain("width: 400px"));
    expect(window.localStorage.getItem("cloakbrowser.sidebarWidth")).toBe("400");
  });
});

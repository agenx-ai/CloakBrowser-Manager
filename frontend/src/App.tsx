import { useState, useCallback, useEffect, useRef, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import {
  Lock,
  PanelLeftClose,
  PanelLeft,
  Settings,
  Power,
  Users,
  Network,
  Cpu,
} from "lucide-react";
import { useProfiles } from "./hooks/useProfiles";
import {
  api,
  ApiError,
  setOnUnauthorized,
  type ProfileCreateData,
  type SystemStatus,
  type UpdateInfo,
  type LaunchDenial,
  type SingboxConfig,
  type KernelInfo,
} from "./lib/api";
import { ProfileList } from "./components/ProfileList";
import { ProfileForm } from "./components/ProfileForm";
import { ProfileViewer } from "./components/ProfileViewer";
import { NativeWindowStatus } from "./components/NativeWindowStatus";
import { LaunchButton } from "./components/LaunchButton";
import { StatusIndicator } from "./components/StatusIndicator";
import { ProfileEgressBadge } from "./components/ProfileEgressBadge";
import { SystemStatusBadge } from "./components/SystemStatusBadge";
import { UpdateBanner } from "./components/UpdateBanner";
import { LaunchErrorBanner } from "./components/LaunchErrorBanner";
import { SettingsPanel } from "./components/SettingsPanel";
import { LoginPage } from "./components/LoginPage";
import { ProxiesPage } from "./components/ProxiesPage";
import { KernelsPage } from "./components/KernelsPage";

type AuthState = "checking" | "required" | "ok" | "error";
type View = "empty" | "create" | "edit";
type ProfileTab = "config" | "browser";
type Page = "profiles" | "proxies" | "kernels";

const SIDEBAR_WIDTH_STORAGE_KEY = "cloakbrowser.sidebarWidth";
const DEFAULT_SIDEBAR_WIDTH_PX = 320;
const MIN_SIDEBAR_WIDTH_PX = 200;
const MAX_SIDEBAR_WIDTH_PX = 560;

function clampSidebarWidth(value: number): number {
  return Math.min(MAX_SIDEBAR_WIDTH_PX, Math.max(MIN_SIDEBAR_WIDTH_PX, Math.round(value)));
}

function sidebarWidthFromCss(value: string): number {
  const match = /^(\d+(?:\.\d+)?)(px|rem|em|vw)$/.exec(value.trim());
  if (!match) return DEFAULT_SIDEBAR_WIDTH_PX;
  const amount = Number(match[1]);
  if (match[2] === "px") return clampSidebarWidth(amount);
  if (match[2] === "vw") return clampSidebarWidth((amount / 100) * window.innerWidth);
  return clampSidebarWidth(amount * 16);
}

function storedSidebarWidth(): number | null {
  try {
    const raw = window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
    if (!raw) return null;
    const value = Number(raw);
    return Number.isFinite(value) ? clampSidebarWidth(value) : null;
  } catch {
    return null;
  }
}

export default function App() {
  const [authState, setAuthState] = useState<AuthState>("checking");
  const [authRequired, setAuthRequired] = useState(false);

  useEffect(() => {
    setOnUnauthorized(() => setAuthState("required"));

    api.authStatus()
      .then(({ auth_required, authenticated }) => {
        setAuthRequired(auth_required);
        if (!auth_required || authenticated) {
          setAuthState("ok");
        } else {
          setAuthState("required");
        }
      })
      .catch((err) => {
        console.warn("[auth] status check failed:", err);
        setAuthState("error");
      });

    return () => setOnUnauthorized(null);
  }, []);

  if (authState === "checking") {
    return (
      <div className="h-screen flex items-center justify-center">
        <div className="text-gray-500 text-sm">Loading...</div>
      </div>
    );
  }

  if (authState === "error") {
    return (
      <div className="h-screen flex items-center justify-center bg-surface-0">
        <div className="text-center">
          <p className="text-red-400 text-sm mb-2">Unable to reach the server</p>
          <button
            onClick={() => {
              setAuthState("checking");
              api.authStatus()
                .then(({ auth_required, authenticated }) => {
                  setAuthRequired(auth_required);
                  setAuthState(!auth_required || authenticated ? "ok" : "required");
                })
                .catch(() => setAuthState("error"));
            }}
            className="text-xs text-gray-400 hover:text-gray-200 underline"
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  if (authState === "required") {
    return <LoginPage onSuccess={() => setAuthState("ok")} />;
  }

  return (
    <AppContent
      authRequired={authRequired}
      onLogout={async () => {
        await api.logout();
        setAuthState("required");
      }}
    />
  );
}

interface AppContentProps {
  authRequired: boolean;
  onLogout: () => void;
}

function AppContent({ authRequired, onLogout }: AppContentProps) {
  const { profiles, loading, error, create, update, remove, reorder, launch, stop, reset, duplicate } = useProfiles();
  const [page, setPage] = useState<Page>("profiles");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  const [view, setView] = useState<View>("empty");
  const [profileTab, setProfileTab] = useState<ProfileTab>("config");
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [singboxConfigs, setSingboxConfigs] = useState<SingboxConfig[]>([]);
  const [kernels, setKernels] = useState<KernelInfo[]>([]);
  const [systemStatus, setSystemStatus] = useState<SystemStatus | null>(null);
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const [updateDismissed, setUpdateDismissed] = useState(false);
  const [launchError, setLaunchError] = useState<LaunchDenial | null>(null);
  const launchTabTargetRef = useRef<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [stopped, setStopped] = useState(false);
  const [sidebarWidth, setSidebarWidth] = useState(DEFAULT_SIDEBAR_WIDTH_PX);
  const sidebarWidthRef = useRef(sidebarWidth);
  sidebarWidthRef.current = sidebarWidth;
  const resizeCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => () => resizeCleanupRef.current?.(), []);

  const handleSidebarResizeStart = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const startX = event.clientX;
      const startWidth = sidebarWidthRef.current;
      resizeCleanupRef.current?.();
      const previousCursor = document.body.style.cursor;
      const previousUserSelect = document.body.style.userSelect;
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";
      const onMove = (ev: PointerEvent) => {
        const next = clampSidebarWidth(startWidth + ev.clientX - startX);
        sidebarWidthRef.current = next;
        setSidebarWidth(next);
      };
      const stop = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", stop);
        window.removeEventListener("pointercancel", stop);
        document.body.style.cursor = previousCursor;
        document.body.style.userSelect = previousUserSelect;
        resizeCleanupRef.current = null;
        try {
          window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(sidebarWidthRef.current));
        } catch {
          // Storage may be unavailable (private mode); the width still applies this session.
        }
      };
      resizeCleanupRef.current = stop;
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", stop);
      window.addEventListener("pointercancel", stop);
    },
    [],
  );

  const handleQuit = useCallback(async () => {
    if (!window.confirm("Quit CloakBrowser Manager? This stops the server and closes all running profiles.")) {
      return;
    }
    setStopped(true);
    try {
      await api.shutdown();
    } catch {
      // The server exits mid-request, so a network error here is expected.
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    const loadStatus = () => {
      api
        .getStatus()
        .then((status) => {
          if (!cancelled) setSystemStatus(status);
        })
        .catch(() => {
          if (!cancelled) setSystemStatus(null);
        });
    };
    loadStatus();
    api
      .checkUpdate()
      .then((info) => {
        if (!cancelled) setUpdateInfo(info);
      })
      .catch(() => {
        if (!cancelled) setUpdateInfo(null);
      });
    const timer = setInterval(loadStatus, 5000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  const refreshProfileOptions = useCallback(async () => {
    const [configsResult, kernelsResult] = await Promise.allSettled([
      api.listSingboxConfigs(),
      api.listKernels(),
    ]);
    if (configsResult.status === "fulfilled") {
      setSingboxConfigs(configsResult.value);
    }
    if (kernelsResult.status === "fulfilled") {
      setKernels(kernelsResult.value.kernels);
    }
  }, []);

  useEffect(() => {
    void refreshProfileOptions();
  }, [refreshProfileOptions]);

  useEffect(() => {
    if (page === "profiles" && (view === "create" || view === "edit")) {
      void refreshProfileOptions();
    }
  }, [page, view, refreshProfileOptions]);

  useEffect(() => {
    let cancelled = false;

    api.getConfig()
      .then((config) => {
        if (cancelled) return;
        const nextWidth = storedSidebarWidth() ?? sidebarWidthFromCss(config.sidebar_width);
        sidebarWidthRef.current = nextWidth;
        setSidebarWidth(nextWidth);
      })
      .catch((err) => {
        console.warn("[config] failed to load runtime config:", err);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  const selected = profiles.find((p) => p.id === selectedId) ?? null;

  useEffect(() => {
    if (view === "edit" && selected && selected.status !== "running" && profileTab === "browser") {
      setProfileTab("config");
    }
  }, [view, selected, profileTab]);

  useEffect(() => {
    if (!selected || launchTabTargetRef.current !== selected.id) return;
    if (selected.status === "running") {
      launchTabTargetRef.current = null;
      setView("edit");
      setProfileTab("browser");
    } else if (selected.status === "stopped") {
      launchTabTargetRef.current = null;
    }
  }, [selected]);

  // Switching profiles clears the banner (like X); a post-handshake denial
  // (profile.last_error, arriving via the poll) shows only while its own
  // profile stays selected, never carried across a switch.
  const prevSelectedId = useRef(selectedId);
  const selectedLastErrorMsg = selected?.last_error?.message ?? null;
  useEffect(() => {
    const switched = prevSelectedId.current !== selectedId;
    prevSelectedId.current = selectedId;
    if (switched) {
      setLaunchError(null);
      return;
    }
    if (selected?.last_error) setLaunchError(selected.last_error);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, selectedLastErrorMsg]);

  const handleSelect = useCallback((id: string) => {
    setPage("profiles");
    setSelectedId(id);
    const profile = profiles.find((p) => p.id === id);
    setView("edit");
    setProfileTab(profile?.status === "running" ? "browser" : "config");
  }, [profiles]);

  const handleNew = useCallback(() => {
    setPage("profiles");
    setSelectedId(null);
    setView("create");
    setProfileTab("config");
  }, []);

  const handleCreate = useCallback(async (data: ProfileCreateData) => {
    const profile = await create(data);
    if (profile) {
      setSelectedId(profile.id);
      setView("edit");
      setProfileTab("config");
    }
  }, [create]);

  const handleUpdate = useCallback(async (data: ProfileCreateData) => {
    if (!selectedId) return;
    await update(selectedId, data);
  }, [selectedId, update]);

  const handleDelete = useCallback(async () => {
    if (!selectedId) return;
    await remove(selectedId);
    setSelectedId(null);
    setView("empty");
  }, [selectedId, remove]);

  const handleLaunch = useCallback(async () => {
    if (!selectedId) return;
    const targetId = selectedId;
    launchTabTargetRef.current = targetId;
    setLaunchError(null);
    try {
      await launch(targetId);
      if (selectedIdRef.current === targetId) setView("edit");
    } catch (err) {
      // A license denial (out of seats, bad/expired key) → 402/403 with a
      // structured detail; surface it in the top banner.
      if (err instanceof ApiError && (err.status === 402 || err.status === 403)) {
        setLaunchError({
          message: err.message,
          reason: (err.reason as LaunchDenial["reason"]) ?? "license",
          upgrade_url: err.upgradeUrl,
        });
      } else {
        setLaunchError({
          message: err instanceof Error ? err.message : "Failed to launch profile",
          reason: "license",
        });
      }
    }
  }, [selectedId, launch]);

  const handleStop = useCallback(async () => {
    if (!selectedId) return;
    const targetId = selectedId;
    await stop(targetId);
    if (selectedIdRef.current === targetId) {
      setView("edit");
      setProfileTab("config");
    }
  }, [selectedId, stop]);

  const handleReset = useCallback(async () => {
    if (!selectedId) return;
    await reset(selectedId);
    // Stays in the edit view — the profile is wiped but not launched.
  }, [selectedId, reset]);

  const handleDuplicate = useCallback(async (includeBrowserState: boolean) => {
    if (!selectedId) return;
    const profile = await duplicate(selectedId, includeBrowserState);
    if (profile) {
      setSelectedId(profile.id);
      setView("edit");
      setProfileTab("config");
    }
  }, [selectedId, duplicate]);

  const handleClipboardSyncChange = useCallback(async (enabled: boolean) => {
    if (!selectedId) throw new Error("No profile selected");
    const updated = await update(selectedId, { clipboard_sync: enabled });
    if (!updated) throw new Error("Failed to save clipboard preference");
  }, [selectedId, update]);

  const handleVncDisconnect = useCallback(() => {
    setProfileTab("config");
  }, []);

  if (loading) {
    return (
      <div className="h-screen flex items-center justify-center">
        <div className="text-gray-500 text-sm">Loading...</div>
      </div>
    );
  }

  if (stopped) {
    return (
      <div className="h-screen flex flex-col items-center justify-center bg-surface-0 text-center px-6">
        <Power className="h-10 w-10 text-gray-600 mb-4" />
        <h1 className="text-lg font-medium mb-1">CloakBrowser Manager has stopped</h1>
        <p className="text-sm text-gray-500">The server is no longer running. You can close this tab.</p>
        <p className="text-xs text-gray-600 mt-4">Relaunch the app to start it again.</p>
      </div>
    );
  }

  const navTabs: Array<{ id: Page; label: string; icon: ReactNode }> = [
    { id: "profiles", label: "Profiles", icon: <Users className="h-3.5 w-3.5" /> },
    { id: "proxies", label: "Proxies", icon: <Network className="h-3.5 w-3.5" /> },
    { id: "kernels", label: "Kernels", icon: <Cpu className="h-3.5 w-3.5" /> },
  ];

  return (
    <div className="h-screen flex flex-col">
      {settingsOpen && (
        <SettingsPanel
          onClose={() => setSettingsOpen(false)}
          onSaved={(status) => {
            setSystemStatus(status);
            void refreshProfileOptions();
          }}
        />
      )}
      {updateInfo?.update_available && !updateDismissed && (
        <UpdateBanner info={updateInfo} onDismiss={() => setUpdateDismissed(true)} />
      )}
      {launchError && (
        <LaunchErrorBanner error={launchError} onDismiss={() => setLaunchError(null)} />
      )}
      <div className="flex-1 flex min-h-0">
      {/* Sidebar */}
      {sidebarOpen && (
        <>
          <div
            aria-label="Profile sidebar"
            className="border-r border-border bg-surface-1 flex-shrink-0 min-w-0"
            style={{ width: `${sidebarWidth}px` }}
          >
            <ProfileList
              profiles={profiles}
              selectedId={selectedId}
              onSelect={handleSelect}
              onNew={handleNew}
              onReorder={reorder}
              singboxConfigs={singboxConfigs}
              kernels={kernels}
            />
          </div>
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize profile sidebar"
            aria-valuemin={MIN_SIDEBAR_WIDTH_PX}
            aria-valuemax={MAX_SIDEBAR_WIDTH_PX}
            aria-valuenow={sidebarWidth}
            title="Drag to resize sidebar"
            onPointerDown={handleSidebarResizeStart}
            className="w-1 flex-shrink-0 cursor-col-resize touch-none bg-transparent transition-colors hover:bg-accent/50"
          />
        </>
      )}

      {/* Main panel */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Top bar */}
        <div className="flex items-center justify-between px-4 py-2 border-b border-border bg-surface-1">
          <div className="flex items-center gap-3">
            <button
              onClick={() => setSidebarOpen(!sidebarOpen)}
              className="text-gray-500 hover:text-gray-300 p-1"
              title={sidebarOpen ? "Hide sidebar" : "Show sidebar"}
            >
              {sidebarOpen ? <PanelLeftClose className="h-4 w-4" /> : <PanelLeft className="h-4 w-4" />}
            </button>
            <nav
              aria-label="Sections"
              className="flex items-center gap-0.5 rounded-md bg-surface-2 p-0.5"
            >
              {navTabs.map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setPage(tab.id)}
                  aria-current={page === tab.id ? "page" : undefined}
                  className={`flex items-center gap-1.5 rounded px-2.5 py-1 text-xs font-medium transition-colors ${
                    page === tab.id
                      ? "bg-surface-4 text-gray-100"
                      : "text-gray-500 hover:text-gray-300"
                  }`}
                >
                  {tab.icon}
                  {tab.label}
                </button>
              ))}
            </nav>
            {page === "profiles" && selected && (
              <div className="flex items-center gap-2 border-l border-border pl-3">
                <StatusIndicator status={selected.status} size="md" />
                <span className="text-sm font-medium">{selected.name}</span>
              </div>
            )}
            {page === "profiles" && view === "edit" && selected && (
              <div
                role="tablist"
                aria-label="Profile view"
                className="flex items-center gap-0.5 rounded-md bg-surface-2 p-0.5"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={profileTab === "browser"}
                  disabled={selected.status !== "running"}
                  title={
                    selected.status === "running"
                      ? undefined
                      : selected.status === "starting"
                        ? "Profile is starting"
                        : "Start the profile to open the browser"
                  }
                  onClick={() => setProfileTab("browser")}
                  className={`rounded px-2 py-0.5 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                    profileTab === "browser"
                      ? "bg-surface-4 text-gray-100"
                      : "text-gray-500 hover:text-gray-300"
                  }`}
                >
                  Browser
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={profileTab === "config"}
                  onClick={() => setProfileTab("config")}
                  className={`rounded px-2 py-0.5 text-xs font-medium transition-colors ${
                    profileTab === "config"
                      ? "bg-surface-4 text-gray-100"
                      : "text-gray-500 hover:text-gray-300"
                  }`}
                >
                  Configuration
                </button>
              </div>
            )}
          </div>
          <div className="flex items-center gap-3">
            <SystemStatusBadge status={systemStatus} />
            {selected && (
              <ProfileEgressBadge
                key={`egress-${selected.id}`}
                profile={selected}
                hidden={page !== "profiles"}
              />
            )}
            <button
              onClick={() => setSettingsOpen(true)}
              className="text-gray-500 hover:text-gray-300 p-1"
              title="Settings"
            >
              <Settings className="h-4 w-4" />
            </button>
            <button
              onClick={handleQuit}
              className="text-gray-500 hover:text-red-400 p-1"
              title="Quit Manager (stops the server)"
            >
              <Power className="h-4 w-4" />
            </button>
            {page === "profiles" && selected && (
              <LaunchButton
                key={`launch-${selected.id}`}
                status={selected.status}
                onLaunch={handleLaunch}
                onStop={handleStop}
              />
            )}
            {authRequired && (
              <button
                onClick={onLogout}
                className="text-gray-500 hover:text-gray-300 p-1"
                title="Log out"
              >
                <Lock className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>

        {/* Error banner */}
        {error && (
          <div className="px-4 py-2 bg-red-600/15 border-b border-red-600/30 text-red-400 text-sm">
            {error}
          </div>
        )}

        {/* Content */}
        <div className="flex-1 overflow-y-auto overscroll-contain">
          {page === "proxies" && (
            <ProxiesPage onChanged={() => void refreshProfileOptions()} />
          )}

          {page === "kernels" && (
            <KernelsPage
              onChanged={() => void refreshProfileOptions()}
              onOpenSettings={() => setSettingsOpen(true)}
            />
          )}

          {page === "profiles" && (
            <>
              {view === "empty" &&
                ((systemStatus?.license_tier ?? "none") === "none" ? (
                  <div className="flex items-center justify-center h-full px-6">
                    <div className="max-w-sm text-center">
                      <p className="text-sm font-medium text-gray-200">No license key set</p>
                      <p className="mt-1.5 text-sm text-gray-500">
                        Profiles need a key to launch. Login with GitHub once in
                        Settings; the key is saved and the latest kernel is
                        provisioned automatically.
                      </p>
                      <div className="mt-5 flex flex-col items-center gap-2">
                        <button
                          onClick={() => setSettingsOpen(true)}
                          className="btn-primary w-60"
                        >
                          Login with GitHub in Settings
                        </button>
                        <a
                          href="https://cloakbrowser.dev/#pricing"
                          target="_blank"
                          rel="noreferrer"
                          className="text-xs text-gray-500 hover:text-gray-300"
                        >
                          See Pro plans &rarr;
                        </a>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="flex items-center justify-center h-full">
                    <div className="text-center">
                      <p className="text-gray-500 text-sm">Select a profile or create a new one</p>
                    </div>
                  </div>
                ))}

              {view === "create" && (
                <ProfileForm
                  profile={null}
                  hostOs={systemStatus?.host_os ?? null}
                  viewerMode={systemStatus?.viewer_mode ?? null}
                  onSave={handleCreate}
                  onCancel={() => setView("empty")}
                  singboxConfigs={singboxConfigs}
                  kernels={kernels}
                />
              )}

              {view === "edit" && selected && (
                <div className="flex h-full min-h-0 flex-col">
                  <div
                    className={`min-h-0 flex-1 ${
                      profileTab === "browser" ? "overflow-hidden" : "overflow-y-auto overscroll-contain"
                    }`}
                  >
                    {profileTab === "config" ? (
                      <ProfileForm
                        key={selected.id}
                        profile={selected}
                        hostOs={systemStatus?.host_os ?? null}
                        viewerMode={systemStatus?.viewer_mode ?? null}
                        readOnly={selected.status !== "stopped"}
                        onSave={handleUpdate}
                        onDelete={handleDelete}
                        onReset={handleReset}
                        onDuplicate={handleDuplicate}
                        onCancel={() => {
                          setSelectedId(null);
                          setView("empty");
                        }}
                        singboxConfigs={singboxConfigs}
                        kernels={kernels}
                      />
                    ) : selected.viewer_mode === "vnc" ? (
                      <ProfileViewer
                        key={selected.id}
                        profileId={selected.id}
                        profileName={selected.name}
                        cdpUrl={selected.cdp_url}
                        clipboardSync={selected.clipboard_sync}
                        onClipboardSyncChange={handleClipboardSyncChange}
                        onDisconnect={handleVncDisconnect}
                      />
                    ) : (
                      <NativeWindowStatus
                        key={selected.id}
                        profileId={selected.id}
                        profileName={selected.name}
                        cdpUrl={selected.cdp_url}
                        capturePreview={selected.capture_preview}
                      />
                    )}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
      </div>
    </div>
  );
}

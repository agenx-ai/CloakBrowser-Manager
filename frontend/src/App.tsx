import { useState, useCallback, useEffect, useRef, type ReactNode } from "react";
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
  type RuntimeConfig,
  type SingboxConfig,
  type KernelInfo,
} from "./lib/api";
import { ProfileList } from "./components/ProfileList";
import { ProfileForm } from "./components/ProfileForm";
import { ProfileViewer } from "./components/ProfileViewer";
import { NativeWindowStatus } from "./components/NativeWindowStatus";
import { LaunchButton } from "./components/LaunchButton";
import { StatusIndicator } from "./components/StatusIndicator";
import { SystemStatusBadge } from "./components/SystemStatusBadge";
import { UpdateBanner } from "./components/UpdateBanner";
import { LaunchErrorBanner } from "./components/LaunchErrorBanner";
import { SettingsPanel } from "./components/SettingsPanel";
import { LoginPage } from "./components/LoginPage";
import { ProxiesPage } from "./components/ProxiesPage";
import { KernelsPage } from "./components/KernelsPage";

type AuthState = "checking" | "required" | "ok" | "error";
type View = "empty" | "create" | "edit" | "view";
type Page = "profiles" | "proxies" | "kernels";

const DEFAULT_RUNTIME_CONFIG: RuntimeConfig = {
  sidebar_width: "16rem",
};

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
  const [view, setView] = useState<View>("empty");
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [singboxConfigs, setSingboxConfigs] = useState<SingboxConfig[]>([]);
  const [kernels, setKernels] = useState<KernelInfo[]>([]);
  const [systemStatus, setSystemStatus] = useState<SystemStatus | null>(null);
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const [updateDismissed, setUpdateDismissed] = useState(false);
  const [launchError, setLaunchError] = useState<LaunchDenial | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [stopped, setStopped] = useState(false);
  const [runtimeConfig, setRuntimeConfig] = useState<RuntimeConfig>(DEFAULT_RUNTIME_CONFIG);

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
    if (page === "profiles" && (view === "create" || view === "edit")) {
      void refreshProfileOptions();
    }
  }, [page, view, refreshProfileOptions]);

  useEffect(() => {
    let cancelled = false;

    api.getConfig()
      .then((config) => {
        if (!cancelled) {
          setRuntimeConfig({ ...DEFAULT_RUNTIME_CONFIG, ...config });
        }
      })
      .catch((err) => {
        console.warn("[config] failed to load runtime config:", err);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  const selected = profiles.find((p) => p.id === selectedId) ?? null;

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
    setView(profile?.status === "running" ? "view" : "edit");
  }, [profiles]);

  const handleNew = useCallback(() => {
    setPage("profiles");
    setSelectedId(null);
    setView("create");
  }, []);

  const handleCreate = useCallback(async (data: ProfileCreateData) => {
    const profile = await create(data);
    if (profile) {
      setSelectedId(profile.id);
      setView("edit");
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
    setLaunchError(null);
    try {
      const result = await launch(selectedId);
      if (result) setView("view");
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
    await stop(selectedId);
    setView("edit");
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
    }
  }, [selectedId, duplicate]);

  const handleClipboardSyncChange = useCallback(async (enabled: boolean) => {
    if (!selectedId) throw new Error("No profile selected");
    const updated = await update(selectedId, { clipboard_sync: enabled });
    if (!updated) throw new Error("Failed to save clipboard preference");
  }, [selectedId, update]);

  const handleVncDisconnect = useCallback(() => {
    setView("edit");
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
      {page === "profiles" && sidebarOpen && (
        <div
          aria-label="Profile sidebar"
          className="border-r border-border bg-surface-1 flex-shrink-0"
          style={{ width: runtimeConfig.sidebar_width }}
        >
          <ProfileList
            profiles={profiles}
            selectedId={selectedId}
            onSelect={handleSelect}
            onNew={handleNew}
            onReorder={reorder}
          />
        </div>
      )}

      {/* Main panel */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Top bar */}
        <div className="flex items-center justify-between px-4 py-2 border-b border-border bg-surface-1">
          <div className="flex items-center gap-3">
            {page === "profiles" && (
              <button
                onClick={() => setSidebarOpen(!sidebarOpen)}
                className="text-gray-500 hover:text-gray-300 p-1"
                title={sidebarOpen ? "Hide sidebar" : "Show sidebar"}
              >
                {sidebarOpen ? <PanelLeftClose className="h-4 w-4" /> : <PanelLeft className="h-4 w-4" />}
              </button>
            )}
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
          </div>
          <div className="flex items-center gap-3">
            <SystemStatusBadge status={systemStatus} />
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
                key={selected.id}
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
                <ProfileForm
                  profile={selected}
                  hostOs={systemStatus?.host_os ?? null}
                  viewerMode={systemStatus?.viewer_mode ?? null}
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
              )}

              {view === "view" && selected && selected.status === "running" && (
                selected.viewer_mode === "vnc" ? (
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
                )
              )}
            </>
          )}
        </div>
      </div>
      </div>
    </div>
  );
}

import { Check, ChevronDown, Code2, Copy, Loader2, RefreshCw, RotateCcw, Save, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, ApiError } from "../lib/api";
import { copyText } from "../lib/clipboard";
import type {
  HostOS,
  KernelInfo,
  PortableCookieStatus,
  Profile,
  ProfileCreateData,
  ProxyTestResult,
  SingboxConfig,
  ViewerMode,
} from "../lib/api";

interface ProfileFormProps {
  profile: Profile | null; // null = create mode
  hostOs: HostOS | null;
  viewerMode: ViewerMode | null;
  onSave: (data: ProfileCreateData) => Promise<void>;
  onDelete?: () => Promise<void>;
  onReset?: () => Promise<void>;
  onDuplicate?: (includeBrowserState: boolean) => Promise<void>;
  onCancel: () => void;
  singboxConfigs?: SingboxConfig[];
  kernels?: KernelInfo[];
  readOnly?: boolean;
}

const RESOLUTION_PRESETS: Record<string, { width: number; height: number }> = {
  "1920 × 1080 (Full HD)": { width: 1920, height: 1080 },
  "2560 × 1440 (QHD)": { width: 2560, height: 1440 },
  "1366 × 768 (HD)": { width: 1366, height: 768 },
  "1440 × 900": { width: 1440, height: 900 },
  "1536 × 864": { width: 1536, height: 864 },
  "1280 × 720 (720p)": { width: 1280, height: 720 },
};

const TAG_COLORS = [
  "#6366f1", // indigo
  "#22c55e", // green
  "#f59e0b", // amber
  "#ef4444", // red
  "#06b6d4", // cyan
  "#a855f7", // purple
  "#f97316", // orange
  "#ec4899", // pink
];

const CDP_TOKEN_PATTERN = /^[\x21-\x7e]{16,128}$/;

function generateCdpToken(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const base64 = btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return `cbp_${base64}`;
}

function validateCdpToken(token: string): string | null {
  return CDP_TOKEN_PATTERN.test(token)
    ? null
    : "CDP Auth Token must be 16-128 visible ASCII characters without spaces.";
}

export function ProfileForm({
  profile,
  hostOs,
  viewerMode,
  onSave,
  onDelete,
  onReset,
  onDuplicate,
  onCancel,
  singboxConfigs = [],
  kernels = [],
  readOnly = false,
}: ProfileFormProps) {
  const isEdit = profile !== null;

  const [form, setForm] = useState<ProfileCreateData>({
    name: "",
    screen_width: 1920,
    screen_height: 1080,
    gpu_family: "auto",
    humanize: true,
    human_preset: "default",
    geoip: true,
    clipboard_sync: true,
    auto_launch: false,
    allow_3p_cookies: true,
    search_engine: "google",
    capture_preview: true,
    restore_session: true,
    transparent_proxy: false,
    portable_cookies: true,
    extension_paths: [],
    launch_args: [],
    tags: [],
    browser_version: null,
    singbox_config_id: null,
    cdp_token: "",
  });

  const [previewError, setPreviewError] = useState(false);
  const [previewBuster, setPreviewBuster] = useState(0);

  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [resetDone, setResetDone] = useState(false);
  const [duplicating, setDuplicating] = useState(false);
  const [duplicateMenuOpen, setDuplicateMenuOpen] = useState(false);
  const duplicateMenuRef = useRef<HTMLDivElement>(null);
  const duplicateTriggerRef = useRef<HTMLButtonElement>(null);
  const [cdpCopied, setCdpCopied] = useState(false);
  const [cdpTokenError, setCdpTokenError] = useState<string | null>(null);
  const cdpCopyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [testingProxy, setTestingProxy] = useState(false);
  const [proxyTest, setProxyTest] = useState<ProxyTestResult | null>(null);
  const [cookieStatus, setCookieStatus] = useState<PortableCookieStatus | null>(null);
  const [cookieStatusLoading, setCookieStatusLoading] = useState(false);
  const [migratingCookies, setMigratingCookies] = useState(false);
  const cookieStatusSeq = useRef(0);
  const [portablePrompt, setPortablePrompt] = useState(false);
  const [cookieNotice, setCookieNotice] = useState<{
    kind: "success" | "error" | "warning";
    message: string;
  } | null>(null);
  const savedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const resetTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => {
    clearTimeout(savedTimer.current);
    clearTimeout(resetTimer.current);
    clearTimeout(cdpCopyTimer.current);
  }, []);
  const [tagInput, setTagInput] = useState("");
  const [tagColor, setTagColor] = useState<string | null>("#6366f1");
  const [extensionPathInput, setExtensionPathInput] = useState("");
  const [launchArgInput, setLaunchArgInput] = useState("");

  useEffect(() => {
    if (profile) {
      setForm({
        name: profile.name,
        fingerprint_seed: profile.fingerprint_seed,
        proxy: profile.proxy,
        timezone: profile.timezone,
        locale: profile.locale,
        screen_width: profile.screen_width,
        screen_height: profile.screen_height,
        gpu_family: profile.gpu_family,
        humanize: profile.humanize,
        human_preset: profile.human_preset,
        geoip: profile.geoip,
        clipboard_sync: profile.clipboard_sync,
        auto_launch: profile.auto_launch,
        extension_paths: profile.extension_paths ?? [],
        allow_3p_cookies: profile.allow_3p_cookies,
        search_engine: profile.search_engine,
        capture_preview: profile.capture_preview,
        restore_session: profile.restore_session,
        transparent_proxy: profile.transparent_proxy,
        portable_cookies: profile.portable_cookies,
        launch_args: profile.launch_args ?? [],
        notes: profile.notes,
        tags: profile.tags ?? [],
        browser_version: profile.browser_version ?? null,
        singbox_config_id: profile.singbox_config_id ?? null,
        cdp_token: profile.cdp_token,
      });
      setCdpTokenError(null);
      setCdpCopied(false);
    }
    // Re-fetch the preview for the newly selected profile (bust the cache).
    setPreviewError(false);
    setPreviewBuster(Date.now());
  }, [profile?.id]);

  useEffect(() => {
    if (hostOs === "macos") {
      setForm((previous) => ({ ...previous, gpu_family: "auto" }));
    }
  }, [hostOs]);

  useEffect(() => {
    const seq = ++cookieStatusSeq.current;
    setCookieStatus(null);
    setPortablePrompt(false);
    setCookieNotice(null);
    if (!profile) {
      setCookieStatusLoading(false);
      return;
    }
    let cancelled = false;
    setCookieStatusLoading(true);
    api.getPortableCookieStatus(profile.id)
      .then((status) => {
        if (!cancelled && seq === cookieStatusSeq.current) setCookieStatus(status);
      })
      .catch(() => {
        // Advisory only: enabling/saving does not depend on the status check.
      })
      .finally(() => {
        if (!cancelled && seq === cookieStatusSeq.current) setCookieStatusLoading(false);
      });
    return () => {
      cancelled = true;
      cookieStatusSeq.current += 1;
    };
  }, [profile?.id, profile?.status]);

  const set = <K extends keyof ProfileCreateData>(key: K, value: ProfileCreateData[K]) => {
    setForm((prev) => ({ ...prev, [key]: value }));
  };

  const handlePortableChange = async (checked: boolean) => {
    if (!checked) {
      setPortablePrompt(false);
      setCookieNotice(null);
      set("portable_cookies", false);
      return;
    }
    if (!profile) {
      set("portable_cookies", true);
      return;
    }
    setCookieNotice(null);
    const seq = ++cookieStatusSeq.current;
    let status: PortableCookieStatus | null = null;
    try {
      status = await api.getPortableCookieStatus(profile.id);
      if (seq !== cookieStatusSeq.current) return;
      setCookieStatus(status);
    } catch {
      if (seq !== cookieStatusSeq.current) return;
      // If the check fails, allow enabling; the save still works.
    }
    if (status && status.legacy > 0) {
      setPortablePrompt(true);
      return;
    }
    setPortablePrompt(false);
    set("portable_cookies", true);
  };

  const enableWithoutConverting = () => {
    setPortablePrompt(false);
    set("portable_cookies", true);
    setCookieNotice({
      kind: "warning",
      message: `${cookieStatus?.legacy ?? 0} old-format cookie(s) were left unchanged. They stay readable while this profile stays on this machine.`,
    });
  };

  const runCookieMigration = async () => {
    if (!profile || migratingCookies) return;
    cookieStatusSeq.current += 1;
    setMigratingCookies(true);
    setCookieNotice(null);
    try {
      const result = await api.migratePortableCookies(profile.id);
      setCookieStatus(result);
      setPortablePrompt(false);
      set("portable_cookies", true);
      const backup = result.backup_path ? ` Backup: ${result.backup_path}` : "";
      setCookieNotice({
        kind: "success",
        message:
          result.converted > 0
            ? `Converted ${result.converted} cookie(s) to the portable format.${backup}`
            : "No old-format cookies needed conversion.",
      });
    } catch (err) {
      const message = err instanceof ApiError ? err.message : "Cookie conversion failed";
      setCookieNotice({ kind: "error", message });
    } finally {
      setMigratingCookies(false);
    }
  };

  const handleTestProxy = async () => {
    if (!form.proxy) return;
    setProxyTest(null);
    setTestingProxy(true);
    try {
      setProxyTest(await api.testProxy(form.proxy));
    } catch (err) {
      const message =
        err instanceof ApiError ? err.message : "Proxy test failed";
      setProxyTest({ ok: false, error: message });
    } finally {
      setTestingProxy(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (readOnly || !form.name.trim()) return;
    const rawToken = form.cdp_token ?? "";
    let cdpToken: string | undefined;
    if (!isEdit && !rawToken.trim()) {
      cdpToken = undefined;
    } else {
      const error = validateCdpToken(rawToken);
      if (error) {
        setCdpTokenError(error);
        return;
      }
      cdpToken = rawToken;
    }
    setCdpTokenError(null);
    setSaving(true);
    try {
      await onSave({ ...form, cdp_token: cdpToken });
      setSaved(true);
      clearTimeout(savedTimer.current);
      savedTimer.current = setTimeout(() => setSaved(false), 1500);
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!onDelete) return;
    if (!confirm("Delete this profile? Browser data will be permanently removed.")) return;
    setDeleting(true);
    try {
      await onDelete();
    } finally {
      setDeleting(false);
    }
  };

  const handleReset = async () => {
    if (!onReset) return;
    if (
      !confirm(
        "Reset this profile? Cookies, history and site data will be wiped and a " +
          "new fingerprint generated. Bookmarks, settings and default search are kept.",
      )
    )
      return;
    setResetting(true);
    try {
      await onReset();
      setResetDone(true);
      clearTimeout(resetTimer.current);
      resetTimer.current = setTimeout(() => setResetDone(false), 1500);
    } finally {
      setResetting(false);
    }
  };

  useEffect(() => {
    if (!duplicateMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (!duplicateMenuRef.current?.contains(e.target as Node)) setDuplicateMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setDuplicateMenuOpen(false);
      // A focused menu item is about to unmount; hand focus back to the trigger
      // so keyboard users are not dropped onto the document body.
      duplicateTriggerRef.current?.focus();
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [duplicateMenuOpen]);

  const handleDuplicate = async (includeBrowserState: boolean) => {
    setDuplicateMenuOpen(false);
    if (!onDuplicate) return;
    const message = includeBrowserState
      ? "Duplicate this profile with its browser state? A new profile with the " +
        "same settings, fingerprint, cookies and logged-in sessions is created."
      : "Duplicate this profile? A new profile with the same settings and " +
        "fingerprint is created. Browser state (cookies, history) is not copied.";
    if (!confirm(message)) return;
    setDuplicating(true);
    try {
      await onDuplicate(includeBrowserState);
    } finally {
      setDuplicating(false);
    }
  };

  const randomizeSeed = () => {
    set("fingerprint_seed", Math.floor(Math.random() * 90000) + 10000);
  };

  const handleCdpTokenChange = (value: string) => {
    set("cdp_token", value);
    setCdpTokenError(null);
  };

  const randomizeCdpToken = () => {
    set("cdp_token", generateCdpToken());
    setCdpTokenError(null);
  };

  const handleCopyCdpInfo = () => {
    if (!profile) return;
    const info = [
      "CloakBrowser Profile Info:",
      `- Profile Name: ${profile.name}`,
      `- Profile CDP: ${window.location.origin}/api/profiles/${profile.id}/cdp`,
      `- Authorization: Bearer ${profile.cdp_token}`,
    ].join("\n");
    copyText(info)
      .then(() => {
        setCdpCopied(true);
        clearTimeout(cdpCopyTimer.current);
        cdpCopyTimer.current = setTimeout(() => setCdpCopied(false), 2000);
      })
      .catch((error) => console.warn("[cdp] copy failed:", error));
  };

  const currentResolution = Object.entries(RESOLUTION_PRESETS).find(
    ([, v]) => v.width === form.screen_width && v.height === form.screen_height,
  )?.[0] ?? "custom";

  const usingSingbox = Boolean(form.singbox_config_id);
  const selectableKernels = kernels.filter(
    (kernel) => kernel.kind === "pro" && kernel.selectable,
  );
  const hasCurrentKernelOption =
    Boolean(form.browser_version) &&
    !selectableKernels.some((kernel) => kernel.version === form.browser_version);

  const addTag = () => {
    const tag = tagInput.trim();
    if (!tag) return;
    if (form.tags?.some((t) => t.tag === tag)) return;
    set("tags", [...(form.tags ?? []), { tag, color: tagColor }]);
    setTagInput("");
  };

  const removeTag = (tag: string) => {
    set("tags", (form.tags ?? []).filter((t) => t.tag !== tag));
  };

  const addExtensionPath = () => {
    const path = extensionPathInput.trim();
    if (!path || (form.extension_paths ?? []).includes(path)) return;
    set("extension_paths", [...(form.extension_paths ?? []), path]);
    setExtensionPathInput("");
  };

  const removeExtensionPath = (index: number) => {
    set("extension_paths", (form.extension_paths ?? []).filter((_, i) => i !== index));
  };

  const addLaunchArg = () => {
    const arg = launchArgInput.trim();
    if (!arg) return;
    if ((form.launch_args ?? []).includes(arg)) return;
    set("launch_args", [...(form.launch_args ?? []), arg]);
    setLaunchArgInput("");
  };

  const removeLaunchArg = (idx: number) => {
    set("launch_args", (form.launch_args ?? []).filter((_, i) => i !== idx));
  };

  return (
    <form onSubmit={handleSubmit} className="p-6 max-w-3xl mx-auto">
      <div className="flex items-center justify-between mb-6">
        <div className="flex items-center gap-2">
          <h2 className="text-lg font-semibold">
            {isEdit ? "Edit Profile" : "New Profile"}
          </h2>
          {isEdit && onDuplicate && (
            <div ref={duplicateMenuRef} className="relative flex items-stretch">
              <button
                type="button"
                onClick={() => handleDuplicate(false)}
                disabled={duplicating}
                title="Duplicate settings and fingerprint only"
                className="btn-secondary flex items-center gap-1.5 rounded-r-none"
              >
                <Copy className="h-3.5 w-3.5" />
                <span>{duplicating ? "Duplicating..." : "Duplicate"}</span>
              </button>
              <button
                ref={duplicateTriggerRef}
                type="button"
                onClick={() => setDuplicateMenuOpen((open) => !open)}
                disabled={duplicating}
                aria-haspopup="menu"
                aria-expanded={duplicateMenuOpen}
                aria-label="Duplicate options"
                className="btn-secondary flex items-center rounded-l-none border-l border-border px-2"
              >
                <ChevronDown className="h-3.5 w-3.5" />
              </button>
              {duplicateMenuOpen && (
                <div
                  role="menu"
                  className="absolute left-0 top-full z-20 mt-1 w-64 rounded-md border border-border bg-surface-2 py-1 shadow-lg"
                >
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => handleDuplicate(false)}
                    className="w-full px-3 py-2 text-left hover:bg-surface-3"
                  >
                    <div className="text-sm text-gray-200">Settings and fingerprint only</div>
                    <div className="text-xs text-gray-500">Starts with empty browser state</div>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={profile?.status !== "stopped"}
                    onClick={() => handleDuplicate(true)}
                    className="w-full px-3 py-2 text-left hover:bg-surface-3 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent"
                  >
                    <div className="text-sm text-gray-200">With browser state</div>
                    <div className="text-xs text-gray-500">
                      {profile?.status === "stopped"
                        ? "Cookies, logged-in sessions and history"
                        : "Stop the profile first"}
                    </div>
                  </button>
                </div>
              )}
            </div>
          )}
          {isEdit && onReset && (
            <button
              type="button"
              onClick={handleReset}
              disabled={readOnly || resetting || resetDone}
              title={readOnly ? "Stop the profile before resetting it" : undefined}
              className="btn-secondary flex items-center gap-1.5"
            >
              {resetDone ? <Check className="h-3.5 w-3.5" /> : <RotateCcw className="h-3.5 w-3.5" />}
              <span>{resetDone ? "Reset done" : resetting ? "Resetting..." : "Reset"}</span>
            </button>
          )}
          {isEdit && onDelete && (
            <button
              type="button"
              onClick={handleDelete}
              disabled={readOnly || deleting}
              title={readOnly ? "Stop the profile before deleting it" : undefined}
              className="btn-danger flex items-center gap-1.5"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>{deleting ? "Deleting..." : "Delete"}</span>
            </button>
          )}
          {isEdit && (
            <button
              type="button"
              onClick={handleCopyCdpInfo}
              title={cdpCopied ? "Copied!" : "Copy CDP connection info"}
              aria-label="Copy CDP connection info"
              className="btn-secondary flex items-center justify-center px-2.5"
            >
              {cdpCopied ? (
                <Check className="h-3.5 w-3.5" />
              ) : (
                <Code2 className="h-3.5 w-3.5" />
              )}
            </button>
          )}
        </div>
        <div className="flex items-center gap-2">
          <button type="button" onClick={onCancel} className="btn-secondary">
            Cancel
          </button>
          <button
            type="submit"
            disabled={readOnly || saving || saved}
            title={readOnly ? "Stop the profile before editing its configuration" : undefined}
            className="btn-primary flex items-center gap-1.5"
          >
            {saved ? <Check className="h-3.5 w-3.5" /> : <Save className="h-3.5 w-3.5" />}
            <span>{saved ? "Saved" : saving ? "Saving..." : isEdit ? "Save" : "Create"}</span>
          </button>
        </div>
      </div>

      {readOnly && (
        <div className="mb-4 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-300">
          This profile is running. Configuration is read-only until the profile is stopped.
        </div>
      )}

      <fieldset disabled={readOnly} className="m-0 min-w-0 border-0 p-0 space-y-5">
        {/* Last preview — the last frame captured before the browser stopped */}
        {isEdit && !previewError && (
          <section>
            <h3 className="text-xs font-semibold text-gray-400 uppercase tracking-wider mb-3">Last preview</h3>
            <img
              src={`/api/profiles/${profile!.id}/screenshot?t=${previewBuster}`}
              onError={() => setPreviewError(true)}
              alt="Last browser preview"
              className="w-full rounded-md border border-border bg-surface-1 object-contain max-h-72"
            />
          </section>
        )}

        {/* Basic */}
        <section>
          <h3 className="text-xs font-semibold text-gray-400 uppercase tracking-wider mb-3">Basic</h3>
          <div className="grid grid-cols-2 gap-3">
            <div className="col-span-2">
              <label className="label">Profile Name</label>
              <input
                className="input"
                value={form.name}
                onChange={(e) => set("name", e.target.value)}
                placeholder="e.g. Amazon Seller #1"
                required
              />
            </div>
            <div className="col-span-2">
              <label className="label">Fingerprint Seed</label>
              <div className="flex gap-2">
                <input
                  className="input flex-1 no-spin"
                  type="number"
                  value={form.fingerprint_seed ?? ""}
                  onChange={(e) => set("fingerprint_seed", e.target.value ? Number(e.target.value) : null)}
                  placeholder="Auto (random)"
                />
                <button
                  type="button"
                  onClick={randomizeSeed}
                  className="btn-secondary px-2.5"
                  title="Randomize seed"
                >
                  <svg className="h-5 w-5" viewBox="0 0 32 32" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round">
                    {/* Right face - lightest */}
                    <polygon points="28,10 16,16 16,28 28,22" fill="currentColor" opacity="0.06" />
                    <polygon points="28,10 16,16 16,28 28,22" />
                    {/* Left face - medium shade */}
                    <polygon points="4,10 16,16 16,28 4,22" fill="currentColor" opacity="0.2" />
                    <polygon points="4,10 16,16 16,28 4,22" />
                    {/* Top face - brightest */}
                    <polygon points="16,3 28,10 16,16 4,10" fill="currentColor" opacity="0.1" />
                    <polygon points="16,3 28,10 16,16 4,10" />
                    {/* Dots on top face (3 - diagonal) */}
                    <circle cx="11.5" cy="8.5" r="1" fill="currentColor" opacity="0.7" />
                    <circle cx="16" cy="9.5" r="1" fill="currentColor" opacity="0.7" />
                    <circle cx="20.5" cy="10.5" r="1" fill="currentColor" opacity="0.7" />
                    {/* Dots on left face (5 - dice pattern) */}
                    <circle cx="7.5" cy="14" r="0.9" fill="currentColor" opacity="0.6" />
                    <circle cx="12.5" cy="16.5" r="0.9" fill="currentColor" opacity="0.6" />
                    <circle cx="10" cy="19" r="0.9" fill="currentColor" opacity="0.6" />
                    <circle cx="7.5" cy="22" r="0.9" fill="currentColor" opacity="0.6" />
                    <circle cx="12.5" cy="24.5" r="0.9" fill="currentColor" opacity="0.6" />
                    {/* Dots on right face (2 - diagonal) */}
                    <circle cx="20" cy="15" r="0.9" fill="currentColor" opacity="0.5" />
                    <circle cx="24" cy="20" r="0.9" fill="currentColor" opacity="0.5" />
                  </svg>
                </button>
              </div>
            </div>

            <div className="col-span-2">
              <label className="label">Kernel version</label>
              <select
                className="input"
                value={form.browser_version ?? ""}
                onChange={(e) => set("browser_version", e.target.value || null)}
              >
                <option value="">
                  Auto (active kernel{kernels.find((k) => k.active)?.version ? ` ${kernels.find((k) => k.active)!.version}` : ""})
                </option>
                {hasCurrentKernelOption && (
                  <option value={form.browser_version ?? ""}>
                    {form.browser_version} (keep current)
                  </option>
                )}
                {selectableKernels.map((kernel) => (
                  <option key={kernel.version} value={kernel.version}>
                    {kernel.version}
                    {kernel.active ? " (active)" : ""}
                  </option>
                ))}
              </select>
              <p className="text-xs text-gray-500 mt-1">
                Auto uses the active Pro kernel. Only provisioned Pro kernels can
                be pinned; manage them on the Kernels page.
              </p>
            </div>

            <div className="col-span-2">
              <label htmlFor="profile-cdp-token" className="label">CDP Auth Token</label>
              <div className="flex gap-2">
                <input
                  id="profile-cdp-token"
                  className="input flex-1 font-mono text-xs"
                  value={form.cdp_token ?? ""}
                  onChange={(e) => handleCdpTokenChange(e.target.value)}
                  placeholder={isEdit ? "" : "Auto-generated if left blank"}
                  autoComplete="off"
                  spellCheck={false}
                />
                <button
                  type="button"
                  onClick={randomizeCdpToken}
                  className="btn-secondary px-2.5"
                  title="Generate random token"
                  aria-label="Generate random CDP token"
                >
                  <RefreshCw className="h-4 w-4" />
                </button>
              </div>
              {cdpTokenError ? (
                <p role="alert" className="text-xs text-red-400 mt-1">{cdpTokenError}</p>
              ) : (
                <p className="text-xs text-gray-500 mt-1">
                  Used only for this profile's CDP endpoint. Changes apply when you save.
                </p>
              )}
            </div>
          </div>
        </section>

        {/* Network */}
        <section>
          <h3 className="text-xs font-semibold text-gray-400 uppercase tracking-wider mb-3">Network</h3>
          <div className="space-y-3">
            <div>
              <label className="label">sing-box config</label>
              <select
                className="input"
                value={form.singbox_config_id ?? ""}
                onChange={(e) => {
                  const next = e.target.value || null;
                  setForm((prev) => ({
                    ...prev,
                    singbox_config_id: next,
                    ...(next ? { transparent_proxy: true } : {}),
                  }));
                  setProxyTest(null);
                }}
              >
                <option value="">None (use proxy below)</option>
                {form.singbox_config_id &&
                  !singboxConfigs.some((c) => c.id === form.singbox_config_id) && (
                    <option value={form.singbox_config_id}>
                      {form.singbox_config_id} (unavailable)
                    </option>
                  )}
                {singboxConfigs.map((config) => (
                  <option key={config.id} value={config.id}>
                    {config.name} · 127.0.0.1:{config.local_port} ({config.status})
                  </option>
                ))}
              </select>
              <p className="text-xs text-gray-500 mt-1">
                Profiles associated with a sing-box config launch through its
                local mixed proxy port; multiple profiles can share one config.
              </p>
            </div>
            <div>
              <label className="label">Proxy</label>
              <div className="flex gap-2">
                <input
                  className="input flex-1"
                  value={form.proxy ?? ""}
                  disabled={usingSingbox}
                  onChange={(e) => {
                    set("proxy", e.target.value || null);
                    setProxyTest(null);
                  }}
                  placeholder={
                    usingSingbox
                      ? "Ignored while a sing-box config is selected"
                      : "http://user:pass@host:port"
                  }
                />
                <button
                  type="button"
                  className="btn-secondary text-xs whitespace-nowrap disabled:opacity-60 disabled:cursor-not-allowed flex items-center gap-1.5"
                  onClick={handleTestProxy}
                  disabled={usingSingbox || !form.proxy || testingProxy}
                >
                  {testingProxy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  Test
                </button>
              </div>
              {proxyTest && !testingProxy && (
                <p
                  className={`text-xs mt-1 ${proxyTest.ok ? "text-emerald-400" : "text-red-400"}`}
                >
                  {proxyTest.ok
                    ? `✓ ${proxyTest.ip}` +
                      (proxyTest.city || proxyTest.country
                        ? ` · ${[proxyTest.city, proxyTest.country].filter(Boolean).join(", ")}`
                        : "") +
                      (proxyTest.latency_ms != null ? ` · ${proxyTest.latency_ms}ms` : "")
                    : proxyTest.error || "Proxy test failed"}
                </p>
              )}
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="label">Timezone</label>
                <input
                  className="input"
                  value={form.timezone ?? ""}
                  onChange={(e) => set("timezone", e.target.value || null)}
                  placeholder="America/New_York"
                />
              </div>
              <div>
                <label className="label">Locale</label>
                <input
                  className="input"
                  value={form.locale ?? ""}
                  onChange={(e) => set("locale", e.target.value || null)}
                  placeholder="en-US"
                />
              </div>
            </div>
            <label className="flex items-center gap-2 text-sm text-gray-300 cursor-pointer">
              <input
                type="checkbox"
                checked={form.geoip ?? false}
                onChange={(e) => set("geoip", e.target.checked)}
                className="rounded border-border bg-surface-2"
              />
              Auto-detect timezone/locale from the proxy exit, or host public IP without a proxy (GeoIP)
            </label>
          </div>
        </section>

        {/* Hardware */}
        <section>
          <h3 className="text-xs font-semibold text-gray-400 uppercase tracking-wider mb-3">Hardware</h3>
          <div className="space-y-3">
            <div>
              <label className="label">Screen Resolution</label>
              <select
                className="input"
                value={currentResolution}
                onChange={(e) => {
                  const preset = RESOLUTION_PRESETS[e.target.value];
                  if (preset) {
                    set("screen_width", preset.width);
                    set("screen_height", preset.height);
                  }
                }}
              >
                {Object.keys(RESOLUTION_PRESETS).map((name) => (
                  <option key={name} value={name}>{name}</option>
                ))}
                <option value="custom">Custom</option>
              </select>
            </div>
            {currentResolution === "custom" && (
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="label">Width</label>
                  <input
                    className="input"
                    type="number"
                    value={form.screen_width ?? 1920}
                    onChange={(e) => set("screen_width", Number(e.target.value))}
                  />
                </div>
                <div>
                  <label className="label">Height</label>
                  <input
                    className="input"
                    type="number"
                    value={form.screen_height ?? 1080}
                    onChange={(e) => set("screen_height", Number(e.target.value))}
                  />
                </div>
              </div>
            )}
            <div>
              <label className="label">GPU Family</label>
              {hostOs === "macos" ? (
                <select className="input" value="auto" disabled>
                  <option value="auto">Apple Silicon (automatic)</option>
                </select>
              ) : hostOs === null ? (
                <select className="input" value="auto" disabled>
                  <option value="auto">Automatic (detecting runtime…)</option>
                </select>
              ) : (
                <select
                  className="input"
                  value={form.gpu_family ?? "auto"}
                  onChange={(e) => set("gpu_family", e.target.value as "auto" | "nvidia" | "intel")}
                >
                  <option value="auto">Auto (from seed)</option>
                  <option value="nvidia">NVIDIA</option>
                  <option value="intel">Intel</option>
                </select>
              )}
              <p className="text-xs text-gray-500 mt-1">
                {hostOs === "macos"
                  ? "The seed selects a coherent Apple Silicon model and matching hardware profile."
                  : "The seed selects a coherent GPU model, CPU, memory, and screen profile within the family."}
              </p>
            </div>
          </div>
        </section>

        {/* Behavior */}
        <section>
          <h3 className="text-xs font-semibold text-gray-400 uppercase tracking-wider mb-3">Behavior</h3>
          <div className="space-y-3">
            <label className="flex items-center gap-2 text-sm text-gray-300 cursor-pointer">
              <input
                type="checkbox"
                checked={form.humanize ?? false}
                onChange={(e) => set("humanize", e.target.checked)}
                className="rounded border-border bg-surface-2"
              />
              Human-like mouse, keyboard, and scroll behavior
            </label>
            {form.humanize && (
              <div>
                <label className="label">Human Preset</label>
                <select
                  className="input"
                  value={form.human_preset}
                  onChange={(e) => set("human_preset", e.target.value)}
                >
                  <option value="default">Default (normal speed)</option>
                  <option value="careful">Careful (slower, deliberate)</option>
                </select>
              </div>
            )}
            {viewerMode === "vnc" && (
              <label className="flex items-center gap-2 text-sm text-gray-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={form.clipboard_sync ?? true}
                  onChange={(e) => set("clipboard_sync", e.target.checked)}
                  className="rounded border-border bg-surface-2"
                />
                Enable clipboard sync by default in VNC viewer
              </label>
            )}
            <label className="flex items-center gap-2 text-sm text-gray-300 cursor-pointer">
              <input
                type="checkbox"
                checked={form.auto_launch ?? false}
                onChange={(e) => set("auto_launch", e.target.checked)}
                className="rounded border-border bg-surface-2"
              />
              Launch automatically when Manager starts
            </label>
            <label className="flex items-start gap-2 text-sm text-gray-300 cursor-pointer">
              <input
                type="checkbox"
                checked={form.capture_preview ?? true}
                onChange={(e) => set("capture_preview", e.target.checked)}
                className="rounded border-border bg-surface-2 mt-0.5"
              />
              <span>
                Save a preview screenshot of the browser
                <span className="block text-xs text-gray-500">
                  Captures the page periodically while running, shown here after the profile stops.
                </span>
              </span>
            </label>
            <label className="flex items-start gap-2 text-sm text-gray-300 cursor-pointer">
              <input
                type="checkbox"
                checked={form.restore_session ?? true}
                onChange={(e) => set("restore_session", e.target.checked)}
                className="rounded border-border bg-surface-2 mt-0.5"
              />
              <span>
                Restore previous tabs on launch
                <span className="block text-xs text-gray-500">
                  Reopens the tabs that were open when this profile was last stopped.
                </span>
              </span>
            </label>
          </div>
        </section>

        {/* Compatibility */}
        <section>
          <h3 className="text-xs font-semibold text-gray-400 uppercase tracking-wider mb-3">Compatibility</h3>
          <label className="flex items-center gap-2 text-sm text-gray-300 cursor-pointer">
            <input
              type="checkbox"
              checked={form.allow_3p_cookies ?? false}
              onChange={(e) => set("allow_3p_cookies", e.target.checked)}
              className="rounded border-border bg-surface-2"
            />
            Allow third-party cookies for login, SSO, and challenge flows
          </label>
          <label className="flex items-start gap-2 text-sm text-gray-300 cursor-pointer mt-3">
            <input
              type="checkbox"
              checked={form.transparent_proxy ?? false}
              onChange={(e) => set("transparent_proxy", e.target.checked)}
              className="rounded border-border bg-surface-2 mt-0.5"
            />
            <span>
              Transparent proxy connection
              <span className="block text-xs text-gray-500">
                Stronger proxy connection mode. Requires an http:// proxy with a username and password.
              </span>
            </span>
          </label>
          <label className="flex items-start gap-2 text-sm text-gray-300 cursor-pointer mt-3">
            <input
              type="checkbox"
              checked={form.portable_cookies ?? true}
              onChange={(e) => void handlePortableChange(e.target.checked)}
              disabled={migratingCookies}
              className="rounded border-border bg-surface-2 mt-0.5"
            />
            <span>
              Portable cookies
              <span className="block text-xs text-gray-500">
                Encrypt cookies with a machine-independent key so the profile keeps its logins when copied to another machine. Existing old-format cookies can be converted when enabling this.
              </span>
            </span>
          </label>
          {cookieStatusLoading && (
            <p className="mt-2 text-xs text-gray-500">Checking existing cookies...</p>
          )}
          {cookieNotice && (
            <div
              role={cookieNotice.kind === "error" ? "alert" : "status"}
              className={`mt-2 rounded-md border px-3 py-2 text-xs break-all ${
                cookieNotice.kind === "error"
                  ? "border-red-500/30 bg-red-500/10 text-red-300"
                  : cookieNotice.kind === "warning"
                    ? "border-amber-500/30 bg-amber-500/10 text-amber-200"
                    : "border-green-500/30 bg-green-500/10 text-green-300"
              }`}
            >
              {cookieNotice.message}
            </div>
          )}
          {portablePrompt && cookieStatus && cookieStatus.legacy > 0 && (
            <div className="mt-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
              <p>
                {cookieStatus.legacy} cookie(s) in this profile use the old format. Convert them to the portable format now?
              </p>
              <p className="mt-1 text-amber-200/70">
                A backup is saved before conversion. Without converting, old cookies stay readable only on this machine.
              </p>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => void runCookieMigration()}
                  disabled={migratingCookies}
                  className="btn-primary text-xs"
                >
                  {migratingCookies ? "Converting..." : "Convert & enable"}
                </button>
                <button
                  type="button"
                  onClick={enableWithoutConverting}
                  disabled={migratingCookies}
                  className="btn-secondary text-xs"
                >
                  Enable without converting
                </button>
                <button
                  type="button"
                  onClick={() => setPortablePrompt(false)}
                  disabled={migratingCookies}
                  className="text-xs text-gray-400 hover:text-gray-200 px-2 py-1"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
          {!portablePrompt && cookieStatus && cookieStatus.legacy > 0 && (
            <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-gray-400">
              <span>{cookieStatus.legacy} old-format cookie(s) can be converted.</span>
              <button
                type="button"
                onClick={() => void runCookieMigration()}
                disabled={migratingCookies}
                className="btn-secondary text-xs"
              >
                {migratingCookies ? "Converting..." : "Convert cookies"}
              </button>
            </div>
          )}
          {cookieStatus && cookieStatus.unsupported > 0 && (
            <p className="mt-2 text-xs text-amber-300">
              {cookieStatus.unsupported} cookie(s) use an unrecognized format and were left unchanged.
            </p>
          )}
          <div className="mt-3">
            <label className="label">Default search engine</label>
            <select
              className="input"
              value={form.search_engine ?? "google"}
              onChange={(e) => set("search_engine", e.target.value as "google" | "bing" | "duckduckgo" | "none")}
            >
              <option value="google">Google</option>
              <option value="bing">Bing</option>
              <option value="duckduckgo">DuckDuckGo</option>
              <option value="none">None</option>
            </select>
            <p className="text-xs text-gray-500 mt-1">
              The browser's default. An engine you pick in the browser's own settings takes priority.
            </p>
          </div>
        </section>

        {/* Tags */}
        <section>
          <h3 className="text-xs font-semibold text-gray-400 uppercase tracking-wider mb-3">Tags</h3>
          {(form.tags ?? []).length > 0 && (
            <div className="flex flex-wrap gap-1.5 mb-3">
              {(form.tags ?? []).map((t) => (
                <span
                  key={t.tag}
                  className="inline-flex items-center gap-1 text-xs px-2 py-1 rounded-full bg-surface-3 text-gray-300"
                  style={t.color ? { backgroundColor: `${t.color}20`, color: t.color } : undefined}
                >
                  {t.tag}
                  <button
                    type="button"
                    onClick={() => removeTag(t.tag)}
                    className="hover:opacity-70"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              ))}
            </div>
          )}
          <div className="flex gap-2 items-center">
            <div className="flex gap-1">
              {TAG_COLORS.map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => setTagColor(c)}
                  className="w-4 h-4 rounded-full border-2 transition-transform"
                  style={{
                    backgroundColor: c,
                    borderColor: tagColor === c ? "#fff" : "transparent",
                    transform: tagColor === c ? "scale(1.2)" : undefined,
                  }}
                />
              ))}
            </div>
            <input
              className="input flex-1"
              value={tagInput}
              onChange={(e) => setTagInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addTag(); } }}
              placeholder="Add tag..."
            />
            <button type="button" onClick={addTag} className="btn-secondary text-xs">
              Add
            </button>
          </div>
        </section>

        {/* Extensions */}
        <section>
          <h3 className="text-xs font-semibold text-gray-400 uppercase tracking-wider mb-3">Extensions</h3>
          <p className="text-xs text-gray-500 mb-2">Add one unpacked Chrome extension directory per path.</p>
          {(form.extension_paths ?? []).length > 0 && (
            <div className="space-y-1.5 mb-3">
              {(form.extension_paths ?? []).map((path, index) => (
                <div key={`${path}-${index}`} className="flex items-center gap-2 rounded-md bg-surface-3 px-2 py-1.5">
                  <code className="flex-1 truncate text-xs text-gray-300">{path}</code>
                  <button type="button" onClick={() => removeExtensionPath(index)} className="hover:opacity-70">
                    <X className="h-3 w-3" />
                  </button>
                </div>
              ))}
            </div>
          )}
          <div className="flex gap-2">
            <input
              className="input flex-1 font-mono"
              value={extensionPathInput}
              onChange={(e) => setExtensionPathInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addExtensionPath(); } }}
              placeholder="/data/extensions/ublock"
            />
            <button type="button" onClick={addExtensionPath} className="btn-secondary text-xs">Add</button>
          </div>
        </section>

        {/* Advanced */}
        <details className="rounded-md border border-border bg-surface-1 p-3">
          <summary className="cursor-pointer text-xs font-semibold text-gray-400 uppercase tracking-wider">
            Advanced launch arguments
          </summary>
          <p className="text-xs text-gray-500 my-3">
            Unrestricted Chromium flags. Advanced arguments can override Manager-controlled behavior.
          </p>
          {(form.launch_args ?? []).length > 0 && (
            <div className="flex flex-wrap gap-1.5 mb-3">
              {(form.launch_args ?? []).map((arg, index) => (
                <span
                  key={`${arg}-${index}`}
                  className="inline-flex items-center gap-1 text-xs px-2 py-1 rounded-full bg-surface-3 text-gray-300 font-mono"
                >
                  {arg}
                  <button type="button" onClick={() => removeLaunchArg(index)} className="hover:opacity-70">
                    <X className="h-3 w-3" />
                  </button>
                </span>
              ))}
            </div>
          )}
          <div className="flex gap-2">
            <input
              className="input flex-1 font-mono"
              value={launchArgInput}
              onChange={(e) => setLaunchArgInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addLaunchArg(); } }}
              placeholder="--disable-features=Foo"
            />
            <button type="button" onClick={addLaunchArg} className="btn-secondary text-xs">Add</button>
          </div>
        </details>

        {/* Notes */}
        <section>
          <h3 className="text-xs font-semibold text-gray-400 uppercase tracking-wider mb-3">Notes</h3>
          <textarea
            className="input min-h-[80px] resize-y"
            value={form.notes ?? ""}
            onChange={(e) => set("notes", e.target.value || null)}
            placeholder="Optional notes about this profile..."
          />
        </section>
      </fieldset>

    </form>
  );
}

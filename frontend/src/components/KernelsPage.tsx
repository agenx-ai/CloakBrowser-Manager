import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Download,
  Loader2,
  RefreshCw,
  RotateCcw,
  Wrench,
} from "lucide-react";
import {
  api,
  type KernelInfo,
  type KernelInventory,
  type LatestKernelCheck,
  type LicenseStatus,
} from "../lib/api";

interface KernelsPageProps {
  onChanged?: () => void;
  onOpenSettings?: () => void;
}

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

function shortPubkey(value: string | null | undefined): string {
  if (!value) return "not generated";
  if (value.length <= 20) return value;
  return `${value.slice(0, 12)}…${value.slice(-8)}`;
}

export function KernelsPage({ onChanged, onOpenSettings }: KernelsPageProps) {
  const [inventory, setInventory] = useState<KernelInventory | null>(null);
  const [license, setLicense] = useState<LicenseStatus | null>(null);
  const [latest, setLatest] = useState<LatestKernelCheck | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [refreshingAll, setRefreshingAll] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const [inv, lic] = await Promise.all([
        api.listKernels(),
        api.getLicenseStatus(),
      ]);
      setInventory(inv);
      setLicense(lic);
      setError(null);
      return { inventory: inv, license: lic };
    } catch (err) {
      setError(errorMessage(err, "Failed to load kernels"));
      return null;
    } finally {
      setLoading(false);
    }
  }, []);

  const refreshAll = useCallback(async () => {
    setRefreshingAll(true);
    try {
      const loaded = await refresh();
      if (!loaded) return;
      if (!loaded.license.key_set) {
        setLatest(null);
        return;
      }
      setChecking(true);
      try {
        setLatest(await api.checkLatestKernel());
      } catch (err) {
        setError(errorMessage(err, "Failed to check latest kernel version"));
      } finally {
        setChecking(false);
      }
    } finally {
      setRefreshingAll(false);
    }
  }, [refresh]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const provision = license?.provision;
  const provisioning = provision?.state === "running";

  useEffect(() => {
    if (!provisioning) return;
    const timer = setInterval(() => {
      void refresh();
    }, 2000);
    return () => clearInterval(timer);
  }, [provisioning, refresh]);

  const wasProvisioning = useRef(false);
  useEffect(() => {
    if (
      wasProvisioning.current &&
      !provisioning &&
      provision?.state === "succeeded"
    ) {
      onChanged?.();
    }
    wasProvisioning.current = provisioning;
  }, [provisioning, provision?.state, onChanged]);

  const activeVersion = license?.active_version ?? inventory?.active_version ?? null;
  const keySet = Boolean(license?.key_set);

  const handleProvision = async (version?: string) => {
    setError(null);
    setBusy(version ? `provision:${version}` : "provision");
    try {
      const result = await api.provisionKernel(version ?? null);
      setLicense((prev) =>
        prev ? { ...prev, provision: result.provision } : prev,
      );
      await refresh();
      onChanged?.();
    } catch (err) {
      setError(errorMessage(err, "Failed to start kernel provisioning"));
    } finally {
      setBusy(null);
    }
  };

  const handleCheckLatest = async () => {
    setChecking(true);
    setError(null);
    try {
      setLatest(await api.checkLatestKernel());
    } catch (err) {
      setError(errorMessage(err, "Failed to check latest kernel version"));
    } finally {
      setChecking(false);
    }
  };

  const handlePatch = async (kernel: KernelInfo) => {
    if (
      !confirm(
        `Patch kernel ${kernel.version} with the local signing public key? ` +
          "The official binary is backed up and a local signed release is generated.",
      )
    ) {
      return;
    }
    setError(null);
    setBusy(`patch:${kernel.version}`);
    try {
      await api.patchKernel(kernel.version);
      await refresh();
      onChanged?.();
    } catch (err) {
      setError(errorMessage(err, "Failed to patch kernel"));
    } finally {
      setBusy(null);
    }
  };

  const handleRestore = async (kernel: KernelInfo) => {
    if (kernel.in_use) return;
    if (
      !confirm(
        `Restore the official signing key for kernel ${kernel.version}? ` +
          "The local release is removed and profiles pinned to this kernel cannot launch until it is patched again.",
      )
    ) {
      return;
    }
    setError(null);
    setBusy(`restore:${kernel.version}`);
    try {
      await api.restoreKernel(kernel.version);
      await refresh();
      onChanged?.();
    } catch (err) {
      setError(errorMessage(err, "Failed to restore kernel patch"));
    } finally {
      setBusy(null);
    }
  };

  const provisionBusy = provisioning || Boolean(busy);
  const binaries = inventory?.kernels ?? [];

  return (
    <div className="mx-auto max-w-5xl space-y-5 p-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="flex items-center gap-2 text-lg font-semibold">
            <Cpu className="h-4 w-4 text-accent" />
            Kernels
          </h1>
          <p className="mt-1 text-sm text-gray-500">
            Pro kernels are patched with the local signing key, verified for
            their fingerprint table, and served by the embedded license server.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void refreshAll()}
          disabled={loading || refreshingAll}
          className="btn-secondary flex items-center gap-1.5 text-xs"
        >
          {refreshingAll ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <RefreshCw className="h-3.5 w-3.5" />
          )}
          Refresh all
        </button>
      </div>

      {license && !keySet && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-300">
          <span>
            No license key set. Sign in with GitHub or enter a key before
            provisioning kernels.
          </span>
          {onOpenSettings && (
            <button
              type="button"
              onClick={onOpenSettings}
              className="btn-secondary text-xs"
            >
              Open Settings
            </button>
          )}
        </div>
      )}

      {license && !license.local_server.running && (
        <div className="rounded-md border border-red-600/30 bg-red-600/10 px-3 py-2 text-xs text-red-400">
          Local license server is not running
          {license.local_server.error ? `: ${license.local_server.error}` : "."}
        </div>
      )}

      {error && (
        <div className="rounded-md border border-red-600/30 bg-red-600/10 px-3 py-2 text-sm text-red-400">
          {error}
        </div>
      )}

      {loading ? (
        <div className="flex items-center justify-center py-16 text-sm text-gray-500">
          <Loader2 className="mr-2 h-4 w-4 animate-spin" />
          Loading kernels...
        </div>
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="rounded-lg border border-border bg-surface-1 p-4">
              <p className="text-xs text-gray-500">Active kernel</p>
              <p className="mt-1 truncate text-base font-semibold text-gray-100">
                {activeVersion ?? "None"}
              </p>
              <p className="mt-1 text-xs text-gray-500">
                {activeVersion
                  ? "Used by profiles set to Auto"
                  : "Provision or patch a kernel to activate it"}
              </p>
            </div>
            <div className="rounded-lg border border-border bg-surface-1 p-4">
              <p className="text-xs text-gray-500">Local license server</p>
              <p className="mt-1 flex items-center gap-1.5 text-sm font-medium">
                <span
                  className={`h-2 w-2 rounded-full ${
                    license?.local_server.running ? "bg-emerald-400" : "bg-red-400"
                  }`}
                />
                <span
                  className={
                    license?.local_server.running
                      ? "text-emerald-400"
                      : "text-red-400"
                  }
                >
                  {license?.local_server.running ? "Running" : "Stopped"}
                </span>
              </p>
              <p className="mt-1 truncate text-xs text-gray-500">
                {license?.local_server.url ?? "—"}
              </p>
            </div>
            <div className="rounded-lg border border-border bg-surface-1 p-4">
              <p className="text-xs text-gray-500">Local public key</p>
              <p
                className="mt-1 truncate font-mono text-xs text-gray-300"
                title={inventory?.local_pubkey ?? undefined}
              >
                {shortPubkey(inventory?.local_pubkey)}
              </p>
              <p className="mt-1 text-xs text-gray-500">
                {license?.state_versions.length
                  ? `${license.state_versions.length} version(s) in state`
                  : "Created on first provisioning"}
              </p>
            </div>
          </div>

          <div className="rounded-lg border border-border bg-surface-1 p-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="text-sm font-medium text-gray-100">
                  Kernel version
                </h2>
                <p className="mt-1 text-xs text-gray-500">
                  {latest
                    ? `Latest ${latest.requested_channel} version: ${latest.latest}` +
                      (latest.fallback
                        ? ` (fallback to ${latest.resolved_channel})`
                        : "")
                    : "Check the upstream version for this release channel, then download and provision it."}
                </p>
                {latest && (
                  <p className="mt-1 text-xs">
                    {latest.update_available ? (
                      <span className="text-amber-300">
                        Newer kernel available
                        {latest.current ? ` (current ${latest.current})` : ""}
                      </span>
                    ) : (
                      <span className="text-emerald-400">
                        Up to date with {latest.latest}
                      </span>
                    )}
                  </p>
                )}
              </div>
              <div className="flex flex-wrap items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => void handleCheckLatest()}
                  disabled={checking || refreshingAll || !keySet}
                  title={keySet ? undefined : "Set a license key first"}
                  className="btn-secondary flex items-center gap-1.5 text-xs"
                >
                  {checking ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <RefreshCw className="h-3.5 w-3.5" />
                  )}
                  {checking ? "Checking..." : "Check latest"}
                </button>
                {keySet && (!latest || latest.update_available) && (
                  <button
                    type="button"
                    onClick={() =>
                      void handleProvision(
                        latest?.update_available ? latest.latest : undefined,
                      )
                    }
                    disabled={provisionBusy}
                    className="btn-primary flex items-center gap-1.5 text-xs"
                  >
                    {provisioning ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Download className="h-3.5 w-3.5" />
                    )}
                    {provisioning
                      ? "Provisioning..."
                      : latest?.update_available
                        ? `Download & provision ${latest.latest}`
                        : "Provision latest"}
                  </button>
                )}
              </div>
            </div>
          </div>

          {provision && provision.state !== "idle" && (
            <div
              className={`rounded-lg border p-4 ${
                provision.state === "failed"
                  ? "border-red-600/30 bg-red-600/5"
                  : "border-border bg-surface-1"
              }`}
            >
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2 text-sm">
                  {provision.state === "running" ? (
                    <Loader2 className="h-4 w-4 animate-spin text-accent" />
                  ) : provision.state === "succeeded" ? (
                    <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                  ) : (
                    <AlertTriangle className="h-4 w-4 text-red-400" />
                  )}
                  <span className="font-medium">
                    {provision.state === "running"
                      ? "Provisioning kernel"
                      : provision.state === "succeeded"
                        ? "Kernel ready"
                        : "Provisioning failed"}
                    {provision.version ? ` · ${provision.version}` : ""}
                  </span>
                </div>
                <span className="text-xs text-gray-500">
                  {provision.progress}%
                </span>
              </div>
              <div className="mt-2 h-1.5 overflow-hidden rounded bg-surface-3">
                <div
                  className={`h-full rounded transition-all ${
                    provision.state === "failed" ? "bg-red-500" : "bg-accent"
                  }`}
                  style={{
                    width: `${Math.max(0, Math.min(100, provision.progress))}%`,
                  }}
                />
              </div>
              {provision.state === "running" && (
                <p className="mt-2 text-xs text-gray-400">
                  {provision.message || provision.step || "Working..."}
                </p>
              )}
              {provision.error && (
                <p className="mt-2 break-words text-xs text-red-400">
                  {provision.error}
                </p>
              )}
              {provision.state === "succeeded" && provision.message && (
                <p className="mt-2 text-xs text-gray-500">
                  {provision.message}
                </p>
              )}
            </div>
          )}

          <div className="space-y-3">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 className="text-sm font-semibold text-gray-200">All kernels</h2>
              {inventory?.cache_dir && (
                <p className="truncate text-xs text-gray-500">
                  Cache: <code className="text-gray-400">{inventory.cache_dir}</code>
                </p>
              )}
            </div>

            {binaries.length === 0 ? (
              <div className="rounded-lg border border-border bg-surface-1 px-6 py-10 text-center">
                <p className="text-sm text-gray-300">No kernels found</p>
                <p className="mt-1 text-xs text-gray-500">
                  Provision the latest Pro kernel to get started.
                </p>
              </div>
            ) : (
              binaries.map((kernel) => {
                const isPro = kernel.kind === "pro";
                const patchBusy =
                  busy === `patch:${kernel.version}` ||
                  busy === `restore:${kernel.version}`;
                const versionProvisionBusy =
                  busy === `provision:${kernel.version}`;
                const rowProvisioning =
                  provisioning && provision?.version === kernel.version;
                return (
                  <div
                    key={`${kernel.kind}-${kernel.version}`}
                    className="rounded-lg border border-border bg-surface-1 p-4"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="text-sm font-medium text-gray-100">
                            {kernel.version}
                          </h3>
                          <span
                            className={`inline-flex items-center rounded-full border px-1.5 py-0.5 text-[11px] ${
                              isPro
                                ? "border-accent/30 bg-accent/15 text-accent"
                                : "border-border bg-surface-3 text-gray-400"
                            }`}
                          >
                            {isPro ? "Pro" : "Keyless"}
                          </span>
                          {kernel.active && (
                            <span className="inline-flex items-center rounded-full border border-emerald-500/30 bg-emerald-500/15 px-1.5 py-0.5 text-[11px] text-emerald-400">
                              Active
                            </span>
                          )}
                          <span
                            className={`inline-flex items-center rounded-full border px-1.5 py-0.5 text-[11px] ${
                              kernel.installed
                                ? "border-border bg-surface-3 text-gray-300"
                                : "border-amber-500/30 bg-amber-500/10 text-amber-300"
                            }`}
                          >
                            {kernel.installed ? "Installed" : "Not installed"}
                          </span>
                          {isPro && kernel.provisioned && (
                            <span className="inline-flex items-center rounded-full border border-emerald-500/30 bg-emerald-500/15 px-1.5 py-0.5 text-[11px] text-emerald-400">
                              Provisioned
                            </span>
                          )}
                          {isPro && kernel.installed && kernel.patched === true && (
                            <span className="inline-flex items-center rounded-full border border-border bg-surface-3 px-1.5 py-0.5 text-[11px] text-gray-300">
                              Patched (local key)
                            </span>
                          )}
                          {isPro && kernel.installed && kernel.patched === false && (
                            <span className="inline-flex items-center rounded-full border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[11px] text-amber-300">
                              Official key
                            </span>
                          )}
                        </div>

                        {isPro && kernel.installed && (
                          <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px]">
                            <span
                              className={
                                kernel.has_table_key
                                  ? "text-emerald-400"
                                  : "text-gray-500"
                              }
                            >
                              {kernel.has_table_key ? "✓" : "·"} TableKey
                            </span>
                            <span
                              className={
                                kernel.table_verified
                                  ? "text-emerald-400"
                                  : "text-gray-500"
                              }
                            >
                              {kernel.table_verified ? "✓" : "·"} Table verified
                            </span>
                            <span
                              className={
                                kernel.release_ready
                                  ? "text-emerald-400"
                                  : "text-gray-500"
                              }
                            >
                              {kernel.release_ready ? "✓" : "·"} Local release
                            </span>
                            {kernel.pubkey_offset != null && (
                              <span className="font-mono text-gray-500">
                                key @ 0x{kernel.pubkey_offset.toString(16)}
                              </span>
                            )}
                          </div>
                        )}

                        {!isPro && (
                          <p className="text-xs text-gray-500">
                            Keyless kernel without Pro signing; not used by the
                            local license flow.
                          </p>
                        )}

                        {isPro && !kernel.installed && (
                          <p className="text-xs text-gray-500">
                            Download this historical Pro kernel and provision it
                            with the local signing key.
                          </p>
                        )}

                        {kernel.patch_error && (
                          <p className="break-words text-xs text-red-400">
                            {kernel.patch_error}
                          </p>
                        )}

                        <p
                          className="truncate font-mono text-[11px] text-gray-600"
                          title={kernel.binary_path}
                        >
                          {kernel.binary_path}
                        </p>

                        {isPro && (
                          <div className="pt-1">
                            {kernel.profiles.length > 0 ? (
                              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                                <span className="text-gray-500">Used by:</span>
                                {kernel.profiles.map((ref) => (
                                  <span
                                    key={ref.id}
                                    className={`inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 ${
                                      ref.status === "running"
                                        ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                                        : "border-border bg-surface-3 text-gray-400"
                                    }`}
                                    title={
                                      ref.pinned
                                        ? "Profile is pinned to this kernel"
                                        : "Profile uses the active kernel"
                                    }
                                  >
                                    <span>{ref.name}</span>
                                    <span className="text-gray-500">
                                      {ref.pinned ? "pinned" : "auto"}
                                    </span>
                                    {ref.status === "running" && (
                                      <span>· running</span>
                                    )}
                                  </span>
                                ))}
                              </div>
                            ) : (
                              <p className="text-[11px] text-gray-600">
                                Not referenced by any profile
                              </p>
                            )}
                          </div>
                        )}
                      </div>

                      {isPro && !kernel.installed && (
                        <div className="flex flex-shrink-0 items-center justify-end">
                          <button
                            type="button"
                            onClick={() => void handleProvision(kernel.version)}
                            disabled={provisionBusy || !keySet}
                            title={
                              keySet
                                ? "Download this historical Pro kernel, get TableKey, patch and release"
                                : "Set a license key first"
                            }
                            className="btn-primary flex items-center gap-1 text-xs"
                          >
                            {versionProvisionBusy || rowProvisioning ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <Download className="h-3 w-3" />
                            )}
                            {versionProvisionBusy || rowProvisioning
                              ? "Downloading..."
                              : "Download & provision"}
                          </button>
                        </div>
                      )}

                      {isPro && kernel.installed && (
                        <div className="flex flex-shrink-0 flex-wrap items-center justify-end gap-1.5">
                          {!kernel.provisioned && (
                            <button
                              type="button"
                              onClick={() => void handleProvision(kernel.version)}
                              disabled={provisionBusy || !keySet}
                              title={
                                keySet
                                  ? "Download (if needed), get TableKey, patch and release"
                                  : "Set a license key first"
                              }
                              className="btn-secondary flex items-center gap-1 text-xs"
                            >
                              {versionProvisionBusy ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <Download className="h-3 w-3" />
                              )}
                              Provision
                            </button>
                          )}
                          {kernel.patched === false && !kernel.patch_error && (
                            <button
                              type="button"
                              onClick={() => void handlePatch(kernel)}
                              disabled={provisionBusy}
                              className="btn-secondary flex items-center gap-1 text-xs"
                            >
                              {patchBusy ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <Wrench className="h-3 w-3" />
                              )}
                              Patch
                            </button>
                          )}
                          {kernel.patched === true && kernel.restore_available && (
                            <button
                              type="button"
                              onClick={() => void handleRestore(kernel)}
                              disabled={provisionBusy || kernel.in_use}
                              title={
                                kernel.in_use
                                  ? "Stop running profiles using this kernel first"
                                  : "Restore the official signing key"
                              }
                              className="btn-danger flex items-center gap-1 text-xs"
                            >
                              {patchBusy ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <RotateCcw className="h-3 w-3" />
                              )}
                              Restore patch
                            </button>
                          )}
                          {kernel.patched === true && kernel.in_use && (
                            <span className="text-[11px] text-amber-300">
                              In use — stop profiles to restore
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </>
      )}
    </div>
  );
}

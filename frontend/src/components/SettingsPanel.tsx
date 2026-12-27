import { useEffect, useState } from "react";
import { Loader2, X } from "lucide-react";
import {
  api,
  type ClaimPollResult,
  type ClaimState,
  type LicenseStatus,
  type ManagerSettings,
  type ProvisionState,
  type SystemStatus,
} from "../lib/api";

interface SettingsPanelProps {
  onClose: () => void;
  onSaved: (status: SystemStatus) => void;
}

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

function claimFromPoll(res: ClaimPollResult): ClaimState {
  return (
    res.claim ?? {
      status: res.status,
      link: res.link,
      created_at: res.created_at,
      message: res.message,
    }
  );
}

/**
 * In-app settings — license key, GitHub free-key claim and release channel.
 */
export function SettingsPanel({ onClose, onSaved }: SettingsPanelProps) {
  const [current, setCurrent] = useState<ManagerSettings | null>(null);
  const [licenseKey, setLicenseKey] = useState("");
  const [channel, setChannel] = useState<"stable" | "preview">("stable");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [license, setLicense] = useState<LicenseStatus | null>(null);
  const [claim, setClaim] = useState<ClaimState | null>(null);
  const [provision, setProvision] = useState<ProvisionState | null>(null);
  const [claimBusy, setClaimBusy] = useState(false);
  const [claimError, setClaimError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .getSettings()
      .then((s) => {
        if (cancelled) return;
        setCurrent(s);
        setChannel(s.release_channel === "preview" ? "preview" : "stable");
      })
      .catch((err) => {
        if (!cancelled) {
          setError(errorMessage(err, "Failed to load settings"));
        }
      });
    api
      .getLicenseStatus()
      .then((status) => {
        if (cancelled) return;
        setLicense(status);
        setClaim(status.claim);
        setProvision(status.provision);
      })
      .catch(() => {
        // License status is optional; manual settings still work.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const claimPending = claim?.status === "pending";
  const provisionRunning = provision?.state === "running";

  useEffect(() => {
    if (!claimPending && !provisionRunning) return;

    let cancelled = false;
    let interval: ReturnType<typeof setInterval> | undefined;

    const tick = async () => {
      try {
        if (claimPending) {
          const res = await api.pollLicenseClaim();
          if (cancelled) return;
          if (res.key_saved) {
            setLicenseKey("");
            setClaimError(null);
            api
              .getSettings()
              .then((s) => {
                if (!cancelled) setCurrent(s);
              })
              .catch(() => {});
            api.getStatus().then(onSaved).catch(() => {});
            const status = await api.getLicenseStatus();
            if (cancelled) return;
            // Update claim/provision in the same render so the polling effect
            // continues while the newly started provisioning is still running.
            setLicense(status);
            setProvision(status.provision);
            setClaim(status.claim ?? claimFromPoll(res));
            return;
          }
          const next = claimFromPoll(res);
          if (next.status !== "pending") {
            setClaimError(null);
            setClaim(next);
            return;
          }
          setClaim(next);
        }
        const status = await api.getLicenseStatus();
        if (cancelled) return;
        setLicense(status);
        setProvision(status.provision);
        setClaim(status.claim);
        if (status.claim?.status !== "pending") setClaimError(null);
        if (provisionRunning && status.provision?.state === "succeeded") {
          api.getStatus().then(onSaved).catch(() => {});
        }
      } catch (err) {
        if (!cancelled) {
          setClaimError(errorMessage(err, "Failed to poll GitHub claim"));
        }
      }
    };

    const first = setTimeout(() => {
      void tick();
      interval = setInterval(() => {
        void tick();
      }, 2000);
    }, 1500);

    return () => {
      cancelled = true;
      clearTimeout(first);
      if (interval) clearInterval(interval);
    };
  }, [claimPending, provisionRunning, onSaved]);

  const handleStartClaim = async () => {
    setClaimBusy(true);
    setClaimError(null);
    setError(null);
    try {
      const result = await api.startLicenseClaim();
      setClaim(result);
    } catch (err) {
      setClaimError(errorMessage(err, "Failed to start GitHub login"));
    } finally {
      setClaimBusy(false);
    }
  };

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    try {
      // Send license_key only when the user typed something (empty input =
      // leave the existing key untouched, not clear it).
      const payload: { license_key?: string; release_channel: string } = {
        release_channel: channel,
      };
      if (licenseKey.trim()) payload.license_key = licenseKey.trim();
      const status = await api.updateSettings(payload);
      onSaved(status);
      if (payload.license_key) {
        // A new manual key: provision the latest kernel if none is ready.
        try {
          const lic = await api.getLicenseStatus();
          setLicense(lic);
          setClaim(lic.claim);
          setProvision(lic.provision);
          if (
            lic.key_set &&
            !lic.active_version &&
            lic.provision.state !== "running"
          ) {
            const started = await api.provisionKernel(null);
            setProvision(started.provision);
          }
        } catch (provisionErr) {
          setError(
            errorMessage(
              provisionErr,
              "Key saved, but kernel provisioning could not be started",
            ),
          );
          return;
        }
      }
      onClose();
    } catch (err) {
      setError(errorMessage(err, "Failed to save settings"));
    } finally {
      setSaving(false);
    }
  };

  const handleClearKey = async () => {
    setSaving(true);
    setError(null);
    try {
      const status = await api.updateSettings({ license_key: "" });
      onSaved(status);
      onClose();
    } catch (err) {
      setError(errorMessage(err, "Failed to clear key"));
    } finally {
      setSaving(false);
    }
  };

  const keySet = license?.key_set ?? current?.license_key_set ?? false;
  const keyMasked =
    license?.key_masked ?? current?.license_key_masked ?? null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      onClick={onClose}
    >
      <div
        className="flex max-h-[90vh] w-full max-w-lg flex-col rounded-lg border border-border bg-surface-1 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <h2 className="text-sm font-semibold">Settings</h2>
          <button
            onClick={onClose}
            className="text-gray-500 hover:text-gray-300"
            title="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
          {license && (
            <div className="space-y-1 rounded-md border border-border bg-surface-2 p-3 text-xs">
              <div className="flex justify-between gap-3">
                <span className="text-gray-500">License key</span>
                <span className={keySet ? "text-gray-300" : "text-amber-300"}>
                  {keySet ? keyMasked : "Not set"}
                </span>
              </div>
              <div className="flex justify-between gap-3">
                <span className="text-gray-500">Local license server</span>
                <span
                  className={
                    license.local_server.running
                      ? "font-mono text-emerald-400"
                      : "text-red-400"
                  }
                >
                  {license.local_server.running
                    ? license.local_server.url
                    : "Stopped"}
                </span>
              </div>
              <div className="flex justify-between gap-3">
                <span className="text-gray-500">Active kernel</span>
                <span className="text-gray-300">
                  {license.active_version ?? "None"}
                </span>
              </div>
            </div>
          )}

          <div className="space-y-2 rounded-md border border-border bg-surface-2 p-3">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-sm font-medium text-gray-200">
                  GitHub free key
                </p>
                <p className="mt-0.5 text-xs text-gray-500">
                  Sign in with GitHub once. Manager saves the key and
                  provisions the latest kernel automatically.
                </p>
              </div>
              {!claimPending && (
                <button
                  type="button"
                  onClick={() => void handleStartClaim()}
                  disabled={claimBusy || saving}
                  className="btn-secondary flex flex-shrink-0 items-center gap-1.5 whitespace-nowrap text-xs"
                >
                  {claimBusy && <Loader2 className="h-3 w-3 animate-spin" />}
                  {claim?.status === "has_key" || claim?.status === "expired"
                    ? "Try again"
                    : keySet
                      ? "Login again"
                      : "Login with GitHub"}
                </button>
              )}
            </div>

            {claimPending && claim?.link && (
              <div className="space-y-2 rounded-md border border-border bg-surface-1 p-2.5">
                <p className="flex items-center gap-1.5 text-xs text-gray-300">
                  <Loader2 className="h-3 w-3 animate-spin text-accent" />
                  Waiting for GitHub confirmation...
                </p>
                <a
                  href={claim.link}
                  target="_blank"
                  rel="noreferrer"
                  className="btn-primary inline-flex text-xs"
                >
                  Open GitHub login
                </a>
                <p className="text-[11px] text-gray-500">
                  Sign in with GitHub and confirm your email, then return here.
                  The key is saved and provisioning starts automatically.
                </p>
                <p className="break-all font-mono text-[10px] text-gray-600">
                  {claim.link}
                </p>
              </div>
            )}
            {claimPending && !claim?.link && (
              <p className="text-xs text-gray-500">
                Waiting for the GitHub claim link...
              </p>
            )}
            {claim?.status === "ready" && (
              <p className="text-xs text-emerald-400">
                {claim.message || "License key saved"}
              </p>
            )}
            {claim?.status === "has_key" && (
              <p className="text-xs text-amber-300">
                {claim.message ||
                  "This GitHub account already has a key. Paste it from your email below."}
              </p>
            )}
            {claim?.status === "expired" && (
              <p className="text-xs text-amber-300">
                {claim.message ||
                  "Claim link expired; start a new GitHub login."}
              </p>
            )}
            {claimError && <p className="text-xs text-red-400">{claimError}</p>}
          </div>

          {provision && provision.state !== "idle" && (
            <div className="space-y-1.5">
              <div className="flex justify-between gap-3 text-xs">
                <span
                  className={
                    provision.state === "failed"
                      ? "text-red-400"
                      : provision.state === "succeeded"
                        ? "text-emerald-400"
                        : "text-gray-400"
                  }
                >
                  {provision.state === "running"
                    ? "Provisioning kernel"
                    : provision.state === "succeeded"
                      ? "Kernel provisioned"
                      : "Provisioning failed"}
                  {provision.version ? ` · ${provision.version}` : ""}
                </span>
                <span className="text-gray-500">{provision.progress}%</span>
              </div>
              <div className="h-1.5 overflow-hidden rounded bg-surface-3">
                <div
                  className={`h-full rounded transition-all ${
                    provision.state === "failed" ? "bg-red-500" : "bg-accent"
                  }`}
                  style={{
                    width: `${Math.max(0, Math.min(100, provision.progress))}%`,
                  }}
                />
              </div>
              {provisionRunning && (
                <p className="text-xs text-gray-500">
                  {provision.message || provision.step || "Working..."}
                </p>
              )}
              {provision.error && (
                <p className="break-words text-xs text-red-400">
                  {provision.error}
                </p>
              )}
              {provision.state === "succeeded" && !provision.error && (
                <p className="text-xs text-emerald-400">
                  {provision.message || "Kernel ready"}
                </p>
              )}
            </div>
          )}

          <div>
            <label className="label">CloakBrowser license key</label>
            <input
              className="input font-mono"
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={licenseKey}
              onChange={(e) => setLicenseKey(e.target.value)}
              placeholder={
                keySet
                  ? `Current: ${keyMasked ?? "set"} — type to replace`
                  : "cb_… (a free key works)"
              }
            />
            <p className="mt-1 text-xs text-gray-500">
              One key per Manager instance — every profile shares its seat pool.
              You can also paste the key from the claim email here.
            </p>
          </div>

          <div>
            <label className="label">Release channel</label>
            <select
              className="input"
              value={channel}
              onChange={(e) =>
                setChannel(e.target.value === "preview" ? "preview" : "stable")
              }
            >
              <option value="stable">Stable</option>
              <option value="preview">Preview (early access)</option>
            </select>
          </div>

          {error && <p className="text-xs text-red-400">{error}</p>}
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-border px-4 py-3">
          {keySet ? (
            <button
              onClick={() => void handleClearKey()}
              disabled={saving}
              className="text-xs text-gray-500 hover:text-red-400 disabled:opacity-50"
            >
              Remove key
            </button>
          ) : (
            <span />
          )}
          <div className="flex items-center gap-2">
            <button onClick={onClose} disabled={saving} className="btn-secondary">
              Cancel
            </button>
            <button
              onClick={() => void handleSave()}
              disabled={saving}
              className="btn-primary flex items-center gap-1.5"
            >
              {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>{saving ? "Applying…" : "Save"}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

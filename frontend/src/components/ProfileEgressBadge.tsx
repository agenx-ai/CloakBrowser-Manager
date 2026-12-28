import { Globe, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, type Profile, type ProfileEgressResult } from "../lib/api";

interface ProfileEgressBadgeProps {
  profile: Profile;
}

export function ProfileEgressBadge({ profile }: ProfileEgressBadgeProps) {
  const isRunning = profile.status === "running";
  const [result, setResult] = useState<ProfileEgressResult | null>(null);
  const [loading, setLoading] = useState(isRunning);
  const requestSeq = useRef(0);

  const load = useCallback(
    async (refresh: boolean) => {
      if (!isRunning) return;
      const seq = ++requestSeq.current;
      setLoading(true);
      try {
        const next = await api.getProfileEgress(profile.id, refresh);
        if (seq !== requestSeq.current) return;
        setResult(next);
      } catch (err) {
        if (seq !== requestSeq.current) return;
        setResult({
          ok: false,
          error: err instanceof Error ? err.message : "Failed to resolve kernel exit IP",
          checked_at: new Date().toISOString(),
          cached: false,
        });
      } finally {
        if (seq === requestSeq.current) setLoading(false);
      }
    },
    [profile.id, isRunning],
  );

  useEffect(() => {
    if (!isRunning) {
      requestSeq.current += 1;
      setResult(null);
      setLoading(false);
      return;
    }
    setResult(null);
    void load(false);
  }, [isRunning, load]);

  if (!isRunning) {
    return (
      <span
        className="flex items-center gap-1.5 rounded-md border border-border bg-surface-2 px-2 py-1 text-xs text-gray-500"
        title="Start the profile to verify its real kernel exit IP."
      >
        <Globe className="h-3.5 w-3.5 shrink-0 text-gray-600" />
        <span>Kernel IP</span>
        <span className="text-gray-500">Not running</span>
        <button
          type="button"
          disabled
          aria-label="Refresh kernel IP"
          title="Start the profile to refresh the kernel exit IP"
          className="ml-0.5 rounded p-0.5 text-gray-500 transition-colors hover:text-gray-200 disabled:opacity-50"
        >
          <RefreshCw className="h-3 w-3" />
        </button>
      </span>
    );
  }

  const ip = result?.ok ? result.ip : null;
  const location = result?.ok ? result.country : null;
  const label = ip ? (location ? `${location} · ${ip}` : ip) : null;
  const waiting = loading || result === null;
  const title = result?.ok && ip
    ? [
        `Kernel exit IP ${ip} (verified through the running kernel)`,
        [result.city, result.country].filter(Boolean).join(", ") || null,
        result.timezone ? `Timezone: ${result.timezone}` : null,
        result.latency_ms != null ? `Latency: ${result.latency_ms} ms` : null,
        result.checked_at ? `Checked: ${new Date(result.checked_at).toLocaleTimeString()}` : null,
        result.cached ? "cached" : null,
      ]
        .filter(Boolean)
        .join(" · ")
    : result?.error ?? (waiting ? "Resolving kernel exit IP..." : "Kernel exit IP unavailable");

  return (
    <span
      className="flex items-center gap-1.5 rounded-md border border-border bg-surface-2 px-2 py-1 text-xs text-gray-500"
      title={title}
    >
      <Globe className="h-3.5 w-3.5 shrink-0 text-gray-600" />
      <span>Kernel IP</span>
      {label ? (
        <span className="font-mono text-gray-200">{label}</span>
      ) : (
        <span className={waiting ? "text-gray-500" : "text-amber-400"}>
          {waiting ? "Checking..." : "Unavailable"}
        </span>
      )}
      <button
        type="button"
        onClick={() => void load(true)}
        disabled={loading}
        aria-label="Refresh kernel IP"
        title="Refresh kernel exit IP"
        className="ml-0.5 rounded p-0.5 text-gray-500 transition-colors hover:text-gray-200 disabled:opacity-50"
      >
        <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
      </button>
    </span>
  );
}

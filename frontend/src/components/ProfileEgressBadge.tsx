import { Globe } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, type Profile, type ProfileEgressResult } from "../lib/api";

const EGRESS_TIMEOUT_MS = 30_000;

interface ProfileEgressBadgeProps {
  profile: Profile;
  hidden?: boolean;
}

export function ProfileEgressBadge({
  profile,
  hidden = false,
}: ProfileEgressBadgeProps) {
  const isRunning = profile.status === "running";
  const [result, setResult] = useState<ProfileEgressResult | null>(null);
  const [loading, setLoading] = useState(isRunning);
  const requestSeq = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const load = useCallback(
    async (refresh: boolean) => {
      if (!isRunning) return;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const seq = ++requestSeq.current;
      let timedOut = false;
      const timer = window.setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, EGRESS_TIMEOUT_MS);
      setLoading(true);
      try {
        const next = await api.getProfileEgress(
          profile.id,
          refresh,
          controller.signal,
        );
        if (seq !== requestSeq.current) return;
        setResult(next);
      } catch (err) {
        if (seq !== requestSeq.current) return;
        setResult({
          ok: false,
          error: timedOut
            ? "Kernel egress probe timed out"
            : err instanceof Error
              ? err.message
              : "Failed to resolve kernel exit IP",
          checked_at: new Date().toISOString(),
          cached: false,
        });
      } finally {
        window.clearTimeout(timer);
        if (seq === requestSeq.current) setLoading(false);
      }
    },
    [profile.id, isRunning],
  );

  useEffect(() => {
    if (!isRunning) {
      requestSeq.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      setResult(null);
      setLoading(false);
      return;
    }
    setResult(null);
    void load(false);
    return () => {
      requestSeq.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [isRunning, load]);

  if (!isRunning) {
    return (
      <span
        className={`items-center gap-1.5 rounded-md border border-border bg-surface-2 px-2 py-1 text-xs text-gray-500 ${
          hidden ? "hidden" : "flex"
        }`}
        title="Start the profile to verify its real kernel exit IP."
      >
        <Globe className="h-3.5 w-3.5 shrink-0 text-gray-600" />
        <span>—</span>
      </span>
    );
  }

  const ip = result?.ok ? result.ip : null;
  const location = result?.ok ? result.country : null;
  const label = ip ? (location ? `${location} · ${ip}` : ip) : null;
  const waiting = loading || result === null;
  const timedOut =
    result?.ok === false && result.error === "Kernel egress probe timed out";
  const title =
    result?.ok && ip
      ? [
          `Exit IP ${ip} (verified through the running kernel)`,
          [result.city, result.country].filter(Boolean).join(", ") || null,
          result.timezone ? `Timezone: ${result.timezone}` : null,
          result.latency_ms != null ? `Latency: ${result.latency_ms} ms` : null,
          result.checked_at
            ? `Checked: ${new Date(result.checked_at).toLocaleTimeString()}`
            : null,
          result.cached ? "cached" : null,
        ]
          .filter(Boolean)
          .join(" · ")
      : result?.error ??
        (waiting
          ? "Resolving kernel exit IP..."
          : "Kernel exit IP unavailable");

  return (
    <button
      type="button"
      onClick={() => void load(true)}
      disabled={loading}
      aria-label={
        label ? `Refresh kernel exit IP (${label})` : "Refresh kernel exit IP"
      }
      title={title}
      className={`items-center gap-1.5 rounded-md border border-border bg-surface-2 px-2 py-1 text-xs text-gray-500 transition-colors hover:border-gray-600 hover:text-gray-300 disabled:cursor-default ${
        hidden ? "hidden" : "flex"
      }`}
    >
      <Globe
        className={`h-3.5 w-3.5 shrink-0 text-gray-600 ${
          loading ? "animate-spin" : ""
        }`}
      />
      {label ? (
        <span className="font-mono text-gray-200">{label}</span>
      ) : (
        <span className={waiting ? "text-gray-500" : "text-amber-400"}>
          {waiting ? "Checking..." : timedOut ? "Timed out" : "Unavailable"}
        </span>
      )}
    </button>
  );
}

import { useCallback, useEffect, useState } from "react";
import {
  FileText,
  Loader2,
  Network,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Square,
  Trash2,
  X,
} from "lucide-react";
import {
  api,
  type ProxyNode,
  type SingboxConfig,
  type SingboxConfigCreate,
  type SingboxConfigUpdate,
  type SingboxStatus,
} from "../lib/api";

interface ProxiesPageProps {
  onChanged?: () => void;
}

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

function outboundSummary(config: Record<string, unknown>): string {
  const outbounds = Array.isArray(config.outbounds) ? config.outbounds : [];
  const first = outbounds.find(
    (item): item is Record<string, unknown> =>
      typeof item === "object" && item !== null && !Array.isArray(item),
  );
  if (!first) return "";
  const type = typeof first.type === "string" ? first.type : "";
  const server = typeof first.server === "string" ? first.server : "";
  const port =
    typeof first.server_port === "number" || typeof first.server_port === "string"
      ? String(first.server_port)
      : "";
  const endpoint = server ? (port ? `${server}:${port}` : server) : "";
  return [type, endpoint].filter(Boolean).join(" · ");
}

function formatStartedAt(value: string | null): string {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

export function ProxiesPage({ onChanged }: ProxiesPageProps) {
  const [configs, setConfigs] = useState<SingboxConfig[]>([]);
  const [status, setStatus] = useState<SingboxStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [editor, setEditor] = useState<{
    mode: "create" | "edit";
    config: SingboxConfig | null;
  } | null>(null);
  const [logsFor, setLogsFor] = useState<SingboxConfig | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [list, st] = await Promise.all([
        api.listSingboxConfigs(),
        api.getSingboxStatus(),
      ]);
      setConfigs(list);
      setStatus(st);
      setError(null);
    } catch (err) {
      setError(errorMessage(err, "Failed to load sing-box configs"));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const runAction = async (
    config: SingboxConfig,
    action: "start" | "stop" | "restart" | "delete",
  ) => {
    if (
      action === "delete" &&
      !confirm(`Delete sing-box config "${config.name}"?`)
    ) {
      return;
    }
    setError(null);
    setBusyId(config.id);
    try {
      if (action === "start") await api.startSingboxConfig(config.id);
      else if (action === "stop") await api.stopSingboxConfig(config.id);
      else if (action === "restart") await api.restartSingboxConfig(config.id);
      else await api.deleteSingboxConfig(config.id);
      await refresh();
      onChanged?.();
    } catch (err) {
      setError(errorMessage(err, `Failed to ${action} sing-box config`));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="mx-auto max-w-5xl space-y-5 p-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="flex items-center gap-2 text-lg font-semibold">
            <Network className="h-4.5 w-4.5 text-accent" />
            sing-box proxies
          </h1>
          <p className="mt-1 text-sm text-gray-500">
            One sing-box process per config. Profiles associate with a config and
            launch through its local mixed proxy port.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void refresh()}
            disabled={loading}
            className="btn-secondary flex items-center gap-1.5 text-xs"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </button>
          <button
            type="button"
            onClick={() => setEditor({ mode: "create", config: null })}
            className="btn-primary flex items-center gap-1.5"
          >
            <Plus className="h-3.5 w-3.5" />
            New config
          </button>
        </div>
      </div>

      {status && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-gray-500">
          <span>
            {status.running_count} running / {status.configs_total} config
            {status.configs_total === 1 ? "" : "s"}
          </span>
          {status.binary_available ? (
            <span className="text-gray-500">
              binary: <code className="text-gray-400">{status.binary_path}</code>
            </span>
          ) : (
            <span className="text-amber-300">sing-box binary not available</span>
          )}
        </div>
      )}

      {status && !status.binary_available && (
        <div className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-300">
          sing-box is not installed or not on PATH. Install it or set{" "}
          <code>SINGBOX_BINARY</code>; configs can still be edited, but instances
          cannot start.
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
          Loading sing-box configs...
        </div>
      ) : configs.length === 0 ? (
        <div className="rounded-lg border border-border bg-surface-1 px-6 py-12 text-center">
          <p className="text-sm text-gray-300">No sing-box configs yet</p>
          <p className="mt-1 text-xs text-gray-500">
            Create a config with a VLESS outbound, then assign it to profiles in
            their Network settings.
          </p>
          <button
            type="button"
            onClick={() => setEditor({ mode: "create", config: null })}
            className="btn-primary mt-4"
          >
            New config
          </button>
        </div>
      ) : (
        <div className="space-y-3">
          {configs.map((config) => {
            const running = config.status === "running";
            const busy = busyId === config.id;
            const summary = outboundSummary(config.config);
            return (
              <div
                key={config.id}
                className="rounded-lg border border-border bg-surface-1 p-4"
              >
                <div className="flex items-start justify-between gap-4">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="truncate text-sm font-medium text-gray-100">
                        {config.name}
                      </h2>
                      <span
                        className={`inline-flex items-center rounded-full border px-1.5 py-0.5 text-[11px] ${
                          running
                            ? "border-emerald-500/30 bg-emerald-500/15 text-emerald-400"
                            : "border-border bg-surface-3 text-gray-400"
                        }`}
                      >
                        {running ? "Running" : "Stopped"}
                      </span>
                      {config.auto_start && (
                        <span className="inline-flex items-center rounded-full border border-accent/30 bg-accent/15 px-1.5 py-0.5 text-[11px] text-accent">
                          Auto-start
                        </span>
                      )}
                    </div>
                    <p className="mt-1 text-xs text-gray-500">
                      Local mixed inbound{" "}
                      <code className="text-gray-400">
                        127.0.0.1:{config.local_port}
                      </code>
                      {running && config.pid != null && <> · PID {config.pid}</>}
                      {running && config.started_at && (
                        <> · started {formatStartedAt(config.started_at)}</>
                      )}
                    </p>
                    {summary && (
                      <p className="mt-1 text-xs text-gray-500">
                        First outbound: <span className="text-gray-400">{summary}</span>
                      </p>
                    )}
                    {config.last_error && (
                      <p className="mt-2 break-words text-xs text-red-400">
                        {config.last_error}
                      </p>
                    )}
                  </div>

                  <div className="flex flex-shrink-0 flex-wrap items-center justify-end gap-1.5">
                    {running ? (
                      <>
                        <button
                          type="button"
                          onClick={() => void runAction(config, "stop")}
                          disabled={busy}
                          className="btn-secondary flex items-center gap-1 text-xs"
                        >
                          {busy ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <Square className="h-3 w-3" />
                          )}
                          Stop
                        </button>
                        <button
                          type="button"
                          onClick={() => void runAction(config, "restart")}
                          disabled={busy || !status?.binary_available}
                          className="btn-secondary flex items-center gap-1 text-xs"
                        >
                          <RefreshCw className="h-3 w-3" />
                          Restart
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void runAction(config, "start")}
                        disabled={busy || !status?.binary_available}
                        className="btn-secondary flex items-center gap-1 text-xs"
                      >
                        {busy ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <Play className="h-3 w-3" />
                        )}
                        Start
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setLogsFor(config)}
                      className="btn-secondary flex items-center gap-1 text-xs"
                    >
                      <FileText className="h-3 w-3" />
                      Logs
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditor({ mode: "edit", config })}
                      disabled={running || busy}
                      title={
                        running
                          ? "Stop the instance before editing config or port"
                          : "Edit config"
                      }
                      className="btn-secondary flex items-center gap-1 text-xs disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <Pencil className="h-3 w-3" />
                      Edit
                    </button>
                    <button
                      type="button"
                      onClick={() => void runAction(config, "delete")}
                      disabled={busy}
                      title="Delete config"
                      className="btn-danger flex items-center gap-1 text-xs"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {editor && (
        <ConfigEditor
          key={editor.config?.id ?? "new"}
          mode={editor.mode}
          initial={editor.config}
          onClose={() => setEditor(null)}
          onSaved={async () => {
            setEditor(null);
            await refresh();
            onChanged?.();
          }}
        />
      )}

      {logsFor && (
        <LogsModal config={logsFor} onClose={() => setLogsFor(null)} />
      )}
    </div>
  );
}

interface ConfigEditorProps {
  mode: "create" | "edit";
  initial: SingboxConfig | null;
  onClose: () => void;
  onSaved: () => void | Promise<void>;
}

function ConfigEditor({
  mode,
  initial,
  onClose,
  onSaved,
}: ConfigEditorProps) {
  const [name, setName] = useState(initial?.name ?? "");
  const [localPort, setLocalPort] = useState(
    initial ? String(initial.local_port) : "",
  );
  const [autoStart, setAutoStart] = useState(initial?.auto_start ?? false);
  const [urlInput, setUrlInput] = useState(initial?.url ?? "");
  const [preview, setPreview] = useState<ProxyNode | null>(null);
  const [parsing, setParsing] = useState(false);
  const [parseError, setParseError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const handleParse = async () => {
    setParseError(null);
    setPreview(null);
    if (!urlInput.trim()) {
      setParseError("Proxy URL is required");
      return;
    }
    setParsing(true);
    try {
      setPreview(await api.parseSingboxProxyUrl(urlInput.trim()));
    } catch (err) {
      setParseError(errorMessage(err, "Failed to parse proxy URL"));
    } finally {
      setParsing(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError("Name is required");
      return;
    }
    if (mode === "edit" && !localPort.trim()) {
      setError("Local port is required when editing");
      return;
    }
    const url = urlInput.trim();
    if (!url) {
      setError("Proxy URL is required");
      return;
    }

    let port: number | null = null;
    const portText = localPort.trim();
    if (portText) {
      const parsedPort = Number(portText);
      if (
        !Number.isInteger(parsedPort) ||
        parsedPort < 1 ||
        parsedPort > 65535
      ) {
        setError("Local port must be an integer between 1 and 65535");
        return;
      }
      port = parsedPort;
    }

    setSaving(true);
    try {
      if (mode === "create") {
        const payload: SingboxConfigCreate = {
          name: trimmedName,
          url,
          auto_start: autoStart,
        };
        if (port !== null) payload.local_port = port;
        await api.createSingboxConfig(payload);
      } else if (initial) {
        const payload: SingboxConfigUpdate = {
          name: trimmedName,
          url,
          auto_start: autoStart,
        };
        if (port !== null) payload.local_port = port;
        await api.updateSingboxConfig(initial.id, payload);
      }
      await onSaved();
    } catch (err) {
      setError(errorMessage(err, "Failed to save sing-box config"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      onClick={onClose}
    >
      <div
        className="flex max-h-[90vh] w-full max-w-2xl flex-col rounded-lg border border-border bg-surface-1 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <h2 className="text-sm font-semibold">
            {mode === "create" ? "New sing-box config" : "Edit sing-box config"}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="text-gray-500 hover:text-gray-300"
            title="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="sm:col-span-2">
                <label className="label">Name</label>
                <input
                  className="input"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g. VLESS US-1"
                  required
                />
              </div>
              <div>
                <label className="label">Local port</label>
                <input
                  className="input no-spin"
                  type="number"
                  min={1}
                  max={65535}
                  value={localPort}
                  onChange={(e) => setLocalPort(e.target.value)}
                  placeholder={mode === "create" ? "Auto" : undefined}
                />
              </div>
            </div>

            <label className="flex items-center gap-2 text-sm text-gray-300">
              <input
                type="checkbox"
                checked={autoStart}
                onChange={(e) => setAutoStart(e.target.checked)}
                className="rounded border-border bg-surface-2"
              />
              Start automatically when Manager starts
            </label>

            <div>
              <label className="label">Proxy URL</label>
              <textarea
                className="input min-h-[96px] resize-y font-mono text-xs leading-relaxed"
                spellCheck={false}
                value={urlInput}
                onChange={(e) => {
                  setUrlInput(e.target.value);
                  setPreview(null);
                  setParseError(null);
                }}
                placeholder="vless://uuid@server:443?type=ws&security=reality&pbk=... / socks5://user:pass@server:1080 / http://server:8080"
              />
              <div className="mt-2 flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleParse()}
                  disabled={parsing || !urlInput.trim()}
                  className="btn-secondary flex items-center gap-1.5 text-xs disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {parsing && <Loader2 className="h-3 w-3 animate-spin" />}
                  Parse &amp; preview
                </button>
                {parseError && (
                  <span className="text-xs text-red-400">{parseError}</span>
                )}
              </div>
              <p className="mt-1 text-xs text-gray-500">
                Supports <code>vless://</code>, <code>socks5://</code> and{" "}
                <code>http://</code> share URLs. Manager adds the local mixed
                inbound (<code>manager-in</code>) and routes unmatched traffic
                through this proxy.
              </p>
            </div>

            {preview && (
              <div className="grid grid-cols-2 gap-x-4 gap-y-1 rounded-md border border-border px-3 py-2 text-xs">
                <PreviewRow label="Protocol" value={preview.protocol} />
                <PreviewRow label="Server" value={preview.host} />
                <PreviewRow label="Port" value={String(preview.port)} />
                {preview.protocol === "vless" ? (
                  <>
                    <PreviewRow label="UUID" value={preview.uuid} />
                    <PreviewRow
                      label="Transport"
                      value={preview.transport || "tcp"}
                    />
                    <PreviewRow
                      label="Security"
                      value={preview.security || "none"}
                    />
                    {preview.flow && (
                      <PreviewRow label="Flow" value={preview.flow} />
                    )}
                    {preview.server_name && (
                      <PreviewRow label="SNI" value={preview.server_name} />
                    )}
                    {preview.alpn.length > 0 && (
                      <PreviewRow label="ALPN" value={preview.alpn.join(", ")} />
                    )}
                    {preview.public_key && (
                      <PreviewRow label="Public Key" value={preview.public_key} />
                    )}
                    {preview.short_id && (
                      <PreviewRow label="Short ID" value={preview.short_id} />
                    )}
                    {preview.insecure && (
                      <PreviewRow label="Insecure" value="yes" />
                    )}
                  </>
                ) : (
                  <>
                    {preview.username && (
                      <PreviewRow label="Username" value={preview.username} />
                    )}
                    {preview.password && (
                      <PreviewRow label="Password" value="••••••" />
                    )}
                  </>
                )}
              </div>
            )}

            {error && <p className="text-xs text-red-400">{error}</p>}
          </div>

          <div className="flex justify-end gap-2 border-t border-border px-4 py-3">
            <button
              type="button"
              onClick={onClose}
              disabled={saving}
              className="btn-secondary"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="btn-primary flex items-center gap-1.5"
            >
              {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>
                {saving
                  ? "Saving..."
                  : mode === "create"
                    ? "Create"
                    : "Save"}
              </span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function PreviewRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex min-w-0 justify-between gap-2">
      <span className="text-gray-500">{label}</span>
      <span className="truncate font-mono text-gray-300" title={value}>
        {value}
      </span>
    </div>
  );
}

interface LogsModalProps {
  config: SingboxConfig;
  onClose: () => void;
}

function LogsModal({ config, onClose }: LogsModalProps) {
  const [lines, setLines] = useState<string[]>([]);
  const [logPath, setLogPath] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    api
      .getSingboxLogs(config.id, 300)
      .then((res) => {
        if (cancelled) return;
        setLines(res.lines);
        setLogPath(res.log_path);
      })
      .catch((err) => {
        if (!cancelled) setError(errorMessage(err, "Failed to load logs"));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [config.id, tick]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      onClick={onClose}
    >
      <div
        className="flex max-h-[85vh] w-full max-w-3xl flex-col rounded-lg border border-border bg-surface-1 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-3">
          <div className="min-w-0">
            <h2 className="truncate text-sm font-semibold">
              {config.name} logs
            </h2>
            {logPath && (
              <p className="truncate text-[11px] text-gray-500">{logPath}</p>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setTick((v) => v + 1)}
              disabled={loading}
              className="btn-secondary flex items-center gap-1 text-xs"
            >
              <RefreshCw className="h-3 w-3" />
              Refresh
            </button>
            <button
              type="button"
              onClick={onClose}
              className="text-gray-500 hover:text-gray-300"
              title="Close"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-auto bg-surface-0 p-4">
          {loading ? (
            <div className="flex items-center justify-center py-8 text-xs text-gray-500">
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              Loading logs...
            </div>
          ) : error ? (
            <p className="text-xs text-red-400">{error}</p>
          ) : lines.length === 0 ? (
            <p className="text-xs text-gray-500">No logs yet.</p>
          ) : (
            <pre
              className="whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-gray-300"
              data-testid="singbox-logs"
            >
              {lines.join("\n")}
            </pre>
          )}
        </div>
      </div>
    </div>
  );
}

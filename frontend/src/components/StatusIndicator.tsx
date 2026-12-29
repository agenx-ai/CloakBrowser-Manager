interface StatusIndicatorProps {
  status: "running" | "stopped" | "starting";
  size?: "sm" | "md";
}

export function StatusIndicator({ status, size = "sm" }: StatusIndicatorProps) {
  const sizeClass = size === "sm" ? "h-2 w-2" : "h-2.5 w-2.5";
  const isRunning = status === "running";
  const isStarting = status === "starting";
  const color = isRunning
    ? "bg-emerald-400"
    : isStarting
      ? "bg-amber-400"
      : "bg-gray-500";

  return (
    <span className="relative inline-flex" title={status}>
      {isRunning && (
        <span
          className={`absolute inline-flex ${sizeClass} rounded-full ${color} opacity-75 animate-ping`}
        />
      )}
      <span
        className={`relative inline-flex ${sizeClass} rounded-full ${color} ${
          isStarting ? "animate-pulse" : ""
        }`}
      />
    </span>
  );
}

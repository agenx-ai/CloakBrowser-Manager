import { Plus, Search, Monitor } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  DndContext,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  arrayMove,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { KernelInfo, Profile, SingboxConfig } from "../lib/api";
import { StatusIndicator } from "./StatusIndicator";

interface ProfileListProps {
  profiles: Profile[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onNew: () => void;
  onReorder: (orderedIds: string[]) => void;
  singboxConfigs?: SingboxConfig[];
  kernels?: KernelInfo[];
}

interface RowProps {
  profile: Profile;
  selected: boolean;
  draggable: boolean;
  onSelect: (id: string) => void;
  singboxConfigs: SingboxConfig[];
  kernels: KernelInfo[];
}

function getProfileSearchText(profile: Profile): string {
  return [profile.name, profile.proxy, profile.notes]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

interface TagFilter {
  tag: string;
  color: string | null;
  count: number;
}

type FilterMode = "all" | "ungrouped" | "tags";

function getTagFilters(profiles: Profile[]): TagFilter[] {
  const tags = new Map<string, TagFilter>();

  profiles.forEach((profile) => {
    profile.tags.forEach((tag) => {
      const current = tags.get(tag.tag);
      if (current) {
        current.count += 1;
        current.color = current.color ?? tag.color;
        return;
      }
      tags.set(tag.tag, { tag: tag.tag, color: tag.color, count: 1 });
    });
  });

  return Array.from(tags.values()).sort((a, b) =>
    a.tag.localeCompare(b.tag, undefined, { numeric: true, sensitivity: "base" }),
  );
}

function filterButtonClass(active: boolean): string {
  return [
    "shrink-0 rounded-full border px-2 py-1 text-[11px] font-medium transition-colors",
    "focus:outline-none focus:ring-1 focus:ring-accent/50",
    active
      ? "border-accent bg-accent text-white"
      : "border-border bg-surface-2 text-gray-400 hover:bg-surface-3 hover:text-gray-200",
  ].join(" ");
}

function formatProxyLabel(profile: Profile, singboxConfigs: SingboxConfig[]): string {
  if (profile.singbox_config_id) {
    const config = singboxConfigs.find((item) => item.id === profile.singbox_config_id);
    return config?.name || "sing-box";
  }
  if (!profile.proxy) return "Direct";
  try {
    return new URL(profile.proxy).host || profile.proxy;
  } catch {
    return (
      profile.proxy
        .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
        .replace(/^[^@/]+@/, "")
        .split(/[/?#]/)[0] || "Proxy"
    );
  }
}

function SortableProfileRow({
  profile,
  selected,
  draggable,
  onSelect,
  singboxConfigs,
  kernels,
}: RowProps) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } =
    useSortable({ id: profile.id, disabled: !draggable });

  const activeKernel = kernels.find((kernel) => kernel.active)?.version;
  const timezone = profile.timezone || "TZ auto";
  const locale = profile.locale || "Locale auto";
  const kernelLabel = profile.browser_version || activeKernel || "Kernel auto";
  const proxyLabel = formatProxyLabel(profile, singboxConfigs);
  const meta = [timezone, locale, kernelLabel, proxyLabel].join(" · ");
  const title = [
    `Timezone: ${profile.timezone || "Auto"}`,
    `Locale: ${profile.locale || "Auto"}`,
    `Kernel: ${
      profile.browser_version
        ? `${profile.browser_version} (pinned)`
        : activeKernel
          ? `${activeKernel} (active)`
          : "Auto"
    }`,
    `Proxy: ${proxyLabel}`,
    profile.tags.length > 0 ? `Tags: ${profile.tags.map((tag) => tag.tag).join(", ")}` : null,
    profile.notes ? `Notes: ${profile.notes}` : null,
  ]
    .filter(Boolean)
    .join("\n");
  const visibleTags = profile.tags.slice(0, 3);

  return (
    <button
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      onClick={() => onSelect(profile.id)}
      {...attributes}
      {...listeners}
      title={title}
      className={`w-full text-left px-3 py-1.5 rounded-md mb-1 transition-colors ${
        draggable ? "cursor-grab active:cursor-grabbing" : ""
      } ${isDragging ? "opacity-50" : ""} ${
        selected
          ? "bg-surface-3 border border-border-hover"
          : "hover:bg-surface-2 border border-transparent"
      }`}
    >
      <div className="flex items-center gap-2">
        <StatusIndicator status={profile.status} />
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{profile.name}</span>
        {visibleTags.length > 0 && (
          <span className="ml-auto flex shrink-0 items-center gap-1">
            {visibleTags.map((t) => (
              <span
                key={t.tag}
                title={t.tag}
                className="h-2 w-2 rounded-full bg-gray-500"
                style={t.color ? { backgroundColor: t.color } : undefined}
              />
            ))}
            {profile.tags.length > visibleTags.length && (
              <span className="text-[10px] leading-none text-gray-500">
                +{profile.tags.length - visibleTags.length}
              </span>
            )}
          </span>
        )}
      </div>
      <div className="mt-0.5 truncate pl-4 text-[11px] leading-4 text-gray-500">{meta}</div>
    </button>
  );
}

export function ProfileList({
  profiles,
  selectedId,
  onSelect,
  onNew,
  onReorder,
  singboxConfigs = [],
  kernels = [],
}: ProfileListProps) {
  const [search, setSearch] = useState("");
  const [filterMode, setFilterMode] = useState<FilterMode>("all");
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const normalizedSearch = search.trim().toLowerCase();
  const tagFilters = useMemo(() => getTagFilters(profiles), [profiles]);
  const selectedTagSet = useMemo(() => new Set(selectedTags), [selectedTags]);
  const ungroupedCount = useMemo(
    () => profiles.filter((profile) => profile.tags.length === 0).length,
    [profiles],
  );

  useEffect(() => {
    const availableTags = new Set(tagFilters.map((tag) => tag.tag));
    setSelectedTags((current) => {
      const next = current.filter((tag) => availableTags.has(tag));
      return next.length === current.length ? current : next;
    });
  }, [tagFilters]);

  useEffect(() => {
    if (filterMode === "tags" && selectedTags.length === 0) {
      setFilterMode("all");
    }
  }, [filterMode, selectedTags.length]);

  const selectAll = () => {
    setFilterMode("all");
    setSelectedTags([]);
  };

  const selectUngrouped = () => {
    setFilterMode("ungrouped");
    setSelectedTags([]);
  };

  const toggleTagFilter = (tag: string) => {
    const nextTags = selectedTagSet.has(tag)
      ? selectedTags.filter((selected) => selected !== tag)
      : [...selectedTags, tag];
    setSelectedTags(nextTags);
    setFilterMode(nextTags.length === 0 ? "all" : "tags");
  };

  const filtered = profiles.filter((profile) => {
    const matchesSearch = getProfileSearchText(profile).includes(normalizedSearch);
    const matchesTag = (() => {
      if (filterMode === "all") return true;
      if (filterMode === "ungrouped") return profile.tags.length === 0;
      if (selectedTags.length === 0) return true;

      const profileTags = new Set(profile.tags.map((tag) => tag.tag));
      return selectedTags.every((tag) => profileTags.has(tag));
    })();
    return matchesSearch && matchesTag;
  });

  const runningCount = profiles.filter((p) => p.status === "running").length;

  // Reordering is disabled while any filter is active because dragging within
  // a filtered subset is ambiguous. All + empty search preserves list order.
  const dragEnabled = normalizedSearch === "" && filterMode === "all";

  // A small activation distance so a plain click still selects (no accidental drag).
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
  );

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const ids = profiles.map((p) => p.id);
    const from = ids.indexOf(String(active.id));
    const to = ids.indexOf(String(over.id));
    if (from === -1 || to === -1) return;
    onReorder(arrayMove(ids, from, to));
  };

  return (
    <div className="flex flex-col h-full">
      {/* Header */}
      <div className="p-4 border-b border-border">
        <div className="flex items-center gap-2 mb-3">
          <Monitor className="h-4 w-4 text-accent" />
          <h1 className="text-sm font-semibold tracking-tight">CloakBrowser Manager</h1>
        </div>
        {runningCount > 0 && (
          <div className="text-xs text-gray-500 mb-3">
            {runningCount} running
          </div>
        )}
        {/* Search */}
        <div className="relative">
          <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-gray-500" />
          <input
            type="text"
            placeholder="Search profiles..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="input pl-8 py-1.5 text-xs"
          />
        </div>
        {profiles.length > 0 && (
          <div
            role="group"
            aria-label="Profile tag filters"
            className="-mx-1 mt-3 flex flex-wrap gap-1 px-1 pb-1"
          >
            <button
              type="button"
              aria-label={`All ${profiles.length}`}
              aria-pressed={filterMode === "all"}
              onClick={selectAll}
              className={filterButtonClass(filterMode === "all")}
            >
              <span>All</span>
              <span className="ml-1 opacity-70">{profiles.length}</span>
            </button>
            <button
              type="button"
              aria-label={`Ungrouped ${ungroupedCount}`}
              aria-pressed={filterMode === "ungrouped"}
              onClick={selectUngrouped}
              className={filterButtonClass(filterMode === "ungrouped")}
            >
              <span>Ungrouped</span>
              <span className="ml-1 opacity-70">{ungroupedCount}</span>
            </button>
            {tagFilters.map((tag) => (
              <button
                key={tag.tag}
                type="button"
                aria-label={`${tag.tag} ${tag.count}`}
                aria-pressed={filterMode === "tags" && selectedTagSet.has(tag.tag)}
                onClick={() => toggleTagFilter(tag.tag)}
                className={filterButtonClass(filterMode === "tags" && selectedTagSet.has(tag.tag))}
                title={tag.tag}
              >
                <span>{tag.tag}</span>
                <span className="ml-1 opacity-70">{tag.count}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Profile list */}
      <div className="flex-1 overflow-y-auto p-2">
        {filtered.length === 0 && (
          <div className="text-center text-gray-500 text-xs py-8">
            {profiles.length === 0 ? "No profiles yet" : "No matches"}
          </div>
        )}
        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
          <SortableContext items={filtered.map((p) => p.id)} strategy={verticalListSortingStrategy}>
            {filtered.map((profile) => (
              <SortableProfileRow
                key={profile.id}
                profile={profile}
                selected={selectedId === profile.id}
                draggable={dragEnabled}
                onSelect={onSelect}
                singboxConfigs={singboxConfigs}
                kernels={kernels}
              />
            ))}
          </SortableContext>
        </DndContext>
      </div>

      {/* New profile button */}
      <div className="p-3 border-t border-border">
        <button onClick={onNew} className="btn-secondary w-full flex items-center justify-center gap-1.5">
          <Plus className="h-3.5 w-3.5" />
          <span>New Profile</span>
        </button>
      </div>
    </div>
  );
}

import React from 'react';
import {
  Search,
  Download,
  X,
  CheckSquare,
  Square,
  PanelRight,
  Plus,
  Grid,
  Trash2,
} from 'lucide-react';
import { FormatFilter, MatteMode, SourceArchive } from '../types/txb';
import { formatBytes } from '../lib/parsers';

interface WorkspaceToolbarProps {
  archives: SourceArchive[];
  activeArchiveId: string;
  onSelectArchive: (id: string) => void;
  onRemoveArchive: (id: string) => void;
  onAddFiles: () => void;
  formatFilter: FormatFilter;
  onChangeFormatFilter: (filter: FormatFilter) => void;
  searchQuery: string;
  onChangeSearch: (q: string) => void;
  matteMode: MatteMode;
  onChangeMatte: (mode: MatteMode) => void;
  includeManifest: boolean;
  onToggleManifest: () => void;
  totalVisible: number;
  selectedCount: number;
  onSelectAll: () => void;
  onClearSelection: () => void;
  onRemoveSelected: () => void;
  onDownloadZip: () => void;
  isExporting: boolean;
  inspectorOpen: boolean;
  onToggleInspector: () => void;
}

const FILTER_OPTIONS: { id: FormatFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'dds', label: 'DDS / DXT' },
  { id: 'tim2', label: 'PS2 TIM2' },
  { id: 'psp', label: 'PSP' },
  { id: 'other', label: 'Embedded / Raw' },
];

const MATTE_CYCLE: { id: MatteMode; label: string }[] = [
  { id: 'checker', label: 'Checker' },
  { id: 'dark', label: 'Dark' },
  { id: 'light', label: 'Light' },
  { id: 'magenta', label: 'Magenta' },
];

export const WorkspaceToolbar: React.FC<WorkspaceToolbarProps> = ({
  archives,
  activeArchiveId,
  onSelectArchive,
  onRemoveArchive,
  onAddFiles,
  formatFilter,
  onChangeFormatFilter,
  searchQuery,
  onChangeSearch,
  matteMode,
  onChangeMatte,
  includeManifest,
  onToggleManifest,
  totalVisible,
  selectedCount,
  onSelectAll,
  onClearSelection,
  onRemoveSelected,
  onDownloadZip,
  isExporting,
  inspectorOpen,
  onToggleInspector,
}) => {
  const allSelected = totalVisible > 0 && selectedCount >= totalVisible;

  const cycleMatte = () => {
    const idx = MATTE_CYCLE.findIndex((m) => m.id === matteMode);
    const next = MATTE_CYCLE[(idx + 1) % MATTE_CYCLE.length];
    onChangeMatte(next.id);
  };

  const activeMatteLabel = MATTE_CYCLE.find((m) => m.id === matteMode)?.label ?? 'Checker';

  return (
    <div className="bg-panel border-b border-line shrink-0">
      {/* Row 1: Loaded Archive Tabs */}
      <div className="flex items-center justify-between gap-4 border-b border-line px-4 lg:px-6 overflow-x-auto">
        <div className="flex items-center gap-0 min-w-0">
          <button
            type="button"
            onClick={() => onSelectArchive('all')}
            className={`px-3 py-2.5 text-xs font-medium border-b-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              activeArchiveId === 'all'
                ? 'border-accent text-ink bg-surface'
                : 'border-transparent text-ink-muted hover:text-ink hover:bg-surface/60'
            }`}
          >
            All Archives ({archives.length})
          </button>

          {archives.map((arch) => {
            const active = activeArchiveId === arch.id;
            return (
              <div
                key={arch.id}
                className={`flex items-center border-b-2 transition-colors shrink-0 ${
                  active
                    ? 'border-accent text-ink bg-surface'
                    : 'border-transparent text-ink-muted hover:text-ink hover:bg-surface/60'
                }`}
              >
                <button
                  type="button"
                  onClick={() => onSelectArchive(arch.id)}
                  className="pl-3 pr-1.5 py-2.5 text-xs font-mono whitespace-nowrap cursor-pointer"
                  title={`${arch.name} · ${formatBytes(arch.byteLength)} · ${arch.detectedSummary}`}
                >
                  <span className="max-w-[180px] inline-block truncate align-bottom">
                    {arch.name}
                  </span>
                  <span className="ml-1.5 text-ink-dim tabular-nums">
                    {arch.textureCount}
                  </span>
                </button>
                <button
                  type="button"
                  aria-label={`Close ${arch.name}`}
                  onClick={() => onRemoveArchive(arch.id)}
                  className="pr-2.5 pl-1 py-2.5 text-ink-dim hover:text-ink transition-colors cursor-pointer"
                >
                  <X className="w-3 h-3" aria-hidden="true" />
                </button>
              </div>
            );
          })}
        </div>

        <button
          type="button"
          onClick={onAddFiles}
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-ink-muted hover:text-ink border border-line hover:border-line-strong bg-canvas transition-colors whitespace-nowrap shrink-0 cursor-pointer my-1.5"
        >
          <Plus className="w-3.5 h-3.5" aria-hidden="true" />
          Add File
        </button>
      </div>

      {/* Row 2: Filters, Search, Selection, Export */}
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 lg:px-6 py-2.5">
        <div className="flex flex-wrap items-center gap-3 min-w-0">
          {/* Format filter segmented buttons */}
          <div className="flex items-center border border-line bg-canvas">
            {FILTER_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => onChangeFormatFilter(opt.id)}
                className={`px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  formatFilter === opt.id
                    ? 'bg-surface-hover text-ink'
                    : 'text-ink-muted hover:text-ink'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {/* Search input */}
          <div className="relative flex items-center">
            <Search
              className="w-3.5 h-3.5 text-ink-dim absolute left-2.5 pointer-events-none"
              aria-hidden="true"
            />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => onChangeSearch(e.target.value)}
              placeholder="Filter name or format..."
              className="w-44 lg:w-52 pl-8 pr-2.5 py-1.5 text-xs font-mono bg-canvas border border-line text-ink placeholder:text-ink-dim focus:outline-none focus:border-accent"
            />
          </div>

          {/* Matte background cycler */}
          <button
            type="button"
            onClick={cycleMatte}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-ink-muted hover:text-ink border border-line bg-canvas hover:border-line-strong transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            title="Switch transparency preview background"
          >
            <Grid className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Bg: {activeMatteLabel}</span>
          </button>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {/* Select all / clear */}
          <button
            type="button"
            onClick={allSelected ? onClearSelection : onSelectAll}
            disabled={totalVisible === 0}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-ink-muted hover:text-ink border border-line bg-canvas hover:border-line-strong transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {allSelected ? (
              <CheckSquare className="w-3.5 h-3.5 text-accent" aria-hidden="true" />
            ) : (
              <Square className="w-3.5 h-3.5" aria-hidden="true" />
            )}
            <span className="tabular-nums">
              {selectedCount > 0 ? `${selectedCount} Selected` : 'Select All'}
            </span>
          </button>

          {selectedCount > 0 && (
            <button
              type="button"
              onClick={onRemoveSelected}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-ink-muted hover:text-err border border-line hover:border-err/50 bg-canvas transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              title="Close and remove selected images"
            >
              <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
              <span className="tabular-nums">Remove ({selectedCount})</span>
            </button>
          )}

          {/* Optional manifest toggle */}
          <label className="hidden xl:inline-flex items-center gap-1.5 px-2 py-1.5 text-xs text-ink-muted cursor-pointer whitespace-nowrap shrink-0 select-none">
            <input
              type="checkbox"
              checked={includeManifest}
              onChange={onToggleManifest}
              className="accent-accent w-3.5 h-3.5 cursor-pointer"
            />
            <span>manifest.json</span>
          </label>

          {/* Batch ZIP Export */}
          <button
            type="button"
            onClick={onDownloadZip}
            disabled={isExporting || totalVisible === 0}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white bg-accent hover:bg-accent-hover transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <Download className="w-3.5 h-3.5" aria-hidden="true" />
            <span className="tabular-nums">
              {isExporting
                ? 'Packing ZIP...'
                : selectedCount > 0
                ? `Export ZIP (${selectedCount})`
                : `Export ZIP (${totalVisible})`}
            </span>
          </button>

          {/* Inspector toggle */}
          <button
            type="button"
            onClick={onToggleInspector}
            aria-label="Toggle Inspector Panel"
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              inspectorOpen
                ? 'bg-surface-hover border-line-strong text-ink'
                : 'bg-canvas border-line text-ink-muted hover:text-ink'
            }`}
          >
            <PanelRight className="w-3.5 h-3.5" aria-hidden="true" />
            <span className="hidden md:inline">Inspector</span>
          </button>
        </div>
      </div>
    </div>
  );
};

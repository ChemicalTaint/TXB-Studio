import React from 'react';
import { Download, Check, AlertTriangle } from 'lucide-react';
import { MatteMode, TextureEntry } from '../types/txb';
import { formatHexOffset } from '../lib/parsers';

interface TextureCardProps {
  entry: TextureEntry;
  isSelected: boolean;
  isActive: boolean;
  matteMode: MatteMode;
  pixelated: boolean;
  onSelectToggle: (id: string) => void;
  onInspect: (id: string) => void;
  onDownloadPng: (entry: TextureEntry) => void;
}

function getMatteClass(mode: MatteMode): string {
  switch (mode) {
    case 'dark':
      return 'matte-dark';
    case 'light':
      return 'matte-light';
    case 'magenta':
      return 'matte-magenta';
    default:
      return 'checker-bg';
  }
}

export const TextureCard: React.FC<TextureCardProps> = ({
  entry,
  isSelected,
  isActive,
  matteMode,
  pixelated,
  onSelectToggle,
  onInspect,
  onDownloadPng,
}) => {
  return (
    <article
      className={`group flex flex-col border bg-panel transition-colors ${
        isActive
          ? 'border-accent'
          : isSelected
          ? 'border-line-strong'
          : 'border-line hover:border-line-strong'
      }`}
    >
      {/* Thumbnail Canvas Area */}
      <div
        role="button"
        tabIndex={0}
        onClick={() => onInspect(entry.id)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onInspect(entry.id);
          }
        }}
        className={`relative aspect-square w-full overflow-hidden flex items-center justify-center p-3 cursor-pointer border-b border-line ${getMatteClass(
          matteMode
        )} focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-accent`}
      >
        {entry.previewUrl ? (
          <img
            src={entry.previewUrl}
            alt={entry.name}
            referrerPolicy="no-referrer"
            className={`max-w-full max-h-full object-contain select-none ${
              pixelated ? 'pixelated' : ''
            }`}
          />
        ) : (
          <div className="flex flex-col items-center justify-center text-center p-3">
            <AlertTriangle className="w-5 h-5 text-warn mb-1.5" aria-hidden="true" />
            <span className="text-xs font-mono text-ink-muted">No preview</span>
          </div>
        )}

        {/* Top-left selection toggle */}
        <button
          type="button"
          aria-label={isSelected ? `Deselect ${entry.name}` : `Select ${entry.name}`}
          onClick={(e) => {
            e.stopPropagation();
            onSelectToggle(entry.id);
          }}
          className={`absolute top-2 left-2 w-6 h-6 flex items-center justify-center border transition-colors cursor-pointer ${
            isSelected
              ? 'bg-accent border-accent text-white'
              : 'bg-canvas/85 border-line-strong text-transparent group-hover:text-ink-muted hover:border-accent'
          }`}
        >
          <Check className="w-3.5 h-3.5" aria-hidden="true" />
        </button>

        {/* Bottom-right quick PNG download on hover/active */}
        <button
          type="button"
          aria-label={`Download ${entry.name} as PNG`}
          onClick={(e) => {
            e.stopPropagation();
            onDownloadPng(entry);
          }}
          disabled={!entry.imageData}
          className="absolute bottom-2 right-2 inline-flex items-center gap-1 px-2 py-1 text-xs font-medium bg-canvas/90 border border-line-strong text-ink hover:border-accent hover:text-white opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity cursor-pointer disabled:opacity-30"
        >
          <Download className="w-3 h-3" aria-hidden="true" />
          PNG
        </button>
      </div>

      {/* Unboxed Metadata Footer */}
      <div
        onClick={() => onInspect(entry.id)}
        className="p-3 flex flex-col gap-1 cursor-pointer bg-panel hover:bg-surface transition-colors"
      >
        <div className="flex items-center justify-between gap-2">
          <h3
            className="text-xs font-semibold text-ink font-mono truncate"
            title={entry.name}
          >
            {entry.name}
          </h3>
          <span className="text-[11px] font-mono text-ink-dim tabular-nums shrink-0">
            {formatHexOffset(entry.headerOffset)}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] font-mono text-ink-muted tabular-nums">
          <span>
            {entry.params.width}×{entry.params.height}
          </span>
          <span aria-hidden="true">·</span>
          <span>
            {entry.params.pixelFormat === 'EMBEDDED'
              ? entry.containerType
              : entry.params.pixelFormat}
          </span>
          {entry.params.swizzleMode !== 'none' && (
            <>
              <span aria-hidden="true">·</span>
              <span className="text-accent">
                {entry.params.swizzleMode === 'psp_16x8'
                  ? 'PSP'
                  : entry.params.swizzleMode === 'ps2_psmt8'
                  ? 'PSMT8'
                  : entry.params.swizzleMode === 'ps2_psmt4'
                  ? 'PSMT4'
                  : 'Morton'}
              </span>
            </>
          )}
          {entry.params.clutOrder === 'ps2_csm1' &&
            (entry.params.pixelFormat === 'INDEXED8' ||
              entry.params.pixelFormat === 'INDEXED4') && (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-accent">CSM1</span>
              </>
            )}
          {entry.isModified && (
            <>
              <span aria-hidden="true">·</span>
              <span className="text-warn">Modified</span>
            </>
          )}
          {entry.status === 'fallback' && !entry.isModified && (
            <>
              <span aria-hidden="true">·</span>
              <span className="text-warn">Manual</span>
            </>
          )}
        </div>
      </div>
    </article>
  );
};

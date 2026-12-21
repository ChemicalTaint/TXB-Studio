import React from 'react';
import { FolderOpen } from 'lucide-react';

export type ActiveView = 'extractor' | 'viewer' | 'formats';

interface TopBarProps {
  activeView: ActiveView;
  onChangeView: (view: ActiveView) => void;
  inspectorOpen: boolean;
  hasTextures: boolean;
  onToggleInspector: () => void;
  onOpenFiles: () => void;
}

export const TopBar: React.FC<TopBarProps> = ({
  activeView,
  onChangeView,
  inspectorOpen,
  hasTextures,
  onToggleInspector,
  onOpenFiles,
}) => {
  return (
    <header className="h-14 w-full bg-panel border-b border-line px-5 lg:px-6 flex items-center justify-between gap-8 shrink-0">
      {/* Zone 1: Single text element wordmark */}
      <button
        type="button"
        onClick={() => onChangeView('extractor')}
        className="text-base font-semibold tracking-tight text-ink hover:text-white transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent cursor-pointer"
      >
        TXB Studio
      </button>

      {/* Zone 2: Clean single-line navigation links */}
      <nav className="hidden sm:flex items-center gap-6 text-sm font-medium">
        <button
          type="button"
          onClick={() => onChangeView('extractor')}
          className={`py-1 whitespace-nowrap shrink-0 transition-colors border-b cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent ${
            activeView === 'extractor'
              ? 'text-ink border-accent'
              : 'text-ink-muted border-transparent hover:text-ink'
          }`}
        >
          Extractor
        </button>
        <button
          type="button"
          onClick={() => onChangeView('viewer')}
          className={`py-1 whitespace-nowrap shrink-0 transition-colors border-b cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent ${
            activeView === 'viewer'
              ? 'text-ink border-accent'
              : 'text-ink-muted border-transparent hover:text-ink'
          }`}
        >
          3D Viewer
        </button>
        <button
          type="button"
          onClick={() => onChangeView('formats')}
          className={`py-1 whitespace-nowrap shrink-0 transition-colors border-b cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent ${
            activeView === 'formats'
              ? 'text-ink border-accent'
              : 'text-ink-muted border-transparent hover:text-ink'
          }`}
        >
          Formats
        </button>
        <button
          type="button"
          onClick={() => {
            onChangeView('extractor');
            onToggleInspector();
          }}
          disabled={!hasTextures}
          className={`py-1 whitespace-nowrap shrink-0 transition-colors border-b focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent ${
            !hasTextures
              ? 'text-ink-dim border-transparent cursor-not-allowed'
              : inspectorOpen && activeView === 'extractor'
              ? 'text-ink border-accent cursor-pointer'
              : 'text-ink-muted border-transparent hover:text-ink cursor-pointer'
          }`}
        >
          Inspector
        </button>
      </nav>

      {/* Zone 3: Single primary action */}
      <div className="flex items-center shrink-0">
        <button
          type="button"
          onClick={onOpenFiles}
          className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-accent hover:bg-accent-hover transition-colors whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white"
        >
          <FolderOpen className="w-3.5 h-3.5" aria-hidden="true" />
          Open Files
        </button>
      </div>
    </header>
  );
};

import React, { useState } from 'react';
import { Upload, FileArchive, Layers, Cpu } from 'lucide-react';

export type SampleKey = 'dds' | 'ps2' | 'psp';

interface DropZoneProps {
  onFilesSelected: (files: FileList | File[]) => void;
  onOpenFilePicker: () => void;
  onLoadSample: (sample: SampleKey) => void;
  isProcessing: boolean;
}

export const DropZone: React.FC<DropZoneProps> = ({
  onFilesSelected,
  onOpenFilePicker,
  onLoadSample,
  isProcessing,
}) => {
  const [dragging, setDragging] = useState(false);

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragging(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragging(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragging(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      onFilesSelected(e.dataTransfer.files);
    }
  };

  return (
    <div className="flex-1 w-full max-w-5xl mx-auto px-6 py-12 lg:py-20 flex flex-col justify-center">
      <div className="mb-8 max-w-2xl">
        <h1 className="text-3xl sm:text-4xl font-semibold tracking-tight text-ink leading-tight [text-wrap:balance]">
          Extract game texture archives to lossless PNG
        </h1>
        <p className="mt-3 text-sm sm:text-base text-ink-muted leading-relaxed">
          Drop one or more TXB files to decode DDS, DXT1/3/5, PS2 TIM2 with CSM1 palettes, and PSP 16×8 swizzled textures directly in your browser. Nothing leaves your machine.
        </p>
      </div>

      {/* Primary crisp drop target */}
      <div
        role="button"
        tabIndex={0}
        onClick={onOpenFilePicker}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onOpenFilePicker();
          }
        }}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className={`w-full border border-dashed px-8 py-14 flex flex-col items-center justify-center text-center transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent ${
          dragging
            ? 'border-accent bg-surface-hover'
            : 'border-line-strong bg-panel hover:bg-surface hover:border-ink-dim'
        }`}
      >
        <div className="w-11 h-11 border border-line-strong bg-surface flex items-center justify-center mb-4">
          <Upload className="w-5 h-5 text-accent" aria-hidden="true" />
        </div>
        <p className="text-base font-medium text-ink">
          {isProcessing
            ? 'Scanning binary archive...'
            : dragging
            ? 'Release files to extract textures'
            : 'Drop .txb files here or click to browse'}
        </p>
        <p className="mt-2 text-xs font-mono text-ink-muted">
          .txb · .dat · .mdb · .mdp · .mtb · .tm2 · .dds · .gim · .bin · multiple files supported
        </p>
      </div>

      {/* Built-in sample archives row */}
      <div className="mt-10 pt-8 border-t border-line">
        <div className="flex items-baseline justify-between gap-4 mb-4">
          <h2 className="text-sm font-semibold text-ink">Test with sample archives</h2>
          <span className="text-xs text-ink-dim">
            Generated locally as authentic binary buffers
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-px bg-line border border-line">
          <button
            type="button"
            disabled={isProcessing}
            onClick={() => onLoadSample('dds')}
            className="bg-panel hover:bg-surface p-5 text-left transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-accent group"
          >
            <div className="flex items-center justify-between gap-2 mb-2">
              <span className="text-sm font-semibold text-ink group-hover:text-accent transition-colors">
                DDS / DXT Bundle
              </span>
              <Layers className="w-4 h-4 text-ink-dim group-hover:text-accent transition-colors shrink-0" aria-hidden="true" />
            </div>
            <p className="text-xs text-ink-muted leading-relaxed">
              Two textures packed in one TXB container: a DXT5 alpha emblem and a DXT1 hazard panel.
            </p>
            <p className="mt-3 text-xs font-mono text-ink-dim tabular-nums">
              mech_armor_bundle.txb · 2 textures
            </p>
          </button>

          <button
            type="button"
            disabled={isProcessing}
            onClick={() => onLoadSample('ps2')}
            className="bg-panel hover:bg-surface p-5 text-left transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-accent group"
          >
            <div className="flex items-center justify-between gap-2 mb-2">
              <span className="text-sm font-semibold text-ink group-hover:text-accent transition-colors">
                PS2 TIM2 / CSM1
              </span>
              <FileArchive className="w-4 h-4 text-ink-dim group-hover:text-accent transition-colors shrink-0" aria-hidden="true" />
            </div>
            <p className="text-xs text-ink-muted leading-relaxed">
              8-bit indexed PSMT8 radar sprite using a CSM1-swizzled 256-color CLUT and PS2 7-bit alpha.
            </p>
            <p className="mt-3 text-xs font-mono text-ink-dim tabular-nums">
              ps2_hud_atlas.txb · 64×64
            </p>
          </button>

          <button
            type="button"
            disabled={isProcessing}
            onClick={() => onLoadSample('psp')}
            className="bg-panel hover:bg-surface p-5 text-left transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-accent group"
          >
            <div className="flex items-center justify-between gap-2 mb-2">
              <span className="text-sm font-semibold text-ink group-hover:text-accent transition-colors">
                PSP 16×8 Swizzled
              </span>
              <Cpu className="w-4 h-4 text-ink-dim group-hover:text-accent transition-colors shrink-0" aria-hidden="true" />
            </div>
            <p className="text-xs text-ink-muted leading-relaxed">
              GIM-wrapped RGBA8888 industrial grate rearranged into PlayStation Portable 16×8 byte blocks.
            </p>
            <p className="mt-3 text-xs font-mono text-ink-dim tabular-nums">
              psp_env_swizzled.txb · 64×64
            </p>
          </button>
        </div>
      </div>

      {/* Quiet unboxed capability summary */}
      <div className="mt-8 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-dim font-mono">
        <span>DXT1 / DXT3 / DXT5</span>
        <span aria-hidden="true">·</span>
        <span>PS2 TIM2 &amp; CSM1 CLUT</span>
        <span aria-hidden="true">·</span>
        <span>PSP 16×8 Unswizzle</span>
        <span aria-hidden="true">·</span>
        <span>Xbox Morton</span>
        <span aria-hidden="true">·</span>
        <span>PNG / BMP / TGA Carving</span>
        <span aria-hidden="true">·</span>
        <span>Manual Hex Overrides</span>
      </div>
    </div>
  );
};

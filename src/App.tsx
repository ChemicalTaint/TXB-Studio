import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DecodeParams,
  FormatFilter,
  MatteMode,
  SourceArchive,
  TextureEntry,
  UIPreferences,
} from './types/txb';
import { parseArchiveBuffer } from './lib/parsers';
import {
  decodeTextureToImageData,
  estimatePixelByteLength,
  imageDataToDataUrl,
} from './lib/decoders';
import {
  generateDdsSampleTxb,
  generatePs2Tim2SampleTxb,
  generatePspSwizzledSampleTxb,
} from './lib/samples';
import { downloadTextureAsPng, downloadTexturesAsZip } from './lib/exporter';
import { ActiveView, TopBar } from './components/TopBar';
import { DropZone, SampleKey } from './components/DropZone';
import { WorkspaceToolbar } from './components/WorkspaceToolbar';
import { TextureCard } from './components/TextureCard';
import { InspectorPanel, InspectorTab } from './components/InspectorPanel';
import { FormatsView } from './components/FormatsView';
import { Toast, ToastMessage } from './components/Toast';

const PREFS_KEY = 'txb-studio-prefs-v1';

const DEFAULT_PREFS: UIPreferences = {
  matteMode: 'checker',
  pixelated: true,
  includeManifest: true,
  inspectorOpen: true,
};

function loadPrefs(): UIPreferences {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return DEFAULT_PREFS;
    const parsed = JSON.parse(raw) as Partial<UIPreferences>;
    return {
      matteMode:
        parsed.matteMode === 'dark' ||
        parsed.matteMode === 'light' ||
        parsed.matteMode === 'magenta' ||
        parsed.matteMode === 'checker'
          ? parsed.matteMode
          : 'checker',
      pixelated: typeof parsed.pixelated === 'boolean' ? parsed.pixelated : true,
      includeManifest:
        typeof parsed.includeManifest === 'boolean' ? parsed.includeManifest : true,
      inspectorOpen:
        typeof parsed.inspectorOpen === 'boolean' ? parsed.inspectorOpen : true,
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

export default function App() {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const [prefs, setPrefs] = useState<UIPreferences>(loadPrefs);
  const [activeView, setActiveView] = useState<ActiveView>('extractor');
  const [archives, setArchives] = useState<SourceArchive[]>([]);
  const [textures, setTextures] = useState<TextureEntry[]>([]);
  const [activeArchiveId, setActiveArchiveId] = useState<string>('all');
  const [activeTextureId, setActiveTextureId] = useState<string | null>(null);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('preview');
  const [formatFilter, setFormatFilter] = useState<FormatFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [isProcessing, setIsProcessing] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [windowDragging, setWindowDragging] = useState(false);
  const [toast, setToast] = useState<ToastMessage | null>(null);

  const showToast = useCallback((kind: 'ok' | 'err', text: string) => {
    setToast({ id: Date.now(), kind, text });
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 4000);
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    } catch {
      // Ignore storage quota errors
    }
  }, [prefs]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && activeView === 'formats') {
        setActiveView('extractor');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeView]);

  const ingestBuffers = useCallback(
    async (items: { name: string; buffer: ArrayBuffer; isSample?: boolean }[]) => {
      if (items.length === 0) return;
      setIsProcessing(true);
      setActiveView('extractor');
      try {
        const addedArchives: SourceArchive[] = [];
        const addedTextures: TextureEntry[] = [];
        for (const item of items) {
          const parsed = await parseArchiveBuffer(item.name, item.buffer, item.isSample);
          addedArchives.push(parsed.archive);
          addedTextures.push(...parsed.textures);
        }

        setArchives((prev) => [...prev, ...addedArchives]);
        setTextures((prev) => [...prev, ...addedTextures]);

        const latestArchive = addedArchives[addedArchives.length - 1];
        if (items.length === 1) {
          setActiveArchiveId(latestArchive.id);
        } else {
          setActiveArchiveId('all');
        }

        const firstTex = addedTextures[0];
        if (firstTex) {
          setActiveTextureId(firstTex.id);
          if (firstTex.status === 'fallback') {
            setPrefs((p) => ({ ...p, inspectorOpen: true }));
            setInspectorTab('overrides');
          } else {
            setInspectorTab('preview');
          }
        }

        const fallbackCount = addedTextures.filter((t) => t.status === 'fallback').length;
        if (fallbackCount > 0 && fallbackCount === addedTextures.length) {
          showToast(
            'err',
            `No standard header matched in ${latestArchive.name}. Opened in Manual Overrides.`
          );
        } else {
          showToast(
            'ok',
            `Extracted ${addedTextures.length} texture${
              addedTextures.length === 1 ? '' : 's'
            } from ${addedArchives.length} file${addedArchives.length === 1 ? '' : 's'}.`
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to parse archive.';
        showToast('err', msg);
      } finally {
        setIsProcessing(false);
      }
    },
    [showToast]
  );

  const handleFilesSelected = useCallback(
    async (fileList: FileList | File[]) => {
      const files = Array.from(fileList);
      if (files.length === 0) return;
      const items: { name: string; buffer: ArrayBuffer }[] = [];
      for (const f of files) {
        const buffer = await f.arrayBuffer();
        items.push({ name: f.name, buffer });
      }
      await ingestBuffers(items);
    },
    [ingestBuffers]
  );

  const handleOpenFilePicker = useCallback(() => {
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
      fileInputRef.current.click();
    }
  }, []);

  const handleLoadSample = useCallback(
    async (sample: SampleKey) => {
      const generated =
        sample === 'dds'
          ? generateDdsSampleTxb()
          : sample === 'ps2'
          ? generatePs2Tim2SampleTxb()
          : generatePspSwizzledSampleTxb();
      await ingestBuffers([{ ...generated, isSample: true }]);
    },
    [ingestBuffers]
  );

  const handleRemoveArchive = useCallback(
    (archiveId: string) => {
      setArchives((prev) => prev.filter((a) => a.id !== archiveId));
      setTextures((prev) => {
        const next = prev.filter((t) => t.archiveId !== archiveId);
        if (activeTextureId && prev.some((t) => t.id === activeTextureId && t.archiveId === archiveId)) {
          setActiveTextureId(next[0]?.id ?? null);
        }
        return next;
      });
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const t of textures) {
          if (t.archiveId === archiveId) next.delete(t.id);
        }
        return next;
      });
      if (activeArchiveId === archiveId) {
        setActiveArchiveId('all');
      }
    },
    [activeArchiveId, activeTextureId, textures]
  );

  const handleUpdateParams = useCallback(
    (entryId: string, patch: Partial<DecodeParams>) => {
      setTextures((prev) =>
        prev.map((entry) => {
          if (entry.id !== entryId) return entry;
          const arch = archives.find((a) => a.id === entry.archiveId);
          if (!arch) return entry;

          const merged: DecodeParams = { ...entry.params, ...patch };
          merged.pixelByteLength = estimatePixelByteLength(
            merged.width,
            merged.height,
            merged.pixelFormat
          );
          const { imageData, warning } = decodeTextureToImageData(arch.buffer, merged);
          const previewUrl = imageDataToDataUrl(imageData, 'RGBA');

          return {
            ...entry,
            params: merged,
            isModified: true,
            status: warning ? 'warning' : 'ok',
            statusNote: warning,
            imageData,
            previewUrl,
          };
        })
      );
    },
    [archives]
  );

  const handleResetParams = useCallback(
    (entryId: string) => {
      setTextures((prev) =>
        prev.map((entry) => {
          if (entry.id !== entryId) return entry;
          const arch = archives.find((a) => a.id === entry.archiveId);
          if (!arch) return entry;
          if (entry.autoParams.pixelFormat === 'EMBEDDED') {
            return { ...entry, params: { ...entry.autoParams }, isModified: false };
          }
          const { imageData, warning } = decodeTextureToImageData(arch.buffer, entry.autoParams);
          const previewUrl = imageDataToDataUrl(imageData, 'RGBA');
          return {
            ...entry,
            params: { ...entry.autoParams },
            isModified: false,
            status: warning ? 'warning' : entry.containerType === 'Raw' ? 'fallback' : 'ok',
            statusNote: warning,
            imageData,
            previewUrl,
          };
        })
      );
      showToast('ok', 'Reset decode parameters to auto-detected values.');
    },
    [archives, showToast]
  );

  const visibleTextures = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return textures.filter((t) => {
      if (activeArchiveId !== 'all' && t.archiveId !== activeArchiveId) return false;
      if (
        formatFilter === 'dds' &&
        t.containerType !== 'DDS' &&
        t.containerType !== 'TXB Header' &&
        t.containerType !== 'TXRB' &&
        t.containerType !== 'XPR0'
      ) {
        return false;
      }
      if (formatFilter === 'tim2' && t.containerType !== 'TIM2' && t.containerType !== 'TXBP') {
        return false;
      }
      if (
        formatFilter === 'psp' &&
        t.containerType !== 'PSP GIM' &&
        t.params.swizzleMode !== 'psp_16x8'
      ) {
        return false;
      }
      if (
        formatFilter === 'other' &&
        t.containerType !== 'Embedded Image' &&
        t.containerType !== 'Raw'
      ) {
        return false;
      }
      if (q) {
        const hay = `${t.name} ${t.archiveName} ${t.containerType} ${t.params.pixelFormat}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [textures, activeArchiveId, formatFilter, searchQuery]);

  const activeTexture = useMemo(
    () => textures.find((t) => t.id === activeTextureId) ?? null,
    [textures, activeTextureId]
  );

  const activeArchive = useMemo(
    () => (activeTexture ? archives.find((a) => a.id === activeTexture.archiveId) ?? null : null),
    [archives, activeTexture]
  );

  const handleToggleSelect = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const handleSelectAll = useCallback(() => {
    setSelectedIds(new Set(visibleTextures.map((t) => t.id)));
  }, [visibleTextures]);

  const handleClearSelection = useCallback(() => {
    setSelectedIds(new Set());
  }, []);

  const handleRemoveSelected = useCallback(() => {
    const toRemove = new Set(
      visibleTextures.filter((t) => selectedIds.has(t.id)).map((t) => t.id)
    );
    if (toRemove.size === 0) return;

    const remainingTextures = textures.filter((t) => !toRemove.has(t.id));
    const remainingCounts = new Map<string, number>();
    for (const t of remainingTextures) {
      remainingCounts.set(t.archiveId, (remainingCounts.get(t.archiveId) ?? 0) + 1);
    }
    const remainingArchives = archives
      .filter((a) => (remainingCounts.get(a.id) ?? 0) > 0)
      .map((a) => ({ ...a, textureCount: remainingCounts.get(a.id) ?? 0 }));

    setTextures(remainingTextures);
    setArchives(remainingArchives);
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const id of toRemove) next.delete(id);
      return next;
    });
    if (activeTextureId && toRemove.has(activeTextureId)) {
      setActiveTextureId(remainingTextures[0]?.id ?? null);
    }
    if (
      activeArchiveId !== 'all' &&
      !remainingArchives.some((a) => a.id === activeArchiveId)
    ) {
      setActiveArchiveId('all');
    }

    showToast(
      'ok',
      `Removed ${toRemove.size} selected image${toRemove.size === 1 ? '' : 's'}.`
    );
  }, [activeArchiveId, activeTextureId, archives, selectedIds, showToast, textures, visibleTextures]);

  const handleDownloadPng = useCallback(
    async (entry: TextureEntry) => {
      try {
        await downloadTextureAsPng(entry);
        showToast('ok', `Saved ${entry.name}.png`);
      } catch (err) {
        showToast('err', err instanceof Error ? err.message : 'Failed to export PNG.');
      }
    },
    [showToast]
  );

  const handleDownloadZip = useCallback(async () => {
    const targets =
      selectedIds.size > 0
        ? textures.filter((t) => selectedIds.has(t.id))
        : visibleTextures;
    if (targets.length === 0) return;

    const singleArchive =
      activeArchiveId !== 'all' ? archives.find((a) => a.id === activeArchiveId) : null;
    const zipName = singleArchive
      ? `${singleArchive.name.replace(/\.[^/.]+$/, '')}_pngs`
      : 'txb_extracted_pngs';

    setIsExporting(true);
    try {
      const count = await downloadTexturesAsZip(targets, zipName, prefs.includeManifest);
      showToast(
        'ok',
        `Exported ${count} PNG image${count === 1 ? '' : 's'} to ${zipName}.zip`
      );
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Failed to create ZIP archive.');
    } finally {
      setIsExporting(false);
    }
  }, [activeArchiveId, archives, prefs.includeManifest, selectedIds, showToast, textures, visibleTextures]);

  const visibleSelectedCount = useMemo(
    () => visibleTextures.filter((t) => selectedIds.has(t.id)).length,
    [visibleTextures, selectedIds]
  );

  // Global drag-and-drop when workspace already has files
  const handleWindowDragOver = (e: React.DragEvent) => {
    if (archives.length === 0) return;
    e.preventDefault();
    setWindowDragging(true);
  };

  const handleWindowDragLeave = (e: React.DragEvent) => {
    if (e.currentTarget === e.target) {
      setWindowDragging(false);
    }
  };

  const handleWindowDrop = (e: React.DragEvent) => {
    if (archives.length === 0) return;
    e.preventDefault();
    setWindowDragging(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      handleFilesSelected(e.dataTransfer.files);
    }
  };

  return (
    <div
      className="min-h-screen flex flex-col bg-canvas text-ink"
      onDragOver={handleWindowDragOver}
      onDragLeave={handleWindowDragLeave}
      onDrop={handleWindowDrop}
    >
      {/* Hidden native multi-file input */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          if (e.target.files) handleFilesSelected(e.target.files);
        }}
      />

      <TopBar
        activeView={activeView}
        onChangeView={setActiveView}
        inspectorOpen={prefs.inspectorOpen}
        hasTextures={textures.length > 0}
        onToggleInspector={() =>
          setPrefs((p) => ({ ...p, inspectorOpen: !p.inspectorOpen }))
        }
        onOpenFiles={handleOpenFilePicker}
      />

      {activeView === 'formats' ? (
        <FormatsView onBack={() => setActiveView('extractor')} />
      ) : archives.length === 0 ? (
        <DropZone
          onFilesSelected={handleFilesSelected}
          onOpenFilePicker={handleOpenFilePicker}
          onLoadSample={handleLoadSample}
          isProcessing={isProcessing}
        />
      ) : (
        <div className="flex-1 flex flex-col min-h-0">
          <WorkspaceToolbar
            archives={archives}
            activeArchiveId={activeArchiveId}
            onSelectArchive={setActiveArchiveId}
            onRemoveArchive={handleRemoveArchive}
            onAddFiles={handleOpenFilePicker}
            formatFilter={formatFilter}
            onChangeFormatFilter={setFormatFilter}
            searchQuery={searchQuery}
            onChangeSearch={setSearchQuery}
            matteMode={prefs.matteMode}
            onChangeMatte={(m: MatteMode) => setPrefs((p) => ({ ...p, matteMode: m }))}
            includeManifest={prefs.includeManifest}
            onToggleManifest={() =>
              setPrefs((p) => ({ ...p, includeManifest: !p.includeManifest }))
            }
            totalVisible={visibleTextures.length}
            selectedCount={visibleSelectedCount}
            onSelectAll={handleSelectAll}
            onClearSelection={handleClearSelection}
            onRemoveSelected={handleRemoveSelected}
            onDownloadZip={handleDownloadZip}
            isExporting={isExporting}
            inspectorOpen={prefs.inspectorOpen}
            onToggleInspector={() =>
              setPrefs((p) => ({ ...p, inspectorOpen: !p.inspectorOpen }))
            }
          />

          <div className="flex-1 flex flex-col lg:flex-row min-h-0">
            {/* Preview Grid Viewport */}
            <main className="flex-1 overflow-y-auto p-4 lg:p-6 min-w-0">
              {visibleTextures.length === 0 ? (
                <div className="h-64 border border-dashed border-line-strong bg-panel flex flex-col items-center justify-center text-center p-6">
                  <p className="text-sm font-medium text-ink">
                    No textures match your current filters
                  </p>
                  <p className="mt-1 text-xs text-ink-muted">
                    Adjust the format filter or search query to view extracted images.
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      setFormatFilter('all');
                      setSearchQuery('');
                    }}
                    className="mt-4 px-3 py-1.5 text-xs font-medium border border-line-strong bg-canvas text-ink hover:border-accent cursor-pointer"
                  >
                    Reset Filters
                  </button>
                </div>
              ) : (
                <>
                  <div className="mb-3 flex items-center justify-between text-xs text-ink-dim font-mono tabular-nums">
                    <span>
                      Showing {visibleTextures.length} of {textures.length} texture
                      {textures.length === 1 ? '' : 's'}
                    </span>
                    <span className="hidden sm:inline">
                      Click a card to inspect channels, overrides, or hex header
                    </span>
                  </div>

                  <div
                    className={`grid gap-3 ${
                      prefs.inspectorOpen
                        ? 'grid-cols-2 sm:grid-cols-3 xl:grid-cols-4'
                        : 'grid-cols-2 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-6'
                    }`}
                  >
                    {visibleTextures.map((entry) => (
                      <TextureCard
                        key={entry.id}
                        entry={entry}
                        isSelected={selectedIds.has(entry.id)}
                        isActive={entry.id === activeTextureId}
                        matteMode={prefs.matteMode}
                        pixelated={prefs.pixelated}
                        onSelectToggle={handleToggleSelect}
                        onInspect={(id) => {
                          setActiveTextureId(id);
                          setPrefs((p) => ({ ...p, inspectorOpen: true }));
                        }}
                        onDownloadPng={handleDownloadPng}
                      />
                    ))}
                  </div>
                </>
              )}
            </main>

            {prefs.inspectorOpen && (
              <InspectorPanel
                entry={activeTexture}
                archive={activeArchive}
                activeTab={inspectorTab}
                onChangeTab={setInspectorTab}
                matteMode={prefs.matteMode}
                onChangeMatte={(m) => setPrefs((p) => ({ ...p, matteMode: m }))}
                pixelated={prefs.pixelated}
                onTogglePixelated={() =>
                  setPrefs((p) => ({ ...p, pixelated: !p.pixelated }))
                }
                onUpdateParams={handleUpdateParams}
                onResetParams={handleResetParams}
                onDownloadPng={handleDownloadPng}
                onClose={() => setPrefs((p) => ({ ...p, inspectorOpen: false }))}
              />
            )}
          </div>
        </div>
      )}

      {/* Drag-over overlay when files are already open */}
      {windowDragging && (
        <div
          className="fixed inset-0 z-40 bg-canvas/85 flex items-center justify-center p-8 pointer-events-none"
        >
          <div className="border border-dashed border-accent bg-panel px-12 py-10 text-center">
            <p className="text-base font-semibold text-ink">
              Drop files to add them to your session
            </p>
            <p className="mt-1 text-xs font-mono text-ink-muted">
              .txb · .tm2 · .dds · .gim · .bin
            </p>
          </div>
        </div>
      )}

      <Toast toast={toast} onDismiss={() => setToast(null)} />
    </div>
  );
}

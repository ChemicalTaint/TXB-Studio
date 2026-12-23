import React, { useEffect, useMemo, useState } from 'react';
import {
  Box,
  ChevronDown,
  ChevronUp,
  Copy,
  Check,
  Eye,
  EyeOff,
  FolderOpen,
  Grid,
  Maximize2,
  PanelRightClose,
  PanelRightOpen,
  Pause,
  Play,
  Repeat,
  RotateCcw,
  Square,
  Trash2,
  Upload,
} from 'lucide-react';
import {
  AxisOrientation,
  MeshProbeParams,
  MeshTopology,
  ModelArchive,
  PairedLinkInfo,
  QuatOrder,
  ViewerSettings,
  ViewerShadingMode,
} from '../types/models';
import { SourceArchive, TextureEntry } from '../types/txb';
import { formatBytes, formatHexOffset } from '../lib/parsers';
import { formatModelDiagnosticHex, formatMtbDiagnosticHex } from '../lib/modelParser';
import { ModelViewport3D } from './ModelViewport3D';

type DrawerTab = 'models' | 'slots' | 'anim' | 'probe';

interface ModelViewerViewProps {
  models: ModelArchive[];
  activeModelId: string | null;
  onSelectModel: (id: string) => void;
  onRemoveModel: (id: string) => void;
  archives: SourceArchive[];
  textures: TextureEntry[];
  links: Record<string, PairedLinkInfo>;
  slotMaps: Record<string, Record<number, string | null>>;
  onAssignSlot: (modelId: string, slot: number, textureId: string | null) => void;
  onAssignAllSlots: (modelId: string, textureId: string | null) => void;
  onAutoMatchSlots: (modelId: string) => void;
  onUpdateSubMeshProbe: (modelId: string, subMeshId: string, patch: Partial<MeshProbeParams>) => void;
  onResetSubMeshProbe: (modelId: string, subMeshId: string) => void;
  settings: ViewerSettings;
  onUpdateSettings: (patch: Partial<ViewerSettings>) => void;
  onOpenFiles: () => void;
  onLoadPairedSample: () => void;
  onFilesDropped: (files: FileList | File[]) => void;
  onToast: (kind: 'ok' | 'err', text: string) => void;
}

const STRIDE_PRESETS = [12, 16, 20, 24, 28, 32, 36, 40, 44, 48];

function parseOffsetInput(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  const val = s.toLowerCase().startsWith('0x') ? parseInt(s.slice(2), 16) : parseInt(s, 10);
  return Number.isFinite(val) && val >= 0 ? val : null;
}

export const ModelViewerView: React.FC<ModelViewerViewProps> = ({
  models,
  activeModelId,
  onSelectModel,
  onRemoveModel,
  archives,
  textures,
  links,
  slotMaps,
  onAssignSlot,
  onAssignAllSlots,
  onAutoMatchSlots,
  onUpdateSubMeshProbe,
  onResetSubMeshProbe,
  settings,
  onUpdateSettings,
  onOpenFiles,
  onLoadPairedSample,
  onFilesDropped,
  onToast,
}) => {
  const [drawerTab, setDrawerTab] = useState<DrawerTab>('slots');
  const [activeSubMeshId, setActiveSubMeshId] = useState<string | null>(null);
  const [hiddenSubMeshIds, setHiddenSubMeshIds] = useState<Set<string>>(() => new Set());
  const [frameSignal, setFrameSignal] = useState(0);
  const [copiedHex, setCopiedHex] = useState(false);
  const [copiedMtbHex, setCopiedMtbHex] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);

  // Animation playback state (MTNB companion clips)
  const [manualMtbId, setManualMtbId] = useState<string | null>(null);
  const [activeClipIndex, setActiveClipIndex] = useState<number | null>(null);
  const [isAnimPlaying, setIsAnimPlaying] = useState(false);
  const [animLoop, setAnimLoop] = useState(true);
  const [animSpeed, setAnimSpeed] = useState<number>(1);
  const [quatOrder, setQuatOrder] = useState<QuatOrder>('auto');
  const [animFrame, setAnimFrame] = useState(0);
  const [seekRequest, setSeekRequest] = useState<{ frame: number; token: number } | null>(null);

  const activeModel = useMemo(
    () => models.find((m) => m.id === activeModelId) ?? models[0] ?? null,
    [models, activeModelId]
  );

  useEffect(() => {
    setHiddenSubMeshIds(new Set());
  }, [activeModel?.id]);

  const activeSubMesh = useMemo(() => {
    if (!activeModel) return null;
    return (
      activeModel.subMeshes.find((s) => s.id === activeSubMeshId) ??
      activeModel.subMeshes[0] ??
      null
    );
  }, [activeModel, activeSubMeshId]);

  const texturesById = useMemo(() => {
    const map = new Map<string, TextureEntry>();
    for (const t of textures) map.set(t.id, t);
    return map;
  }, [textures]);

  const activeLink = activeModel ? links[activeModel.id] : undefined;
  const activeSlotMap = activeModel ? slotMaps[activeModel.id] ?? {} : {};

  // Available MTNB animation banks loaded in the session
  const mtbModels = useMemo(
    () => models.filter((m) => m.motionClips && m.motionClips.length > 0),
    [models]
  );

  // Active MTB paired to the current 3D model (manual override > exact/normalized companion > null)
  const linkedMtb = useMemo(() => {
    if (!activeModel) return null;
    if (activeModel.motionClips && activeModel.motionClips.length > 0) return activeModel;
    if (manualMtbId) {
      const found = mtbModels.find((m) => m.id === manualMtbId);
      if (found) return found;
    }
    if (activeLink?.companionModelId) {
      const comp = mtbModels.find((m) => m.id === activeLink.companionModelId);
      if (comp) return comp;
    }
    return null;
  }, [activeModel, activeLink, manualMtbId, mtbModels]);

  const availableClips = useMemo(() => linkedMtb?.motionClips ?? [], [linkedMtb]);

  const activeClip = useMemo(() => {
    if (activeClipIndex === null) return null;
    return availableClips.find((c) => c.index === activeClipIndex) ?? null;
  }, [availableClips, activeClipIndex]);

  const activeClipTotalFrames = Math.max(
    1,
    activeClip?.decoded?.totalFrames ?? activeClip?.durationFrames ?? 1
  );
  const activeClipFps =
    activeClip && activeClip.fps > 0 && activeClip.fps <= 240 ? activeClip.fps : 30;

  // Reset clip selection when switching to a different model without matching MTB
  useEffect(() => {
    if (activeClipIndex !== null && !availableClips.some((c) => c.index === activeClipIndex)) {
      setActiveClipIndex(null);
      setIsAnimPlaying(false);
      setAnimFrame(0);
    }
  }, [activeModel?.id, availableClips, activeClipIndex]);

  const handleSelectAndPlayClip = (clipIndex: number, autoPlay = true) => {
    setActiveClipIndex(clipIndex);
    setAnimFrame(0);
    setSeekRequest((prev) => ({ frame: 0, token: (prev?.token ?? 0) + 1 }));
    setIsAnimPlaying(autoPlay);
  };

  const handleStopToBindPose = () => {
    setIsAnimPlaying(false);
    setActiveClipIndex(null);
    setAnimFrame(0);
    setSeekRequest((prev) => ({ frame: 0, token: (prev?.token ?? 0) + 1 }));
  };

  const handleCopyMtbHex = async () => {
    if (!linkedMtb) return;
    const text = formatMtbDiagnosticHex(linkedMtb, activeClipIndex ?? 0, quatOrder);
    try {
      await navigator.clipboard.writeText(text);
      setCopiedMtbHex(true);
      onToast('ok', `Copied MTB header & track hex for ${linkedMtb.name}`);
      window.setTimeout(() => setCopiedMtbHex(false), 2000);
    } catch {
      onToast('err', 'Clipboard access was blocked by the browser.');
    }
  };

  const linkedArchives = useMemo(() => {
    if (!activeLink) return [];
    const set = new Set(activeLink.matchedArchiveIds);
    return archives.filter((a) => set.has(a.id));
  }, [activeLink, archives]);

  const linkedTextures = useMemo(() => {
    if (!activeLink) return [];
    const set = new Set(activeLink.matchedArchiveIds);
    return textures.filter((t) => set.has(t.archiveId));
  }, [activeLink, textures]);

  const totalTriangles = useMemo(
    () => activeModel?.subMeshes.reduce((sum, s) => sum + s.triangleCount, 0) ?? 0,
    [activeModel]
  );
  const totalVertices = useMemo(
    () => activeModel?.subMeshes.reduce((sum, s) => sum + s.vertexCount, 0) ?? 0,
    [activeModel]
  );

  const uniqueSlots = useMemo(() => {
    if (!activeModel) return [];
    const bySlot = new Map<number, { parts: string[]; subMeshIds: string[] }>();
    for (const sub of activeModel.subMeshes) {
      const entry = bySlot.get(sub.materialSlot) ?? { parts: [], subMeshIds: [] };
      entry.parts.push(sub.name);
      entry.subMeshIds.push(sub.id);
      bySlot.set(sub.materialSlot, entry);
    }
    return Array.from(bySlot.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([slot, entry]) => ({
        slot,
        label: activeModel.materialSlotNames[slot] || `Slot ${slot}`,
        parts: entry.parts,
        subMeshIds: entry.subMeshIds,
      }));
  }, [activeModel]);

  const toggleSlotVisibility = (subMeshIds: string[]) => {
    setHiddenSubMeshIds((prev) => {
      const next = new Set(prev);
      const allHidden = subMeshIds.every((id) => next.has(id));
      for (const id of subMeshIds) {
        if (allHidden) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  };

  const soloSlot = (subMeshIds: string[]) => {
    if (!activeModel) return;
    const targetSet = new Set(subMeshIds);
    const allOthersHidden = activeModel.subMeshes.every((s) =>
      targetSet.has(s.id) ? !hiddenSubMeshIds.has(s.id) : hiddenSubMeshIds.has(s.id)
    );
    if (allOthersHidden) {
      setHiddenSubMeshIds(new Set());
      return;
    }
    const next = new Set<string>();
    for (const s of activeModel.subMeshes) {
      if (!targetSet.has(s.id)) next.add(s.id);
    }
    setHiddenSubMeshIds(next);
  };

  const handleCopyModelHex = async () => {
    if (!activeModel) return;
    const text = formatModelDiagnosticHex(
      activeModel,
      activeSubMesh,
      activeLink?.companionName,
      linkedArchives.map((a) => a.name)
    );
    try {
      await navigator.clipboard.writeText(text);
      setCopiedHex(true);
      onToast('ok', `Copied header and probe hex for ${activeModel.name}`);
      window.setTimeout(() => setCopiedHex(false), 2000);
    } catch {
      onToast('err', 'Clipboard access was blocked by the browser.');
    }
  };

  if (!activeModel) {
    return (
      <main
        className="flex-1 flex items-center justify-center p-6 lg:p-12 bg-canvas"
        onDragOver={(e) => {
          e.preventDefault();
          setIsDragOver(true);
        }}
        onDragLeave={(e) => {
          if (e.currentTarget === e.target) setIsDragOver(false);
        }}
        onDrop={(e) => {
          e.preventDefault();
          setIsDragOver(false);
          if (e.dataTransfer.files?.length) onFilesDropped(e.dataTransfer.files);
        }}
      >
        <div
          className={`w-full max-w-xl border border-dashed p-8 lg:p-10 text-center transition-colors ${
            isDragOver
              ? 'border-accent bg-panel'
              : 'border-line-strong bg-panel'
          }`}
        >
          <Box className="w-8 h-8 text-accent mx-auto mb-4" aria-hidden="true" />
          <h1 className="text-lg font-semibold text-ink">
            Link Smilebit models with TXB textures
          </h1>
          <p className="mt-2 text-xs text-ink-muted leading-relaxed max-w-md mx-auto">
            Drop GunValkyrie <span className="font-mono text-ink">.mdb</span> or{' '}
            <span className="font-mono text-ink">.mtb</span> model files together with matching{' '}
            <span className="font-mono text-ink">.txb</span> archives. Textures auto-link by filename
            stem and can be reassigned per slot or tuned with the binary mesh probe.
          </p>

          <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
            <button
              type="button"
              onClick={onOpenFiles}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-accent hover:bg-accent-hover transition-colors cursor-pointer whitespace-nowrap"
            >
              <Upload className="w-3.5 h-3.5" aria-hidden="true" />
              Open MDB / MTB / TXB
            </button>
            <button
              type="button"
              onClick={onLoadPairedSample}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-ink border border-line-strong bg-canvas hover:border-accent transition-colors cursor-pointer whitespace-nowrap"
            >
              <Box className="w-3.5 h-3.5" aria-hidden="true" />
              Load Paired Sample
            </button>
          </div>

          <p className="mt-5 text-[11px] font-mono text-ink-dim">
            Accepts .mdb · .mdp · .mtb · .dat · .txb · .obj (processed locally in browser)
          </p>
        </div>
      </main>
    );
  }

  return (
    <div
      className="flex-1 flex flex-col lg:flex-row min-h-0 overflow-hidden bg-canvas"
      onDragOver={(e) => {
        e.preventDefault();
        setIsDragOver(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setIsDragOver(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setIsDragOver(false);
        if (e.dataTransfer.files?.length) onFilesDropped(e.dataTransfer.files);
      }}
    >
      {/* Primary Unobstructed 3D Viewport */}
      <div className="relative flex-1 min-w-0 min-h-0 flex flex-col">
        {activeModel.motionClips && activeModel.motionClips.length > 0 ? (
          <div className="flex-1 overflow-y-auto p-6 lg:p-10 bg-canvas flex flex-col items-center justify-start">
            <div className="w-full max-w-2xl border border-line bg-panel p-6">
              <div className="flex flex-wrap items-start justify-between gap-4 pb-4 border-b border-line">
                <div>
                  <h2 className="text-sm font-semibold font-mono text-ink">
                    {activeModel.name}
                  </h2>
                  <p className="mt-1 text-xs text-ink-muted">
                    Smilebit MTNB motion bank · {activeModel.motionClips.length} animation clip
                    {activeModel.motionClips.length === 1 ? '' : 's'} (quaternion keyframes, no mesh geometry)
                  </p>
                </div>
                {activeLink?.companionModelId && (
                  <button
                    type="button"
                    onClick={() => onSelectModel(activeLink.companionModelId!)}
                    className="px-3 py-1.5 text-xs font-semibold text-white bg-accent hover:bg-accent-hover transition-colors cursor-pointer whitespace-nowrap"
                  >
                    Open {activeLink.companionName}
                  </button>
                )}
              </div>

              <div className="mt-4 overflow-x-auto">
                <table className="w-full text-left font-mono text-[11px] tabular-nums">
                  <thead>
                    <tr className="text-ink-dim border-b border-line">
                      <th className="py-1.5 pr-3 font-medium">Clip</th>
                      <th className="py-1.5 pr-3 font-medium">Data</th>
                      <th className="py-1.5 pr-3 font-medium">Table</th>
                      <th className="py-1.5 pr-3 font-medium">Nodes</th>
                      <th className="py-1.5 pr-3 font-medium">Frames</th>
                      <th className="py-1.5 font-medium">FPS</th>
                    </tr>
                  </thead>
                  <tbody>
                    {activeModel.motionClips.map((c) => (
                      <tr
                        key={c.index}
                        onClick={() => {
                          if (!activeLink?.companionModelId) return;
                          setManualMtbId(activeModel.id);
                          onSelectModel(activeLink.companionModelId);
                          setDrawerTab('anim');
                          handleSelectAndPlayClip(c.index, true);
                        }}
                        className={`border-b border-line/60 text-ink-muted ${
                          activeLink?.companionModelId
                            ? 'hover:bg-surface-hover cursor-pointer'
                            : ''
                        }`}
                      >
                        <td className="py-1.5 pr-3 text-ink inline-flex items-center gap-1.5">
                          {activeLink?.companionModelId && (
                            <Play className="w-3 h-3 text-accent shrink-0" aria-hidden="true" />
                          )}
                          #{String(c.index).padStart(2, '0')}
                        </td>
                        <td className="py-1.5 pr-3">{formatHexOffset(c.dataOffset)}</td>
                        <td className="py-1.5 pr-3">{formatHexOffset(c.tableOffset)}</td>
                        <td className="py-1.5 pr-3">{c.nodeCount}</td>
                        <td className="py-1.5 pr-3">{c.decoded?.totalFrames ?? c.durationFrames}</td>
                        <td className="py-1.5">{c.fps}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {activeLink?.companionModelId && (
                <p className="mt-3 text-[11px] text-ink-dim">
                  Click any clip row above to open {activeLink.companionName} and preview it on a loop.
                </p>
              )}
            </div>
          </div>
        ) : (
        <ModelViewport3D
          model={activeModel}
          slotMap={activeSlotMap}
          texturesById={texturesById}
          settings={settings}
          activeSubMeshId={activeSubMesh?.id ?? null}
          hiddenSubMeshIds={hiddenSubMeshIds}
          frameSignal={frameSignal}
          onSelectSubMesh={(id) => {
            setActiveSubMeshId(id);
            setDrawerTab('probe');
          }}
          activeClip={activeClip}
          isPlaying={isAnimPlaying}
          loop={animLoop}
          playbackSpeed={animSpeed}
          quatOrder={quatOrder}
          seekRequest={seekRequest}
          onFrameChange={setAnimFrame}
          onPlaybackEnded={() => setIsAnimPlaying(false)}
        />
        )}

        {/* Minimal Top-Left Unboxed Spec Overlay (3D meshes only) */}
        {!(activeModel.motionClips && activeModel.motionClips.length > 0) && (
          <div className="absolute top-3 left-3 z-10 pointer-events-none flex flex-col gap-0.5 bg-[#0B0D10]/85 border border-line px-3 py-2">
            <div className="text-xs font-semibold font-mono text-ink truncate max-w-[300px]">
              {activeModel.name}
            </div>
            <div className="text-[11px] font-mono text-ink-muted tabular-nums flex items-center gap-1.5 flex-wrap">
              <span>{activeModel.kind.toUpperCase()}</span>
              <span aria-hidden="true">·</span>
              <span>{totalVertices.toLocaleString()} verts</span>
              <span aria-hidden="true">·</span>
              <span>{totalTriangles.toLocaleString()} tris</span>
              {linkedArchives.length > 0 && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="text-accent">
                    {linkedTextures.length} tex linked
                  </span>
                </>
              )}
            </div>
          </div>
        )}

        {/* Drawer Toggle Top-Right (Only when collapsed) */}
        {!settings.drawerOpen && (
          <button
            type="button"
            onClick={() => onUpdateSettings({ drawerOpen: true })}
            className="absolute top-3 right-3 z-10 inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-ink bg-[#101318]/92 border border-line hover:border-accent transition-colors cursor-pointer"
          >
            <PanelRightOpen className="w-3.5 h-3.5" aria-hidden="true" />
            Inspector
          </button>
        )}

        {/* Collapsible Bottom Control Dock (3D meshes only; Solid/RGBA — no backdrop-filter over WebGL) */}
        {!(activeModel.motionClips && activeModel.motionClips.length > 0) && (
          <div className="absolute bottom-4 left-1/2 -translate-x-1/2 z-10 flex flex-col items-center max-w-[94vw]">
            <button
              type="button"
              onClick={() => onUpdateSettings({ dockCollapsed: !settings.dockCollapsed })}
              className="inline-flex items-center gap-1 px-2.5 py-0.5 text-[10.5px] font-medium text-ink-muted hover:text-ink bg-[#101318]/95 border border-b-0 border-line transition-colors cursor-pointer"
            >
              {settings.dockCollapsed ? (
                <>
                  <ChevronUp className="w-3 h-3" aria-hidden="true" />
                  Show Controls
                </>
              ) : (
                <>
                  <ChevronDown className="w-3 h-3" aria-hidden="true" />
                  Hide Controls
                </>
              )}
            </button>

            {!settings.dockCollapsed && (
              <div className="flex flex-wrap items-center justify-center gap-1.5 px-2.5 py-2 bg-[#101318]/95 border border-line">
                <button
                  type="button"
                  onClick={() => setFrameSignal((s) => s + 1)}
                  title="Reset & Frame Camera"
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] font-medium text-ink bg-canvas border border-line hover:border-accent transition-colors cursor-pointer whitespace-nowrap"
                >
                  <Maximize2 className="w-3 h-3" aria-hidden="true" />
                  Frame
                </button>

                <div className="flex border border-line bg-canvas">
                  {(
                    [
                      { id: 'textured', label: 'Textured' },
                      { id: 'clay', label: 'Clay' },
                      { id: 'wireframe', label: 'Wireframe' },
                    ] as { id: ViewerShadingMode; label: string }[]
                  ).map((mode) => (
                    <button
                      key={mode.id}
                      type="button"
                      onClick={() => onUpdateSettings({ shadingMode: mode.id })}
                      className={`px-2.5 py-1.5 text-[11px] font-medium transition-colors cursor-pointer whitespace-nowrap ${
                        settings.shadingMode === mode.id
                          ? 'bg-accent text-white'
                          : 'text-ink-muted hover:text-ink'
                      }`}
                    >
                      {mode.label}
                    </button>
                  ))}
                </div>

                <button
                  type="button"
                  onClick={() =>
                    onUpdateSettings({ wireframeOverlay: !settings.wireframeOverlay })
                  }
                  className={`px-2.5 py-1.5 text-[11px] font-medium border transition-colors cursor-pointer whitespace-nowrap ${
                    settings.wireframeOverlay
                      ? 'border-accent text-ink bg-surface-hover'
                      : 'border-line text-ink-muted bg-canvas hover:text-ink'
                  }`}
                >
                  Wire Overlay
                </button>

                <button
                  type="button"
                  onClick={() =>
                    onUpdateSettings({ texturesEnabled: !settings.texturesEnabled })
                  }
                  className={`px-2.5 py-1.5 text-[11px] font-medium border transition-colors cursor-pointer whitespace-nowrap ${
                    settings.texturesEnabled
                      ? 'border-accent text-ink bg-surface-hover'
                      : 'border-line text-ink-muted bg-canvas hover:text-ink'
                  }`}
                >
                  Textures {settings.texturesEnabled ? 'On' : 'Off'}
                </button>

                <button
                  type="button"
                  onClick={() => onUpdateSettings({ flipUvY: !settings.flipUvY })}
                  className={`px-2.5 py-1.5 text-[11px] font-medium border transition-colors cursor-pointer whitespace-nowrap ${
                    settings.flipUvY
                      ? 'border-accent text-ink bg-surface-hover'
                      : 'border-line text-ink-muted bg-canvas hover:text-ink'
                  }`}
                >
                  Flip UV
                </button>

                <button
                  type="button"
                  onClick={() => onUpdateSettings({ doubleSided: !settings.doubleSided })}
                  className={`px-2.5 py-1.5 text-[11px] font-medium border transition-colors cursor-pointer whitespace-nowrap ${
                    settings.doubleSided
                      ? 'border-accent text-ink bg-surface-hover'
                      : 'border-line text-ink-muted bg-canvas hover:text-ink'
                  }`}
                >
                  2-Sided
                </button>

                <button
                  type="button"
                  onClick={() => onUpdateSettings({ alphaCutout: !settings.alphaCutout })}
                  title="Discard transparent pixels (DXT3 cutout)"
                  className={`px-2.5 py-1.5 text-[11px] font-medium border transition-colors cursor-pointer whitespace-nowrap ${
                    settings.alphaCutout
                      ? 'border-accent text-ink bg-surface-hover'
                      : 'border-line text-ink-muted bg-canvas hover:text-ink'
                  }`}
                >
                  Alpha Cut
                </button>

                <div className="flex border border-line bg-canvas" role="group" aria-label="Model up axis">
                  {(
                    [
                      { id: 'yup', label: 'Y-Up' },
                      { id: 'zup_neg', label: 'Z-Up' },
                      { id: 'zup_pos', label: 'Z-Flip' },
                    ] as { id: AxisOrientation; label: string }[]
                  ).map((axis) => (
                    <button
                      key={axis.id}
                      type="button"
                      onClick={() => onUpdateSettings({ modelAxis: axis.id })}
                      className={`px-2 py-1.5 text-[11px] font-medium transition-colors cursor-pointer whitespace-nowrap ${
                        settings.modelAxis === axis.id
                          ? 'bg-accent text-white'
                          : 'text-ink-muted hover:text-ink'
                      }`}
                    >
                      {axis.label}
                    </button>
                  ))}
                </div>

                <button
                  type="button"
                  onClick={() => onUpdateSettings({ showGrid: !settings.showGrid })}
                  className={`inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-medium border transition-colors cursor-pointer whitespace-nowrap ${
                    settings.showGrid
                      ? 'border-accent text-ink bg-surface-hover'
                      : 'border-line text-ink-muted bg-canvas hover:text-ink'
                  }`}
                >
                  <Grid className="w-3 h-3" aria-hidden="true" />
                  Grid
                </button>

                {availableClips.length > 0 && (
                  <div className="flex border border-line bg-canvas">
                    <button
                      type="button"
                      onClick={() => {
                        if (!activeClip) {
                          handleSelectAndPlayClip(availableClips[0].index, true);
                        } else {
                          setIsAnimPlaying((p) => !p);
                        }
                      }}
                      className={`inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-medium transition-colors cursor-pointer whitespace-nowrap ${
                        isAnimPlaying
                          ? 'bg-accent text-white'
                          : 'text-ink-muted hover:text-ink'
                      }`}
                    >
                      {isAnimPlaying ? (
                        <Pause className="w-3 h-3" aria-hidden="true" />
                      ) : (
                        <Play className="w-3 h-3" aria-hidden="true" />
                      )}
                      {activeClip
                        ? `Clip #${String(activeClip.index).padStart(2, '0')}`
                        : 'Play Anim'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setAnimLoop((l) => !l)}
                      title={animLoop ? 'Loop enabled' : 'Loop disabled'}
                      className={`px-2 py-1.5 border-l border-line transition-colors cursor-pointer ${
                        animLoop ? 'text-accent bg-surface-hover' : 'text-ink-dim hover:text-ink'
                      }`}
                    >
                      <Repeat className="w-3 h-3" aria-hidden="true" />
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {isDragOver && (
          <div className="absolute inset-0 z-30 bg-canvas/85 flex items-center justify-center p-6 pointer-events-none">
            <div className="border border-dashed border-accent bg-panel px-10 py-8 text-center">
              <p className="text-sm font-semibold text-ink">
                Drop MDB, MTB, or TXB files to link
              </p>
            </div>
          </div>
        )}
      </div>

      {/* Collapsible Side Drawer (Models · Slots · Probe) */}
      {settings.drawerOpen && (
        <aside className="w-full lg:w-[370px] xl:w-[390px] bg-panel border-t lg:border-t-0 lg:border-l border-line flex flex-col shrink-0 min-h-0 max-h-[60vh] lg:max-h-none">
          <div className="px-4 py-3 border-b border-line flex items-center justify-between gap-2 shrink-0">
            <div className="min-w-0">
              <h2 className="text-xs font-semibold text-ink truncate">Model Inspector</h2>
              <p className="text-[11px] font-mono text-ink-dim tabular-nums">
                {models.length} model{models.length === 1 ? '' : 's'} · {archives.length} texture bank
                {archives.length === 1 ? '' : 's'}
              </p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={onOpenFiles}
                title="Add MDB / MTB / TXB files"
                className="p-1 text-ink-muted hover:text-ink cursor-pointer"
              >
                <FolderOpen className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
              <button
                type="button"
                onClick={() => onUpdateSettings({ drawerOpen: false })}
                aria-label="Collapse Model Inspector"
                className="p-1 text-ink-dim hover:text-ink cursor-pointer"
              >
                <PanelRightClose className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>
          </div>

          {/* Drawer Tabs */}
          <div className="grid grid-cols-4 border-b border-line bg-canvas shrink-0">
            {(
              [
                { id: 'models', label: 'Models' },
                { id: 'slots', label: 'Slots' },
                { id: 'anim', label: 'Anim' },
                { id: 'probe', label: 'Probe' },
              ] as { id: DrawerTab; label: string }[]
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setDrawerTab(tab.id)}
                className={`py-2.5 text-xs font-medium border-b-2 transition-colors cursor-pointer whitespace-nowrap ${
                  drawerTab === tab.id
                    ? 'border-accent text-ink bg-panel'
                    : 'border-transparent text-ink-muted hover:text-ink'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="flex-1 overflow-y-auto p-4 min-h-0 flex flex-col gap-4">
            {/* TAB: MODELS */}
            {drawerTab === 'models' && (
              <>
                <div className="flex flex-col gap-2">
                  {models.map((m) => {
                    const mLink = links[m.id];
                    const isActive = m.id === activeModel.id;
                    const linkedCount = mLink?.matchedArchiveIds.length ?? 0;
                    return (
                      <div
                        key={m.id}
                        onClick={() => {
                          onSelectModel(m.id);
                          setActiveSubMeshId(m.subMeshes[0]?.id ?? null);
                        }}
                        className={`p-3 border transition-colors cursor-pointer ${
                          isActive
                            ? 'border-accent bg-surface'
                            : 'border-line bg-canvas hover:border-line-strong'
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="text-xs font-semibold font-mono text-ink truncate">
                              {m.name}
                            </p>
                            <p className="mt-0.5 text-[11px] font-mono text-ink-dim tabular-nums">
                              {m.summary}
                            </p>
                          </div>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onRemoveModel(m.id);
                            }}
                            aria-label={`Remove ${m.name}`}
                            className="p-1 text-ink-dim hover:text-err transition-colors cursor-pointer shrink-0"
                          >
                            <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                          </button>
                        </div>

                        <div className="mt-2 pt-2 border-t border-line flex flex-col gap-0.5 text-[10.5px] font-mono text-ink-muted">
                          <div>
                            TXB:{' '}
                            {linkedCount > 0 ? (
                              <span className="text-accent">
                                Matched ({mLink?.matchKind}) · {linkedCount} bank
                                {linkedCount === 1 ? '' : 's'}
                              </span>
                            ) : (
                              <span className="text-ink-dim">Unlinked (assign manually in Slots)</span>
                            )}
                          </div>
                          {mLink?.companionName && (
                            <div>Companion: {mLink.companionName}</div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>

                {activeModel.diagnostics.notes.length > 0 && (
                  <div className="border border-line bg-canvas p-3 flex flex-col gap-1.5">
                    <span className="text-[11px] font-medium text-ink">Container Notes</span>
                    {activeModel.diagnostics.notes.map((n, i) => (
                      <p key={i} className="text-[11px] text-ink-muted leading-relaxed">
                        {n}
                      </p>
                    ))}
                  </div>
                )}

                <button
                  type="button"
                  onClick={onLoadPairedSample}
                  className="w-full py-2 px-3 text-xs font-medium border border-line-strong bg-canvas text-ink hover:border-accent transition-colors cursor-pointer"
                >
                  Load Paired Booster Rig Sample
                </button>
              </>
            )}

            {/* TAB: MATERIAL SLOTS */}
            {drawerTab === 'slots' && (
              <>
                <div className="flex items-center justify-between gap-2 pb-2 border-b border-line">
                  <div className="text-[11px] text-ink-muted">
                    {linkedArchives.length > 0
                      ? `Linked: ${linkedArchives.map((a) => a.name).join(', ')}`
                      : 'No auto-matched TXB bank yet'}
                  </div>
                  <button
                    type="button"
                    onClick={() => onAutoMatchSlots(activeModel.id)}
                    disabled={
                      linkedTextures.length === 0 &&
                      !(archives.length === 1 && /\.txb$/i.test(archives[0].name) && textures.length > 0)
                    }
                    className={`px-2.5 py-1 text-[10.5px] font-medium border shrink-0 whitespace-nowrap ${
                      linkedTextures.length === 0 &&
                      !(archives.length === 1 && /\.txb$/i.test(archives[0].name) && textures.length > 0)
                        ? 'border-line text-ink-dim cursor-not-allowed'
                        : 'border-line-strong bg-canvas text-ink hover:border-accent cursor-pointer'
                    }`}
                  >
                    Auto-Match
                  </button>
                </div>

                {linkedTextures.length > 1 && uniqueSlots.length > 1 && (
                  <div className="flex flex-col gap-1.5 pb-2 border-b border-line">
                    <span className="text-[10.5px] text-ink-dim">Apply to all {uniqueSlots.length} slots</span>
                    <div className="flex flex-wrap gap-1.5">
                      {linkedTextures.map((t) => (
                        <button
                          key={t.id}
                          type="button"
                          onClick={() => onAssignAllSlots(activeModel.id, t.id)}
                          title={`Apply ${t.name} (${t.params.width}×${t.params.height}) to all slots`}
                          className="inline-flex items-center gap-1.5 pr-2 border border-line bg-canvas hover:border-accent transition-colors cursor-pointer"
                        >
                          {t.previewUrl ? (
                            <img
                              src={t.previewUrl}
                              alt={t.name}
                              referrerPolicy="no-referrer"
                              className="w-6 h-6 object-cover shrink-0"
                            />
                          ) : (
                            <span className="w-6 h-6 bg-panel shrink-0" />
                          )}
                          <span className="text-[10px] font-mono text-ink-muted tabular-nums">
                            {t.params.width}×{t.params.height}
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {hiddenSubMeshIds.size > 0 && (
                  <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 border border-line bg-canvas text-[11px] text-ink-muted">
                    <span>{hiddenSubMeshIds.size} part{hiddenSubMeshIds.size === 1 ? '' : 's'} hidden</span>
                    <button
                      type="button"
                      onClick={() => setHiddenSubMeshIds(new Set())}
                      className="text-accent hover:underline font-medium cursor-pointer"
                    >
                      Show All
                    </button>
                  </div>
                )}

                {uniqueSlots.length === 0 ? (
                  <p className="text-xs text-ink-muted">No material slots detected.</p>
                ) : (
                  <div className="flex flex-col gap-3">
                    {uniqueSlots.map(({ slot, label, parts, subMeshIds }) => {
                      const assignedId = activeSlotMap[slot] ?? null;
                      const assignedTex = assignedId ? texturesById.get(assignedId) ?? null : null;
                      const isHidden = subMeshIds.every((id) => hiddenSubMeshIds.has(id));
                      const isSoloed =
                        activeModel.subMeshes.length > subMeshIds.length &&
                        activeModel.subMeshes.every((s) =>
                          subMeshIds.includes(s.id)
                            ? !hiddenSubMeshIds.has(s.id)
                            : hiddenSubMeshIds.has(s.id)
                        );
                      return (
                        <div
                          key={slot}
                          className={`border border-line bg-canvas p-3 flex flex-col gap-2 ${
                            isHidden ? 'opacity-60' : ''
                          }`}
                        >
                          <div className="flex items-center gap-3">
                            <div className="w-11 h-11 border border-line bg-panel shrink-0 flex items-center justify-center overflow-hidden">
                              {assignedTex?.previewUrl ? (
                                <img
                                  src={assignedTex.previewUrl}
                                  alt={assignedTex.name}
                                  referrerPolicy="no-referrer"
                                  className="w-full h-full object-cover"
                                />
                              ) : (
                                <span className="text-[9px] font-mono text-ink-dim">CLAY</span>
                              )}
                            </div>
                            <div className="min-w-0 flex-1">
                              <div className="text-xs font-medium text-ink truncate">{label}</div>
                              <div className="text-[10.5px] font-mono text-ink-dim truncate">
                                Used by: {parts.join(', ')}
                              </div>
                            </div>
                            <div className="flex items-center gap-1 shrink-0">
                              <button
                                type="button"
                                onClick={() => soloSlot(subMeshIds)}
                                title={isSoloed ? 'Exit solo' : `Solo ${label}`}
                                className={`px-1.5 py-1 text-[10px] font-mono border transition-colors cursor-pointer ${
                                  isSoloed
                                    ? 'border-accent bg-accent text-white'
                                    : 'border-line bg-panel text-ink-muted hover:text-ink hover:border-line-strong'
                                }`}
                              >
                                S
                              </button>
                              <button
                                type="button"
                                onClick={() => toggleSlotVisibility(subMeshIds)}
                                title={isHidden ? `Show ${label}` : `Hide ${label}`}
                                aria-label={isHidden ? `Show ${label}` : `Hide ${label}`}
                                className={`p-1 border transition-colors cursor-pointer ${
                                  isHidden
                                    ? 'border-warn/50 bg-warn/10 text-ink'
                                    : 'border-line bg-panel text-ink-muted hover:text-ink hover:border-line-strong'
                                }`}
                              >
                                {isHidden ? (
                                  <EyeOff className="w-3.5 h-3.5" aria-hidden="true" />
                                ) : (
                                  <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                                )}
                              </button>
                            </div>
                          </div>

                          <select
                            value={assignedId ?? ''}
                            onChange={(e) =>
                              onAssignSlot(activeModel.id, slot, e.target.value || null)
                            }
                            aria-label={`Assign texture for ${label}`}
                            className="w-full px-2.5 py-1.5 text-[11px] font-mono bg-panel border border-line text-ink focus:outline-none focus:border-accent"
                          >
                            <option value="">Untextured (Clay)</option>
                            {linkedTextures.length > 0 && (
                              <optgroup label="Matched TXB Bank">
                                {linkedTextures.map((t) => (
                                  <option key={t.id} value={t.id}>
                                    {t.name} ({t.params.width}×{t.params.height} {t.params.pixelFormat})
                                  </option>
                                ))}
                              </optgroup>
                            )}
                            {textures.filter((t) => !linkedTextures.some((lt) => lt.id === t.id)).length > 0 && (
                              <optgroup label="All Loaded Textures">
                                {textures
                                  .filter((t) => !linkedTextures.some((lt) => lt.id === t.id))
                                  .map((t) => (
                                    <option key={t.id} value={t.id}>
                                      {t.archiveName} / {t.name}
                                    </option>
                                  ))}
                              </optgroup>
                            )}
                          </select>
                        </div>
                      );
                    })}
                  </div>
                )}

                {textures.length === 0 && (
                  <div className="border border-dashed border-line-strong p-3 text-center">
                    <p className="text-[11px] text-ink-muted">
                      No TXB textures loaded yet. Open a matching <span className="font-mono">.txb</span> file to map textures live onto this model.
                    </p>
                  </div>
                )}
              </>
            )}

            {/* TAB: ANIMATIONS (MTNB MOTION BANK) */}
            {drawerTab === 'anim' && (
              <>
                <div className="flex items-center justify-between gap-2 pb-2 border-b border-line">
                  <div className="min-w-0">
                    <div className="text-[11px] font-medium text-ink truncate">
                      {linkedMtb ? `${linkedMtb.name}` : 'No MTB bank linked'}
                    </div>
                    <div className="text-[10.5px] font-mono text-ink-dim tabular-nums">
                      {linkedMtb
                        ? `${availableClips.length} clip${availableClips.length === 1 ? '' : 's'} · ${activeModel.skeletonNodes?.length ?? 0} rigged nodes`
                        : 'Load a matching .mtb file to animate'}
                    </div>
                  </div>
                  {linkedMtb && (
                    <button
                      type="button"
                      onClick={handleCopyMtbHex}
                      className="inline-flex items-center gap-1 px-2 py-1 text-[10.5px] font-mono border border-line-strong bg-canvas text-ink hover:border-accent transition-colors cursor-pointer shrink-0 whitespace-nowrap"
                    >
                      {copiedMtbHex ? (
                        <>
                          <Check className="w-3 h-3 text-ok" aria-hidden="true" />
                          Copied
                        </>
                      ) : (
                        <>
                          <Copy className="w-3 h-3" aria-hidden="true" />
                          Copy MTB Hex
                        </>
                      )}
                    </button>
                  )}
                </div>

                {mtbModels.length > 1 && (
                  <label className="flex flex-col gap-1 text-[11px] text-ink-muted">
                    Motion Bank Source
                    <select
                      value={linkedMtb?.id ?? ''}
                      onChange={(e) => {
                        setManualMtbId(e.target.value || null);
                        setActiveClipIndex(null);
                        setIsAnimPlaying(false);
                        setAnimFrame(0);
                      }}
                      className="w-full px-2.5 py-1.5 text-[11px] font-mono bg-canvas border border-line text-ink focus:outline-none focus:border-accent"
                    >
                      {mtbModels.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.name} ({m.motionClips?.length ?? 0} clips)
                        </option>
                      ))}
                    </select>
                  </label>
                )}

                {!linkedMtb ? (
                  <div className="border border-dashed border-line-strong p-5 text-center flex flex-col items-center gap-3">
                    <p className="text-xs text-ink-muted leading-relaxed">
                      Open the matching <span className="font-mono text-ink">.mtb</span> motion bank
                      for <span className="font-mono text-ink">{activeModel.name}</span> to browse
                      and loop its animations on this rig.
                    </p>
                    <button
                      type="button"
                      onClick={onOpenFiles}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-accent hover:bg-accent-hover transition-colors cursor-pointer"
                    >
                      <Upload className="w-3.5 h-3.5" aria-hidden="true" />
                      Open MTB File
                    </button>
                  </div>
                ) : (
                  <>
                    {/* Playback Controls Card */}
                    <div className="border border-line bg-canvas p-3 flex flex-col gap-3">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] font-mono text-ink">
                          {activeClip
                            ? `Clip #${String(activeClip.index).padStart(2, '0')} · ${activeClipFps} fps`
                            : 'Bind Pose (select a clip)'}
                        </span>
                        <span className="text-[10.5px] font-mono text-ink-dim tabular-nums">
                          {activeClip
                            ? `${Math.min(Math.round(animFrame), activeClipTotalFrames)} / ${activeClipTotalFrames}f`
                            : '0f'}
                        </span>
                      </div>

                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            if (!activeClip) {
                              if (availableClips.length > 0) {
                                handleSelectAndPlayClip(availableClips[0].index, true);
                              }
                            } else {
                              setIsAnimPlaying((p) => !p);
                            }
                          }}
                          className="flex-1 inline-flex items-center justify-center gap-1.5 py-1.5 px-3 text-xs font-semibold text-white bg-accent hover:bg-accent-hover transition-colors cursor-pointer"
                        >
                          {isAnimPlaying ? (
                            <>
                              <Pause className="w-3.5 h-3.5" aria-hidden="true" />
                              Pause
                            </>
                          ) : (
                            <>
                              <Play className="w-3.5 h-3.5" aria-hidden="true" />
                              {activeClip ? 'Play' : 'Play Clip #00'}
                            </>
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => setAnimLoop((l) => !l)}
                          title={animLoop ? 'Looping enabled' : 'Play once'}
                          className={`inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-medium border transition-colors cursor-pointer ${
                            animLoop
                              ? 'border-accent bg-surface-hover text-ink'
                              : 'border-line bg-panel text-ink-dim hover:text-ink'
                          }`}
                        >
                          <Repeat className="w-3.5 h-3.5" aria-hidden="true" />
                          Loop
                        </button>
                        <button
                          type="button"
                          onClick={handleStopToBindPose}
                          title="Reset to bind pose"
                          aria-label="Reset to bind pose"
                          className="p-1.5 border border-line bg-panel text-ink-muted hover:text-ink hover:border-line-strong transition-colors cursor-pointer"
                        >
                          <Square className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>
                      </div>

                      {/* Scrubber */}
                      <div className="flex flex-col gap-1">
                        <input
                          type="range"
                          min={0}
                          max={activeClipTotalFrames}
                          step={0.1}
                          value={Math.min(animFrame, activeClipTotalFrames)}
                          disabled={!activeClip}
                          onChange={(e) => {
                            const f = parseFloat(e.target.value);
                            setAnimFrame(f);
                            setSeekRequest((prev) => ({
                              frame: f,
                              token: (prev?.token ?? 0) + 1,
                            }));
                          }}
                          className="w-full accent-[#2563eb] cursor-pointer disabled:opacity-40"
                          aria-label="Animation frame timeline"
                        />
                        <div className="flex items-center justify-between text-[10px] font-mono text-ink-dim tabular-nums">
                          <span>
                            {(Math.min(animFrame, activeClipTotalFrames) / activeClipFps).toFixed(2)}s
                          </span>
                          <span>{(activeClipTotalFrames / activeClipFps).toFixed(2)}s</span>
                        </div>
                      </div>

                      {/* Speed & Quat Order */}
                      <div className="grid grid-cols-2 gap-2">
                        <div className="flex flex-col gap-1">
                          <span className="text-[10px] text-ink-dim">Speed</span>
                          <div className="grid grid-cols-4 border border-line bg-panel">
                            {[0.25, 0.5, 1, 2].map((spd) => (
                              <button
                                key={spd}
                                type="button"
                                onClick={() => setAnimSpeed(spd)}
                                className={`py-1 text-[10px] font-mono transition-colors cursor-pointer ${
                                  animSpeed === spd
                                    ? 'bg-accent text-white'
                                    : 'text-ink-muted hover:text-ink'
                                }`}
                              >
                                {spd}×
                              </button>
                            ))}
                          </div>
                        </div>

                        <div className="flex flex-col gap-1">
                          <span className="text-[10px] text-ink-dim">Quat Order</span>
                          <div className="grid grid-cols-3 border border-line bg-panel">
                            {(
                              [
                                { id: 'auto', label: 'Auto' },
                                { id: 'wxyz', label: 'WXYZ' },
                                { id: 'xyzw', label: 'XYZW' },
                              ] as { id: QuatOrder; label: string }[]
                            ).map((opt) => (
                              <button
                                key={opt.id}
                                type="button"
                                onClick={() => setQuatOrder(opt.id)}
                                className={`py-1 text-[10px] font-mono transition-colors cursor-pointer ${
                                  quatOrder === opt.id
                                    ? 'bg-accent text-white'
                                    : 'text-ink-muted hover:text-ink'
                                }`}
                              >
                                {opt.label}
                              </button>
                            ))}
                          </div>
                        </div>
                      </div>

                      {activeClip?.decoded && (
                        <p className="text-[10.5px] font-mono text-ink-muted leading-relaxed border-t border-line pt-2">
                          {activeClip.decoded.note}
                        </p>
                      )}
                    </div>

                    {!activeModel.skeletonNodes && !(activeModel.motionClips?.length) && (
                      <div className="px-2.5 py-2 border border-warn/40 bg-warn/10 text-[11px] text-ink leading-relaxed">
                        No skeleton hierarchy was detected in this model, so clip playback cannot move joints yet.
                      </div>
                    )}

                    {/* Available Clips List */}
                    <div className="flex flex-col gap-1.5">
                      <div className="flex items-center justify-between text-[11px] text-ink-muted">
                        <span>Available Animations</span>
                        <span className="font-mono text-ink-dim tabular-nums">
                          {availableClips.length}
                        </span>
                      </div>
                      <div className="flex flex-col gap-1.5">
                        {availableClips.map((clip) => {
                          const isSelected = clip.index === activeClipIndex;
                          const dec = clip.decoded;
                          const durFrames = dec?.totalFrames ?? clip.durationFrames;
                          const fps = clip.fps > 0 && clip.fps <= 240 ? clip.fps : 30;
                          const sec = (durFrames / fps).toFixed(2);
                          const trackCount = dec?.tracks.length ?? 0;
                          return (
                            <button
                              key={clip.index}
                              type="button"
                              onClick={() => handleSelectAndPlayClip(clip.index, true)}
                              className={`w-full text-left p-2.5 border transition-colors cursor-pointer flex items-center justify-between gap-2 ${
                                isSelected
                                  ? 'border-accent bg-surface'
                                  : 'border-line bg-canvas hover:border-line-strong'
                              }`}
                            >
                              <div className="min-w-0">
                                <div className="flex items-center gap-1.5">
                                  <span className="text-xs font-semibold font-mono text-ink">
                                    Clip #{String(clip.index).padStart(2, '0')}
                                  </span>
                                  {isSelected && isAnimPlaying && (
                                    <span className="text-[9.5px] font-mono text-accent">
                                      Playing
                                    </span>
                                  )}
                                </div>
                                <div className="mt-0.5 text-[10.5px] font-mono text-ink-dim tabular-nums truncate">
                                  {durFrames}f · {sec}s · {fps}fps ·{' '}
                                  {trackCount > 0
                                    ? `${trackCount} trk (${dec?.detectedQuatOrder.toUpperCase()})`
                                    : `${clip.nodeCount} nodes`}
                                </div>
                              </div>
                              {isSelected && isAnimPlaying ? (
                                <Pause className="w-3.5 h-3.5 text-accent shrink-0" aria-hidden="true" />
                              ) : (
                                <Play className="w-3.5 h-3.5 text-ink-muted shrink-0" aria-hidden="true" />
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </>
                )}
              </>
            )}

            {/* TAB: BINARY MESH PROBE */}
            {drawerTab === 'probe' && activeSubMesh && (
              <>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-medium text-ink">Sub-Mesh</span>
                  <button
                    type="button"
                    onClick={handleCopyModelHex}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 text-[10.5px] font-mono border border-line-strong bg-canvas text-ink hover:border-accent transition-colors cursor-pointer"
                  >
                    {copiedHex ? (
                      <>
                        <Check className="w-3 h-3 text-ok" aria-hidden="true" />
                        Copied
                      </>
                    ) : (
                      <>
                        <Copy className="w-3 h-3" aria-hidden="true" />
                        Copy Model Hex
                      </>
                    )}
                  </button>
                </div>

                {/* Sub-mesh selector */}
                <div className="flex flex-wrap gap-1">
                  {activeModel.subMeshes.map((sub) => (
                    <button
                      key={sub.id}
                      type="button"
                      onClick={() => setActiveSubMeshId(sub.id)}
                      className={`px-2 py-1 text-[10.5px] font-mono border transition-colors cursor-pointer ${
                        sub.id === activeSubMesh.id
                          ? 'border-accent bg-surface-hover text-ink'
                          : 'border-line bg-canvas text-ink-dim hover:text-ink'
                      }`}
                    >
                      {sub.name}
                    </button>
                  ))}
                </div>

                <div className="text-[11px] font-mono text-ink-muted tabular-nums border-b border-line pb-2">
                  Magic: {activeModel.diagnostics.magicAscii} ({activeModel.diagnostics.magicHex}) ·{' '}
                  {formatBytes(activeModel.byteLength)} · Entropy {activeModel.diagnostics.entropy.toFixed(2)}
                </div>

                {activeSubMesh.directGeometry ? (
                  <p className="text-xs text-ink-muted leading-relaxed">
                    Loaded directly from Wavefront OBJ geometry ({activeSubMesh.vertexCount.toLocaleString()} vertices,{' '}
                    {activeSubMesh.triangleCount.toLocaleString()} triangles).
                  </p>
                ) : (
                  <div className="flex flex-col gap-3">
                    {activeSubMesh.statusNote && (
                      <div
                        className={`px-2.5 py-2 border text-[11px] leading-relaxed ${
                          activeSubMesh.status === 'ok'
                            ? 'border-line bg-canvas text-ink-muted'
                            : 'border-warn/40 bg-warn/10 text-ink'
                        }`}
                      >
                        {activeSubMesh.statusNote}
                      </div>
                    )}

                    {/* Quick Candidate Jumper */}
                    {activeModel.diagnostics.candidates.length > 1 && (
                      <div className="flex flex-col gap-1">
                        <span className="text-[11px] text-ink-muted">Detected Buffer Candidates</span>
                        <select
                          value=""
                          onChange={(e) => {
                            const idx = parseInt(e.target.value, 10);
                            const cand = activeModel.diagnostics.candidates[idx];
                            if (cand) {
                              onUpdateSubMeshProbe(activeModel.id, activeSubMesh.id, cand.probe);
                            }
                          }}
                          className="w-full px-2 py-1.5 text-[11px] font-mono bg-canvas border border-line text-ink focus:outline-none focus:border-accent"
                        >
                          <option value="">Jump to candidate region...</option>
                          {activeModel.diagnostics.candidates.map((c, idx) => (
                            <option key={idx} value={idx}>
                              #{idx + 1} · {c.label}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}

                    {/* Vertex Offset & Count */}
                    <div className="grid grid-cols-2 gap-2">
                      <label className="flex flex-col gap-1 text-[11px] text-ink-muted">
                        Vertex Offset (hex)
                        <input
                          type="text"
                          defaultValue={formatHexOffset(activeSubMesh.probe.vertexOffset)}
                          key={`voff-${activeSubMesh.id}-${activeSubMesh.probe.vertexOffset}`}
                          onBlur={(e) => {
                            const v = parseOffsetInput(e.target.value);
                            if (v !== null) {
                              onUpdateSubMeshProbe(activeModel.id, activeSubMesh.id, { vertexOffset: v });
                            }
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                          }}
                          className="px-2 py-1 text-[11px] font-mono bg-canvas border border-line text-ink tabular-nums focus:outline-none focus:border-accent"
                        />
                      </label>
                      <label className="flex flex-col gap-1 text-[11px] text-ink-muted">
                        Vertex Count
                        <input
                          type="number"
                          min={3}
                          max={200000}
                          value={activeSubMesh.probe.vertexCount}
                          onChange={(e) => {
                            const v = parseInt(e.target.value, 10);
                            if (Number.isFinite(v) && v >= 3) {
                              onUpdateSubMeshProbe(activeModel.id, activeSubMesh.id, { vertexCount: v });
                            }
                          }}
                          className="px-2 py-1 text-[11px] font-mono bg-canvas border border-line text-ink tabular-nums focus:outline-none focus:border-accent"
                        />
                      </label>
                    </div>

                    {/* Stride Presets */}
                    <div className="flex flex-col gap-1">
                      <div className="flex items-center justify-between text-[11px] text-ink-muted">
                        <span>Vertex Stride</span>
                        <span className="font-mono text-ink tabular-nums">
                          {activeSubMesh.probe.vertexStride} B
                        </span>
                      </div>
                      <div className="grid grid-cols-5 gap-1">
                        {STRIDE_PRESETS.map((st) => (
                          <button
                            key={st}
                            type="button"
                            onClick={() =>
                              onUpdateSubMeshProbe(activeModel.id, activeSubMesh.id, { vertexStride: st })
                            }
                            className={`py-1 text-[10.5px] font-mono border cursor-pointer tabular-nums ${
                              activeSubMesh.probe.vertexStride === st
                                ? 'border-accent bg-surface-hover text-ink'
                                : 'border-line bg-canvas text-ink-dim hover:text-ink'
                            }`}
                          >
                            {st}
                          </button>
                        ))}
                      </div>
                    </div>

                    {/* UV / Normal Offsets */}
                    <div className="grid grid-cols-2 gap-2">
                      <label className="flex flex-col gap-1 text-[11px] text-ink-muted">
                        Normal Offset (blank=auto)
                        <input
                          type="text"
                          defaultValue={
                            activeSubMesh.probe.normalOffset !== null
                              ? String(activeSubMesh.probe.normalOffset)
                              : ''
                          }
                          key={`noff-${activeSubMesh.id}-${activeSubMesh.probe.normalOffset}`}
                          onBlur={(e) => {
                            const raw = e.target.value.trim();
                            onUpdateSubMeshProbe(activeModel.id, activeSubMesh.id, {
                              normalOffset: raw === '' ? null : parseOffsetInput(raw),
                            });
                          }}
                          className="px-2 py-1 text-[11px] font-mono bg-canvas border border-line text-ink tabular-nums focus:outline-none focus:border-accent"
                        />
                      </label>
                      <label className="flex flex-col gap-1 text-[11px] text-ink-muted">
                        UV Offset (blank=none)
                        <input
                          type="text"
                          defaultValue={
                            activeSubMesh.probe.uvOffset !== null
                              ? String(activeSubMesh.probe.uvOffset)
                              : ''
                          }
                          key={`uoff-${activeSubMesh.id}-${activeSubMesh.probe.uvOffset}`}
                          onBlur={(e) => {
                            const raw = e.target.value.trim();
                            onUpdateSubMeshProbe(activeModel.id, activeSubMesh.id, {
                              uvOffset: raw === '' ? null : parseOffsetInput(raw),
                            });
                          }}
                          className="px-2 py-1 text-[11px] font-mono bg-canvas border border-line text-ink tabular-nums focus:outline-none focus:border-accent"
                        />
                      </label>
                    </div>

                    {/* Index Buffer Offset & Count */}
                    <div className="grid grid-cols-2 gap-2">
                      <label className="flex flex-col gap-1 text-[11px] text-ink-muted">
                        Index Offset (blank=seq)
                        <input
                          type="text"
                          defaultValue={
                            activeSubMesh.probe.indexOffset !== null
                              ? formatHexOffset(activeSubMesh.probe.indexOffset)
                              : ''
                          }
                          key={`ioff-${activeSubMesh.id}-${activeSubMesh.probe.indexOffset}`}
                          onBlur={(e) => {
                            const raw = e.target.value.trim();
                            onUpdateSubMeshProbe(activeModel.id, activeSubMesh.id, {
                              indexOffset: raw === '' ? null : parseOffsetInput(raw),
                            });
                          }}
                          className="px-2 py-1 text-[11px] font-mono bg-canvas border border-line text-ink tabular-nums focus:outline-none focus:border-accent"
                        />
                      </label>
                      <label className="flex flex-col gap-1 text-[11px] text-ink-muted">
                        Index Count
                        <input
                          type="number"
                          min={0}
                          max={400000}
                          value={activeSubMesh.probe.indexCount}
                          onChange={(e) => {
                            const v = parseInt(e.target.value, 10);
                            if (Number.isFinite(v) && v >= 0) {
                              onUpdateSubMeshProbe(activeModel.id, activeSubMesh.id, { indexCount: v });
                            }
                          }}
                          className="px-2 py-1 text-[11px] font-mono bg-canvas border border-line text-ink tabular-nums focus:outline-none focus:border-accent"
                        />
                      </label>
                    </div>

                    {/* Topology, Endianness, Axis */}
                    <div className="grid grid-cols-2 gap-2">
                      <div className="flex border border-line bg-canvas">
                        {(
                          [
                            { id: 'triangles', label: 'Tri List' },
                            { id: 'tristrip', label: 'Tri Strip' },
                          ] as { id: MeshTopology; label: string }[]
                        ).map((t) => (
                          <button
                            key={t.id}
                            type="button"
                            onClick={() =>
                              onUpdateSubMeshProbe(activeModel.id, activeSubMesh.id, { topology: t.id })
                            }
                            className={`flex-1 py-1 text-[10.5px] font-mono cursor-pointer ${
                              activeSubMesh.probe.topology === t.id
                                ? 'bg-surface-hover text-ink'
                                : 'text-ink-dim hover:text-ink'
                            }`}
                          >
                            {t.label}
                          </button>
                        ))}
                      </div>
                      <div className="flex border border-line bg-canvas">
                        {[
                          { le: true, label: 'LE' },
                          { le: false, label: 'BE' },
                        ].map((en) => (
                          <button
                            key={en.label}
                            type="button"
                            onClick={() =>
                              onUpdateSubMeshProbe(activeModel.id, activeSubMesh.id, {
                                littleEndian: en.le,
                              })
                            }
                            className={`flex-1 py-1 text-[10.5px] font-mono cursor-pointer ${
                              activeSubMesh.probe.littleEndian === en.le
                                ? 'bg-surface-hover text-ink'
                                : 'text-ink-dim hover:text-ink'
                            }`}
                          >
                            {en.label}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="flex border border-line bg-canvas">
                      {(
                        [
                          { id: 'yup', label: 'Y-Up' },
                          { id: 'zup_neg', label: 'Z-Up (-Y)' },
                          { id: 'zup_pos', label: 'Z-Up (+Y)' },
                        ] as { id: AxisOrientation; label: string }[]
                      ).map((ax) => (
                        <button
                          key={ax.id}
                          type="button"
                          onClick={() =>
                            onUpdateSubMeshProbe(activeModel.id, activeSubMesh.id, {
                              axisOrientation: ax.id,
                            })
                          }
                          className={`flex-1 py-1 text-[10.5px] font-mono cursor-pointer ${
                            activeSubMesh.probe.axisOrientation === ax.id
                              ? 'bg-surface-hover text-ink'
                              : 'text-ink-dim hover:text-ink'
                          }`}
                        >
                          {ax.label}
                        </button>
                      ))}
                    </div>

                    <button
                      type="button"
                      onClick={() => onResetSubMeshProbe(activeModel.id, activeSubMesh.id)}
                      className="inline-flex items-center justify-center gap-1.5 py-1.5 text-[11px] font-medium border border-line-strong bg-canvas text-ink hover:border-accent transition-colors cursor-pointer"
                    >
                      <RotateCcw className="w-3 h-3" aria-hidden="true" />
                      Reset Probe to Auto-Detected
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        </aside>
      )}
    </div>
  );
};

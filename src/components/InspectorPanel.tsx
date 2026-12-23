import React, { useMemo, useState, useEffect } from 'react';
import {
  X,
  Download,
  RotateCcw,
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  Copy,
  Check,
} from 'lucide-react';
import {
  ChannelMask,
  ClutOrder,
  DecodeParams,
  MatteMode,
  PaletteFormat,
  PixelFormat,
  SourceArchive,
  SwizzleMode,
  TextureEntry,
} from '../types/txb';
import { estimatePixelByteLength, getBytesPerPixel, imageDataToDataUrl } from '../lib/decoders';
import { formatBytes, formatHexOffset } from '../lib/parsers';
import { measureXboxSwizzleSmoothness, SwizzleSampleKind } from '../lib/unswizzle';

export type InspectorTab = 'preview' | 'overrides' | 'hex';

interface InspectorPanelProps {
  entry: TextureEntry | null;
  archive: SourceArchive | null;
  activeTab: InspectorTab;
  onChangeTab: (tab: InspectorTab) => void;
  matteMode: MatteMode;
  onChangeMatte: (mode: MatteMode) => void;
  pixelated: boolean;
  onTogglePixelated: () => void;
  onUpdateParams: (entryId: string, next: Partial<DecodeParams>) => void;
  onResetParams: (entryId: string) => void;
  onDownloadPng: (entry: TextureEntry) => void;
  onClose: () => void;
}

const PIXEL_FORMATS: { value: PixelFormat; label: string }[] = [
  { value: 'DXT1', label: 'DXT1 / BC1 (4 bpp)' },
  { value: 'DXT3', label: 'DXT3 / BC2 (8 bpp)' },
  { value: 'DXT5', label: 'DXT5 / BC3 (8 bpp)' },
  { value: 'RGBA8888', label: 'RGBA8888 (32 bpp)' },
  { value: 'BGRA8888', label: 'BGRA8888 / Xbox A8R8G8B8 (32 bpp)' },
  { value: 'BGRX8888', label: 'BGRX8888 / Xbox X8R8G8B8 (32 bpp)' },
  { value: 'ABGR8888', label: 'ABGR8888 (32 bpp)' },
  { value: 'RGB888', label: 'RGB888 (24 bpp)' },
  { value: 'BGR888', label: 'BGR888 (24 bpp)' },
  { value: 'RGB565', label: 'RGB565 (16 bpp)' },
  { value: 'ARGB1555', label: 'ARGB1555 / Xbox A1R5G5B5 (16 bpp)' },
  { value: 'RGBA5551', label: 'RGBA5551 (16 bpp)' },
  { value: 'ABGR1555', label: 'ABGR1555 / PS2 (16 bpp)' },
  { value: 'ARGB4444', label: 'ARGB4444 / Xbox A4R4G4B4 (16 bpp)' },
  { value: 'RGBA4444', label: 'RGBA4444 (16 bpp)' },
  { value: 'INDEXED8', label: 'Indexed 8-bit / P8 (CLUT)' },
  { value: 'INDEXED4', label: 'Indexed 4-bit (CLUT)' },
  { value: 'LA88', label: 'Luminance + Alpha (16 bpp)' },
  { value: 'L8', label: 'Luminance L8 (8 bpp)' },
  { value: 'A8', label: 'Alpha A8 (8 bpp)' },
];

const PALETTE_FORMATS: { value: PaletteFormat; label: string }[] = [
  { value: 'RGBA8888', label: 'RGBA8888' },
  { value: 'BGRA8888', label: 'BGRA8888 (Xbox A8R8G8B8)' },
  { value: 'ARGB1555', label: 'ARGB1555 (Xbox)' },
  { value: 'ABGR1555', label: 'ABGR1555 (PS2)' },
  { value: 'RGBA5551', label: 'RGBA5551' },
  { value: 'RGB565', label: 'RGB565' },
  { value: 'ARGB4444', label: 'ARGB4444 (Xbox)' },
  { value: 'RGBA4444', label: 'RGBA4444' },
  { value: 'RGB888', label: 'RGB888' },
];

const CHANNEL_MASKS: ChannelMask[] = ['RGBA', 'RGB', 'R', 'G', 'B', 'A'];
const ZOOM_LEVELS: (number | 'fit')[] = ['fit', 1, 2, 4, 8];
const POW2_DIMS = [32, 64, 128, 256, 512];

function parseOffsetInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^0x[0-9a-f]+$/i.test(trimmed)) {
    const val = parseInt(trimmed, 16);
    return Number.isFinite(val) && val >= 0 ? val : null;
  }
  if (/^\d+$/.test(trimmed)) {
    const val = parseInt(trimmed, 10);
    return Number.isFinite(val) && val >= 0 ? val : null;
  }
  return null;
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

export const InspectorPanel: React.FC<InspectorPanelProps> = ({
  entry,
  archive,
  activeTab,
  onChangeTab,
  matteMode,
  onChangeMatte,
  pixelated,
  onTogglePixelated,
  onUpdateParams,
  onResetParams,
  onDownloadPng,
  onClose,
}) => {
  const [channelMask, setChannelMask] = useState<ChannelMask>('RGBA');
  const [zoom, setZoom] = useState<number | 'fit'>('fit');
  const [hexStart, setHexStart] = useState(0);
  const [hexJumpInput, setHexJumpInput] = useState('0x0000');
  const [pixelOffsetText, setPixelOffsetText] = useState('0x0000');
  const [paletteOffsetText, setPaletteOffsetText] = useState('0x0000');
  const [copiedHeader, setCopiedHeader] = useState(false);

  const handleCopyHeaderHex = async () => {
    if (!archive) return;
    const bytes = new Uint8Array(archive.buffer);
    const len = Math.min(128, bytes.length);
    const lines: string[] = [
      `File: ${archive.name} (${archive.byteLength} bytes / ${formatHexOffset(archive.byteLength)})`,
    ];
    for (let r = 0; r < len; r += 16) {
      const slice = bytes.subarray(r, Math.min(r + 16, len));
      const hex = Array.from(slice)
        .map((b) => b.toString(16).toUpperCase().padStart(2, '0'))
        .join(' ');
      const asc = Array.from(slice)
        .map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : '.'))
        .join('');
      lines.push(`${r.toString(16).toUpperCase().padStart(4, '0')}: ${hex.padEnd(47, ' ')}  ${asc}`);
    }
    if (archive.diagnostics?.txrbOffsets && archive.diagnostics.txrbOffsets.length > 0) {
      const offs = archive.diagnostics.txrbOffsets;
      lines.push(
        `TXRB Headers (${offs.length}): ${offs
          .slice(0, 24)
          .map((o) => formatHexOffset(o))
          .join(', ')}${offs.length > 24 ? ' ...' : ''}`
      );
    }
    // Walk Smilebit JSRF MULT/NORM section chains so hidden sub-sections can be inspected
    if (
      bytes.length >= 0x30 &&
      ((bytes[0] === 0x4d && bytes[1] === 0x55 && bytes[2] === 0x4c && bytes[3] === 0x54) ||
        (bytes[0] === 0x4e && bytes[1] === 0x4f && bytes[2] === 0x52 && bytes[3] === 0x4d))
    ) {
      const dv = new DataView(archive.buffer);
      const count = dv.getUint32(4, true);
      const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
      lines.push(`${magic} Sections (declared=${count}):`);
      let descOff = 0x10;
      for (let i = 0; i < Math.min(count, 16) && descOff + 0x10 <= bytes.length; i++) {
        const dataRel = dv.getUint32(descOff, true);
        const nextRel = dv.getUint32(descOff + 4, true);
        const dataSize = dv.getUint32(descOff + 8, true);
        const start = dataRel;
        const subMagic =
          start + 4 <= bytes.length
            ? String.fromCharCode(bytes[start], bytes[start + 1], bytes[start + 2], bytes[start + 3]).replace(
                /[^\x20-\x7E]/g,
                '.'
              )
            : '';
        lines.push(
          `  [${i}] desc=${formatHexOffset(descOff)} data=${formatHexOffset(start)} size=${formatHexOffset(dataSize)} (${dataSize}B) next=${formatHexOffset(nextRel)} magic="${subMagic}"`
        );
        const dumpEnd = Math.min(bytes.length, start + Math.min(dataSize, 96));
        for (let r = start; r < dumpEnd; r += 16) {
          const slice = bytes.subarray(r, Math.min(r + 16, dumpEnd));
          const hex = Array.from(slice)
            .map((b) => b.toString(16).toUpperCase().padStart(2, '0'))
            .join(' ');
          const asc = Array.from(slice)
            .map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : '.'))
            .join('');
          lines.push(`    ${r.toString(16).toUpperCase().padStart(6, '0')}: ${hex.padEnd(47, ' ')}  ${asc}`);
        }
        if (i + 1 >= count || nextRel === 0 || nextRel <= descOff || nextRel + 0x10 > bytes.length) break;
        descOff = nextRel;
      }
    }
    if (entry) {
      lines.push(
        `Selected Entry: ${entry.name} (${entry.containerType}, ${entry.params.width}x${entry.params.height}, ${entry.params.pixelFormat}, swizzle=${entry.params.swizzleMode}, hdr=${formatHexOffset(entry.headerOffset)}, px=${formatHexOffset(entry.params.pixelOffset)}, mips=${entry.mipmapCount})`
      );
      if (entry.headerOffset > 0x10) {
        const eStart = entry.headerOffset;
        const eEnd = Math.min(bytes.length, eStart + 96);
        for (let r = eStart; r < eEnd; r += 16) {
          const slice = bytes.subarray(r, Math.min(r + 16, eEnd));
          const hex = Array.from(slice)
            .map((b) => b.toString(16).toUpperCase().padStart(2, '0'))
            .join(' ');
          const asc = Array.from(slice)
            .map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : '.'))
            .join('');
          lines.push(`${r.toString(16).toUpperCase().padStart(6, '0')}: ${hex.padEnd(47, ' ')}  ${asc}`);
        }
      }
      if (entry.params.pixelByteLength >= 0x100) {
        const midStart =
          Math.floor((entry.params.pixelOffset + entry.params.pixelByteLength / 2) / 16) * 16;
        const midEnd = Math.min(bytes.length, midStart + 32);
        if (midStart < midEnd) {
          lines.push(`Midpoint @ ${formatHexOffset(midStart)}:`);
          for (let r = midStart; r < midEnd; r += 16) {
            const slice = bytes.subarray(r, Math.min(r + 16, midEnd));
            const hex = Array.from(slice)
              .map((b) => b.toString(16).toUpperCase().padStart(2, '0'))
              .join(' ');
            const asc = Array.from(slice)
              .map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : '.'))
              .join('');
            lines.push(`${r.toString(16).toUpperCase().padStart(6, '0')}: ${hex.padEnd(47, ' ')}  ${asc}`);
          }
        }
      }
      const bpp = getBytesPerPixel(entry.params.pixelFormat);
      if (bpp >= 1 && entry.containerType === 'TXRB') {
        const kind: SwizzleSampleKind =
          entry.params.pixelFormat === 'BGRA8888' || entry.params.pixelFormat === 'BGRX8888'
            ? 'bgrx4'
            : entry.params.pixelFormat === 'RGB565'
            ? 'rgb565'
            : entry.params.pixelFormat === 'ARGB1555'
            ? 'argb1555'
            : entry.params.pixelFormat === 'ARGB4444'
            ? 'argb4444'
            : 'raw';
        const pxSlice = bytes.subarray(
          entry.params.pixelOffset,
          Math.min(bytes.length, entry.params.pixelOffset + entry.params.pixelByteLength)
        );
        const tv = measureXboxSwizzleSmoothness(
          pxSlice,
          entry.params.width,
          entry.params.height,
          bpp,
          kind
        );
        lines.push(
          `Swizzle TV: linear=${tv.linearScore.toFixed(2)}, morton=${tv.mortonScore.toFixed(2)}, rec=${tv.recommended}`
        );
      }
      if (entry.statusNote) {
        lines.push(`Note: ${entry.statusNote}`);
      }
    }
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      setCopiedHeader(true);
      window.setTimeout(() => setCopiedHeader(false), 2000);
    } catch {
      // Clipboard fallback ignored if blocked by browser policy
    }
  };

  useEffect(() => {
    if (!entry) return;
    setPixelOffsetText(formatHexOffset(entry.params.pixelOffset));
    setPaletteOffsetText(formatHexOffset(entry.params.paletteOffset));
    setHexStart(Math.max(0, Math.floor(entry.headerOffset / 16) * 16));
    setHexJumpInput(formatHexOffset(entry.headerOffset));
    setChannelMask('RGBA');
  }, [entry?.id]);

  useEffect(() => {
    if (!entry) return;
    setPixelOffsetText(formatHexOffset(entry.params.pixelOffset));
    setPaletteOffsetText(formatHexOffset(entry.params.paletteOffset));
  }, [entry?.params.pixelOffset, entry?.params.paletteOffset]);

  const maskedPreviewUrl = useMemo(() => {
    if (!entry?.imageData) return null;
    if (channelMask === 'RGBA') return entry.previewUrl;
    return imageDataToDataUrl(entry.imageData, channelMask);
  }, [entry?.imageData, entry?.previewUrl, channelMask]);

  const hexRows = useMemo(() => {
    if (!archive || !entry) return [];
    const bytes = new Uint8Array(archive.buffer);
    const rows: {
      offset: number;
      cells: { byte: number | null; kind: 'header' | 'pixel' | 'palette' | 'none' }[];
      ascii: string;
    }[] = [];

    const hdrStart = entry.headerOffset;
    const hdrEnd = hdrStart + entry.headerByteLength;
    const pixStart = entry.params.pixelOffset;
    const pixEnd = pixStart + entry.params.pixelByteLength;
    const palStart = entry.params.paletteOffset;
    const isIndexed =
      entry.params.pixelFormat === 'INDEXED8' || entry.params.pixelFormat === 'INDEXED4';
    const palEntryBytes =
      entry.params.paletteFormat === 'RGBA8888' || entry.params.paletteFormat === 'BGRA8888'
        ? 4
        : entry.params.paletteFormat === 'RGB888'
        ? 3
        : 2;
    const palEnd = isIndexed ? palStart + entry.params.paletteEntries * palEntryBytes : palStart;

    const totalRows = 32; // 512-byte window
    const base = Math.max(0, Math.min(hexStart, Math.max(0, bytes.length - 16)));

    for (let r = 0; r < totalRows; r++) {
      const rowOff = base + r * 16;
      if (rowOff >= bytes.length) break;
      const cells: { byte: number | null; kind: 'header' | 'pixel' | 'palette' | 'none' }[] = [];
      let ascii = '';

      for (let c = 0; c < 16; c++) {
        const abs = rowOff + c;
        if (abs >= bytes.length) {
          cells.push({ byte: null, kind: 'none' });
          ascii += ' ';
        } else {
          const val = bytes[abs];
          let kind: 'header' | 'pixel' | 'palette' | 'none' = 'none';
          if (abs >= hdrStart && abs < hdrEnd) kind = 'header';
          else if (isIndexed && abs >= palStart && abs < palEnd) kind = 'palette';
          else if (abs >= pixStart && abs < pixEnd) kind = 'pixel';
          cells.push({ byte: val, kind });
          ascii += val >= 32 && val < 127 ? String.fromCharCode(val) : '.';
        }
      }
      rows.push({ offset: rowOff, cells, ascii });
    }
    return rows;
  }, [archive, entry, hexStart]);

  if (!entry || !archive) {
    return (
      <aside className="w-full lg:w-[380px] xl:w-[400px] bg-panel border-l border-line flex flex-col shrink-0">
        <div className="h-11 px-4 border-b border-line flex items-center justify-between">
          <span className="text-xs font-semibold text-ink">Inspector</span>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Inspector"
            className="text-ink-dim hover:text-ink cursor-pointer"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
        <div className="flex-1 flex items-center justify-center p-8 text-center">
          <p className="text-xs text-ink-muted">
            Select a texture card to inspect its channels, adjust decode overrides, or browse its hex header.
          </p>
        </div>
      </aside>
    );
  }

  const isEmbedded = entry.params.pixelFormat === 'EMBEDDED';
  const isIndexed =
    entry.params.pixelFormat === 'INDEXED8' || entry.params.pixelFormat === 'INDEXED4';
  const isDxt =
    entry.params.pixelFormat === 'DXT1' ||
    entry.params.pixelFormat === 'DXT3' ||
    entry.params.pixelFormat === 'DXT5';

  const jumpHex = (target: number) => {
    const aligned = Math.max(0, Math.floor(Math.min(target, archive.byteLength - 1) / 16) * 16);
    setHexStart(aligned);
    setHexJumpInput(formatHexOffset(aligned));
  };

  const applyPixelOffsetText = (raw: string) => {
    setPixelOffsetText(raw);
    const parsed = parseOffsetInput(raw);
    if (parsed !== null && parsed < archive.byteLength) {
      onUpdateParams(entry.id, { pixelOffset: parsed });
    }
  };

  const applyPaletteOffsetText = (raw: string) => {
    setPaletteOffsetText(raw);
    const parsed = parseOffsetInput(raw);
    if (parsed !== null && parsed < archive.byteLength) {
      onUpdateParams(entry.id, { paletteOffset: parsed });
    }
  };

  return (
    <aside className="w-full lg:w-[380px] xl:w-[400px] bg-panel border-t lg:border-t-0 lg:border-l border-line flex flex-col shrink-0 min-h-0 max-h-[85vh] lg:max-h-none">
      {/* Header */}
      <div className="px-4 py-3 border-b border-line flex items-start justify-between gap-3 shrink-0">
        <div className="min-w-0">
          <h2 className="text-xs font-semibold font-mono text-ink truncate" title={entry.name}>
            {entry.name}
          </h2>
          <p className="mt-0.5 text-[11px] font-mono text-ink-muted tabular-nums">
            {entry.containerType} · {entry.params.width}×{entry.params.height} ·{' '}
            {formatHexOffset(entry.headerOffset)}
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close Inspector"
          className="text-ink-dim hover:text-ink transition-colors shrink-0 cursor-pointer"
        >
          <X className="w-4 h-4" aria-hidden="true" />
        </button>
      </div>

      {/* Tabs */}
      <div className="grid grid-cols-3 border-b border-line bg-canvas shrink-0">
        {(
          [
            { id: 'preview', label: 'Preview' },
            { id: 'overrides', label: 'Overrides' },
            { id: 'hex', label: 'Hex Dump' },
          ] as { id: InspectorTab; label: string }[]
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => onChangeTab(tab.id)}
            className={`py-2.5 text-xs font-medium border-b-2 transition-colors cursor-pointer whitespace-nowrap ${
              activeTab === tab.id
                ? 'border-accent text-ink bg-panel'
                : 'border-transparent text-ink-muted hover:text-ink'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* Body */}
      <div className="flex-1 overflow-y-auto p-4 min-h-0">
        {entry.statusNote && (
          <div
            className={`mb-4 px-3 py-2 border text-xs leading-relaxed flex items-start gap-2 ${
              entry.status === 'ok'
                ? 'border-line bg-surface text-ink-muted'
                : 'border-warn/40 bg-warn/10 text-ink'
            }`}
          >
            {entry.status !== 'ok' && (
              <AlertTriangle className="w-3.5 h-3.5 text-warn shrink-0 mt-0.5" aria-hidden="true" />
            )}
            <span>{entry.statusNote}</span>
          </div>
        )}

        {/* TAB 1: PREVIEW */}
        {activeTab === 'preview' && (
          <div className="flex flex-col gap-4">
            <div
              className={`w-full h-64 border border-line overflow-auto flex items-center justify-center p-4 ${getMatteClass(
                matteMode
              )}`}
            >
              {maskedPreviewUrl ? (
                <img
                  src={maskedPreviewUrl}
                  alt={entry.name}
                  referrerPolicy="no-referrer"
                  style={
                    zoom === 'fit'
                      ? undefined
                      : {
                          width: entry.params.width * zoom,
                          height: entry.params.height * zoom,
                          maxWidth: 'none',
                          maxHeight: 'none',
                        }
                  }
                  className={`${
                    zoom === 'fit' ? 'max-w-full max-h-full object-contain' : 'shrink-0'
                  } ${pixelated ? 'pixelated' : ''}`}
                />
              ) : (
                <span className="text-xs font-mono text-ink-muted">No preview available</span>
              )}
            </div>

            {/* Channel Mask + Zoom Controls */}
            <div className="flex flex-col gap-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-ink-muted">Channels</span>
                <div className="flex border border-line bg-canvas">
                  {CHANNEL_MASKS.map((ch) => (
                    <button
                      key={ch}
                      type="button"
                      onClick={() => setChannelMask(ch)}
                      className={`px-2 py-1 text-[11px] font-mono transition-colors cursor-pointer ${
                        channelMask === ch
                          ? 'bg-surface-hover text-ink'
                          : 'text-ink-dim hover:text-ink'
                      }`}
                    >
                      {ch}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-ink-muted">Zoom</span>
                <div className="flex border border-line bg-canvas">
                  {ZOOM_LEVELS.map((z) => (
                    <button
                      key={String(z)}
                      type="button"
                      onClick={() => setZoom(z)}
                      className={`px-2 py-1 text-[11px] font-mono transition-colors cursor-pointer ${
                        zoom === z
                          ? 'bg-surface-hover text-ink'
                          : 'text-ink-dim hover:text-ink'
                      }`}
                    >
                      {z === 'fit' ? 'Fit' : `${z}×`}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-ink-muted">Background</span>
                <div className="flex border border-line bg-canvas">
                  {(['checker', 'dark', 'light', 'magenta'] as MatteMode[]).map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => onChangeMatte(m)}
                      className={`px-2 py-1 text-[11px] capitalize transition-colors cursor-pointer ${
                        matteMode === m
                          ? 'bg-surface-hover text-ink'
                          : 'text-ink-dim hover:text-ink'
                      }`}
                    >
                      {m}
                    </button>
                  ))}
                </div>
              </div>

              <label className="flex items-center justify-between text-[11px] text-ink-muted pt-1 cursor-pointer select-none">
                <span>Nearest-neighbor (crisp pixels)</span>
                <input
                  type="checkbox"
                  checked={pixelated}
                  onChange={onTogglePixelated}
                  className="accent-accent w-3.5 h-3.5 cursor-pointer"
                />
              </label>
            </div>

            {/* Metadata property list */}
            <div className="border-t border-line pt-3">
              <h3 className="text-xs font-semibold text-ink mb-2">Texture Properties</h3>
              <dl className="divide-y divide-line text-xs font-mono tabular-nums">
                {[
                  ['Source', archive.name],
                  ['Container', entry.containerType],
                  ['Format', entry.params.pixelFormat],
                  ['Dimensions', `${entry.params.width} × ${entry.params.height} px`],
                  ['Header Offset', formatHexOffset(entry.headerOffset)],
                  ['Pixel Offset', formatHexOffset(entry.params.pixelOffset)],
                  [
                    'Payload Size',
                    formatBytes(entry.embeddedByteLength ?? entry.params.pixelByteLength),
                  ],
                  ['Mipmaps', String(entry.mipmapCount)],
                  ...(isIndexed
                    ? [
                        ['Palette Offset', formatHexOffset(entry.params.paletteOffset)],
                        [
                          'Palette',
                          `${entry.params.paletteFormat} · ${entry.params.paletteEntries} colors`,
                        ],
                        ['CLUT Order', entry.params.clutOrder === 'ps2_csm1' ? 'PS2 CSM1' : 'Linear'],
                      ]
                    : []),
                  [
                    'Unswizzle',
                    entry.params.swizzleMode === 'psp_16x8'
                      ? 'PSP 16×8'
                      : entry.params.swizzleMode === 'xbox_morton'
                      ? 'Xbox Morton'
                      : entry.params.swizzleMode === 'ps2_psmt8'
                      ? 'PS2 PSMT8'
                      : entry.params.swizzleMode === 'ps2_psmt4'
                      ? 'PS2 PSMT4'
                      : 'Linear',
                  ],
                ].map(([label, val]) => (
                  <div key={label} className="flex items-center justify-between gap-4 py-1.5">
                    <dt className="text-ink-dim font-sans">{label}</dt>
                    <dd className="text-ink truncate text-right" title={val}>
                      {val}
                    </dd>
                  </div>
                ))}
              </dl>
            </div>

            {archive.txiMetadata && (
              <div className="border-t border-line pt-3">
                <h3 className="text-xs font-semibold text-ink mb-1.5">Embedded TXI Metadata</h3>
                <pre className="p-2.5 bg-canvas border border-line text-[11px] font-mono text-ink-muted overflow-x-auto whitespace-pre-wrap">
                  {archive.txiMetadata}
                </pre>
              </div>
            )}

            <button
              type="button"
              onClick={() => onDownloadPng(entry)}
              disabled={!entry.imageData}
              className="w-full mt-1 inline-flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-semibold text-white bg-accent hover:bg-accent-hover transition-colors cursor-pointer disabled:opacity-40"
            >
              <Download className="w-3.5 h-3.5" aria-hidden="true" />
              Download PNG
            </button>
          </div>
        )}

        {/* TAB 2: OVERRIDES */}
        {activeTab === 'overrides' && (
          <div className="flex flex-col gap-4">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs text-ink-muted">
                Adjust decoder parameters live for undocumented or variant TXB headers.
              </p>
              <button
                type="button"
                onClick={() => onResetParams(entry.id)}
                disabled={!entry.isModified}
                className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium border border-line bg-canvas text-ink-muted hover:text-ink hover:border-line-strong cursor-pointer shrink-0 disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <RotateCcw className="w-3 h-3" aria-hidden="true" />
                Reset
              </button>
            </div>

            {isEmbedded ? (
              <div className="border border-line bg-surface p-3 text-xs text-ink-muted leading-relaxed">
                This texture was carved from an embedded standard image stream. Switch to raw decoding below only if you want to reinterpret its bytes manually.
                <button
                  type="button"
                  onClick={() =>
                    onUpdateParams(entry.id, {
                      pixelFormat: 'RGBA8888',
                      pixelOffset: entry.headerOffset,
                    })
                  }
                  className="mt-2.5 block px-3 py-1.5 text-xs font-medium border border-line-strong bg-canvas text-ink hover:border-accent cursor-pointer"
                >
                  Reinterpret as Raw RGBA8888
                </button>
              </div>
            ) : (
              <>
                {/* Binary Diagnostics & Smart Probes */}
                {archive.diagnostics && (
                  <div className="border border-line bg-canvas p-3 flex flex-col gap-2">
                    <div className="flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums">
                      <span className="text-ink-dim">Header Magic</span>
                      <span className="text-ink">
                        &ldquo;{archive.diagnostics.magicAscii}&rdquo; ({archive.diagnostics.magicHex})
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums">
                      <span className="text-ink-dim">Entropy</span>
                      <span
                        className={
                          archive.diagnostics.likelyCompressed ? 'text-warn' : 'text-ink-muted'
                        }
                      >
                        {archive.diagnostics.entropy.toFixed(2)} / 8.00
                        {archive.diagnostics.likelyCompressed ? ' (compressed?)' : ''}
                      </span>
                    </div>

                    <div className="flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums">
                      <span className="text-ink-dim">File Size</span>
                      <span className="text-ink-muted">
                        {archive.byteLength.toLocaleString()} B ({formatHexOffset(archive.byteLength)})
                      </span>
                    </div>

                    {archive.diagnostics.txrbOffsets && archive.diagnostics.txrbOffsets.length > 0 && (
                      <div className="flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums">
                        <span className="text-ink-dim">TXRB Headers</span>
                        <span className="text-ink truncate text-right">
                          {archive.diagnostics.txrbOffsets.length} (
                          {archive.diagnostics.txrbOffsets
                            .slice(0, 3)
                            .map((o) => formatHexOffset(o))
                            .join(', ')}
                          {archive.diagnostics.txrbOffsets.length > 3 ? '…' : ''})
                        </span>
                      </div>
                    )}

                    <button
                      type="button"
                      onClick={handleCopyHeaderHex}
                      className="mt-1 inline-flex items-center justify-center gap-1.5 w-full px-2.5 py-1.5 text-[11px] font-medium border border-line-strong bg-panel text-ink hover:border-accent transition-colors cursor-pointer"
                    >
                      {copiedHeader ? (
                        <>
                          <Check className="w-3.5 h-3.5 text-ok" aria-hidden="true" />
                          Copied Header Hex (128 B)
                        </>
                      ) : (
                        <>
                          <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                          Copy Header Hex (128 B)
                        </>
                      )}
                    </button>

                    {archive.diagnostics.suggestions.length > 0 && (
                      <div className="pt-2 border-t border-line flex flex-col gap-1.5">
                        <span className="text-[11px] font-medium text-ink-muted">
                          Size-Matched Layout Probes
                        </span>
                        <div className="flex flex-col gap-1">
                          {archive.diagnostics.suggestions.slice(0, 5).map((s, si) => (
                            <button
                              key={`${s.label}-${si}`}
                              type="button"
                              onClick={() =>
                                onUpdateParams(entry.id, {
                                  width: s.width,
                                  height: s.height,
                                  pixelOffset: s.pixelOffset,
                                  pixelFormat: s.pixelFormat,
                                  paletteOffset: s.paletteOffset ?? entry.params.paletteOffset,
                                  paletteEntries: s.pixelFormat === 'INDEXED4' ? 16 : 256,
                                  swizzleMode: s.swizzleMode ?? 'none',
                                  clutOrder: s.clutOrder ?? 'linear',
                                  ps2AlphaScale: s.ps2AlphaScale ?? false,
                                })
                              }
                              className="w-full text-left px-2 py-1 text-[11px] font-mono bg-panel border border-line hover:border-accent text-ink-muted hover:text-ink transition-colors cursor-pointer tabular-nums"
                            >
                              {s.label}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* Smilebit Xbox TXRB Quick Probe */}
                {entry.containerType === 'TXRB' && (
                  <div className="border border-line bg-canvas p-3 flex flex-col gap-2">
                    <span className="text-[11px] font-medium text-ink">
                      TXRB Quick Probe
                    </span>
                    <div className="grid grid-cols-2 gap-2">
                      <div className="flex border border-line bg-panel">
                        {(['DXT1', 'DXT3', 'DXT5'] as PixelFormat[]).map((fmt) => (
                          <button
                            key={fmt}
                            type="button"
                            onClick={() => onUpdateParams(entry.id, { pixelFormat: fmt })}
                            className={`flex-1 py-1 text-[10.5px] font-mono transition-colors cursor-pointer ${
                              entry.params.pixelFormat === fmt
                                ? 'bg-surface-hover text-ink'
                                : 'text-ink-dim hover:text-ink'
                            }`}
                          >
                            {fmt}
                          </button>
                        ))}
                      </div>
                      <div className="flex border border-line bg-panel">
                        {(
                          [
                            { id: 'none', label: 'Linear' },
                            { id: 'xbox_morton', label: 'Morton' },
                          ] as { id: SwizzleMode; label: string }[]
                        ).map((sw) => (
                          <button
                            key={sw.id}
                            type="button"
                            onClick={() => onUpdateParams(entry.id, { swizzleMode: sw.id })}
                            className={`flex-1 py-1 text-[10.5px] font-mono transition-colors cursor-pointer ${
                              entry.params.swizzleMode === sw.id
                                ? 'bg-surface-hover text-ink'
                                : 'text-ink-dim hover:text-ink'
                            }`}
                          >
                            {sw.label}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {(
                        [
                          { fmt: 'BGRA8888', label: 'A8R8G8B8' },
                          { fmt: 'BGRX8888', label: 'X8R8G8B8' },
                          { fmt: 'RGBA8888', label: 'RGBA8888' },
                          { fmt: 'ARGB1555', label: 'A1R5G5B5' },
                          { fmt: 'ARGB4444', label: 'A4R4G4B4' },
                          { fmt: 'RGB565', label: 'R5G6B5' },
                        ] as { fmt: PixelFormat; label: string }[]
                      ).map(({ fmt, label }) => (
                        <button
                          key={fmt}
                          type="button"
                          onClick={() => onUpdateParams(entry.id, { pixelFormat: fmt })}
                          className={`px-1.5 py-0.5 text-[10.5px] font-mono border cursor-pointer ${
                            entry.params.pixelFormat === fmt
                              ? 'border-accent text-ink bg-surface-hover'
                              : 'border-line text-ink-dim bg-panel hover:text-ink'
                          }`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {(
                        [
                          [512, 512],
                          [512, 256],
                          [512, 128],
                          [256, 256],
                          [256, 512],
                          [256, 128],
                          [128, 256],
                          [128, 128],
                          [1024, 512],
                        ] as [number, number][]
                      ).map(([w, h]) => (
                        <button
                          key={`${w}x${h}`}
                          type="button"
                          onClick={() => onUpdateParams(entry.id, { width: w, height: h })}
                          className={`px-1.5 py-0.5 text-[10.5px] font-mono border cursor-pointer tabular-nums ${
                            entry.params.width === w && entry.params.height === h
                              ? 'border-accent text-ink bg-surface-hover'
                              : 'border-line text-ink-dim bg-panel hover:text-ink'
                          }`}
                        >
                          {w}×{h}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {/* Format */}
                <label className="flex flex-col gap-1">
                  <span className="text-[11px] font-medium text-ink-muted">Pixel Format</span>
                  <select
                    value={entry.params.pixelFormat}
                    onChange={(e) => {
                      const nextFmt = e.target.value as PixelFormat;
                      const patch: Partial<DecodeParams> = { pixelFormat: nextFmt };
                      if (
                        (nextFmt === 'INDEXED8' || nextFmt === 'INDEXED4') &&
                        entry.params.paletteOffset === 0
                      ) {
                        const pixBytes = estimatePixelByteLength(
                          entry.params.width,
                          entry.params.height,
                          nextFmt
                        );
                        if (entry.params.pixelOffset + pixBytes < archive.byteLength) {
                          patch.paletteOffset = entry.params.pixelOffset + pixBytes;
                        }
                        patch.paletteEntries = nextFmt === 'INDEXED4' ? 16 : 256;
                      }
                      onUpdateParams(entry.id, patch);
                    }}
                    className="w-full px-2.5 py-2 text-xs font-mono bg-canvas border border-line text-ink focus:outline-none focus:border-accent"
                  >
                    {PIXEL_FORMATS.map((f) => (
                      <option key={f.value} value={f.value}>
                        {f.label}
                      </option>
                    ))}
                  </select>
                </label>

                {/* Dimensions */}
                <div className="grid grid-cols-2 gap-3">
                  <label className="flex flex-col gap-1">
                    <span className="text-[11px] font-medium text-ink-muted">Width (px)</span>
                    <input
                      type="number"
                      min={1}
                      max={4096}
                      value={entry.params.width}
                      onChange={(e) => {
                        const v = Math.max(1, Math.min(4096, Number(e.target.value) || 1));
                        onUpdateParams(entry.id, { width: v });
                      }}
                      className="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums bg-canvas border border-line text-ink focus:outline-none focus:border-accent"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-[11px] font-medium text-ink-muted">Height (px)</span>
                    <input
                      type="number"
                      min={1}
                      max={4096}
                      value={entry.params.height}
                      onChange={(e) => {
                        const v = Math.max(1, Math.min(4096, Number(e.target.value) || 1));
                        onUpdateParams(entry.id, { height: v });
                      }}
                      className="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums bg-canvas border border-line text-ink focus:outline-none focus:border-accent"
                    />
                  </label>
                </div>

                {/* Power-of-two quick size buttons */}
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] text-ink-dim">Square preset</span>
                  <div className="flex border border-line bg-canvas">
                    {POW2_DIMS.map((d) => (
                      <button
                        key={d}
                        type="button"
                        onClick={() => onUpdateParams(entry.id, { width: d, height: d })}
                        className="px-2 py-1 text-[11px] font-mono text-ink-muted hover:text-ink hover:bg-surface-hover cursor-pointer"
                      >
                        {d}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Pixel offset */}
                <div className="flex flex-col gap-1.5">
                  <label className="text-[11px] font-medium text-ink-muted">
                    Pixel Data Offset (hex or decimal)
                  </label>
                  <input
                    type="text"
                    value={pixelOffsetText}
                    onChange={(e) => applyPixelOffsetText(e.target.value)}
                    className="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums bg-canvas border border-line text-ink focus:outline-none focus:border-accent"
                  />
                  <div className="grid grid-cols-4 gap-1">
                    {[-16, -4, 4, 16].map((step) => (
                      <button
                        key={step}
                        type="button"
                        onClick={() => {
                          const next = Math.max(
                            0,
                            Math.min(archive.byteLength - 1, entry.params.pixelOffset + step)
                          );
                          onUpdateParams(entry.id, { pixelOffset: next });
                        }}
                        className="py-1 text-[11px] font-mono bg-canvas border border-line text-ink-muted hover:text-ink hover:border-line-strong cursor-pointer"
                      >
                        {step > 0 ? `+${step}` : step}
                      </button>
                    ))}
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {[0x00, 0x10, 0x20, 0x30, 0x40, 0x60, 0x80, 0x100, 0x800].map((off) => (
                      <button
                        key={off}
                        type="button"
                        onClick={() => {
                          if (off < archive.byteLength) {
                            onUpdateParams(entry.id, { pixelOffset: off });
                          }
                        }}
                        className={`px-1.5 py-0.5 text-[10.5px] font-mono border cursor-pointer tabular-nums ${
                          entry.params.pixelOffset === off
                            ? 'border-accent text-ink bg-surface-hover'
                            : 'border-line text-ink-dim bg-canvas hover:text-ink'
                        }`}
                      >
                        {formatHexOffset(off)}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Swizzle Mode */}
                <label className="flex flex-col gap-1">
                  <span className="text-[11px] font-medium text-ink-muted">Memory Swizzle</span>
                  <select
                    value={entry.params.swizzleMode}
                    onChange={(e) =>
                      onUpdateParams(entry.id, { swizzleMode: e.target.value as SwizzleMode })
                    }
                    className="w-full px-2.5 py-2 text-xs font-mono bg-canvas border border-line text-ink focus:outline-none focus:border-accent"
                  >
                    <option value="none">None (Linear)</option>
                    <option value="ps2_psmt8">PS2 GS PSMT8 (8-bit indexed)</option>
                    <option value="ps2_psmt4">PS2 GS PSMT4 (4-bit indexed)</option>
                    <option value="psp_16x8">PSP GE (16-byte × 8-row blocks)</option>
                    <option value="xbox_morton">Xbox Morton / Z-Order</option>
                  </select>
                </label>

                {/* Palette / CLUT Controls */}
                {isIndexed && (
                  <div className="border-t border-line pt-3 flex flex-col gap-3">
                    <h3 className="text-xs font-semibold text-ink">CLUT / Palette Settings</h3>

                    <label className="flex flex-col gap-1">
                      <span className="text-[11px] font-medium text-ink-muted">Palette Offset</span>
                      <input
                        type="text"
                        value={paletteOffsetText}
                        onChange={(e) => applyPaletteOffsetText(e.target.value)}
                        className="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums bg-canvas border border-line text-ink focus:outline-none focus:border-accent"
                      />
                    </label>

                    <div className="grid grid-cols-2 gap-3">
                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] font-medium text-ink-muted">
                          Palette Format
                        </span>
                        <select
                          value={entry.params.paletteFormat}
                          onChange={(e) =>
                            onUpdateParams(entry.id, {
                              paletteFormat: e.target.value as PaletteFormat,
                            })
                          }
                          className="w-full px-2 py-1.5 text-xs font-mono bg-canvas border border-line text-ink focus:outline-none focus:border-accent"
                        >
                          {PALETTE_FORMATS.map((pf) => (
                            <option key={pf.value} value={pf.value}>
                              {pf.label}
                            </option>
                          ))}
                        </select>
                      </label>

                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] font-medium text-ink-muted">CLUT Order</span>
                        <select
                          value={entry.params.clutOrder}
                          onChange={(e) =>
                            onUpdateParams(entry.id, {
                              clutOrder: e.target.value as ClutOrder,
                            })
                          }
                          className="w-full px-2 py-1.5 text-xs font-mono bg-canvas border border-line text-ink focus:outline-none focus:border-accent"
                        >
                          <option value="linear">Linear</option>
                          <option value="ps2_csm1">PS2 CSM1</option>
                        </select>
                      </label>
                    </div>

                    {entry.params.pixelFormat === 'INDEXED4' && (
                      <label className="flex items-center justify-between text-xs text-ink-muted cursor-pointer select-none">
                        <span>Swap 4-bit pixel nibbles</span>
                        <input
                          type="checkbox"
                          checked={entry.params.nibbleSwap4Bit}
                          onChange={(e) =>
                            onUpdateParams(entry.id, { nibbleSwap4Bit: e.target.checked })
                          }
                          className="accent-accent w-3.5 h-3.5 cursor-pointer"
                        />
                      </label>
                    )}
                  </div>
                )}

                {/* Flags */}
                <div className="border-t border-line pt-3 flex flex-col gap-2.5">
                  <h3 className="text-xs font-semibold text-ink">Post-Processing &amp; Flags</h3>

                  {isDxt && (
                    <label className="flex items-center justify-between text-xs text-ink-muted cursor-pointer select-none">
                      <span>PSP DXT block swap</span>
                      <input
                        type="checkbox"
                        checked={entry.params.dxtBlockSwap}
                        onChange={(e) =>
                          onUpdateParams(entry.id, { dxtBlockSwap: e.target.checked })
                        }
                        className="accent-accent w-3.5 h-3.5 cursor-pointer"
                      />
                    </label>
                  )}

                  <label className="flex items-center justify-between text-xs text-ink-muted cursor-pointer select-none">
                    <span>Scale PS2 7-bit alpha (0–128 → 0–255)</span>
                    <input
                      type="checkbox"
                      checked={entry.params.ps2AlphaScale}
                      onChange={(e) =>
                        onUpdateParams(entry.id, { ps2AlphaScale: e.target.checked })
                      }
                      className="accent-accent w-3.5 h-3.5 cursor-pointer"
                    />
                  </label>

                  <label className="flex items-center justify-between text-xs text-ink-muted cursor-pointer select-none">
                    <span>Flip vertically (top / bottom origin)</span>
                    <input
                      type="checkbox"
                      checked={entry.params.flipY}
                      onChange={(e) =>
                        onUpdateParams(entry.id, { flipY: e.target.checked })
                      }
                      className="accent-accent w-3.5 h-3.5 cursor-pointer"
                    />
                  </label>

                  <label className="flex items-center justify-between text-xs text-ink-muted cursor-pointer select-none">
                    <span>Little-endian 16-bit reads</span>
                    <input
                      type="checkbox"
                      checked={entry.params.littleEndian}
                      onChange={(e) =>
                        onUpdateParams(entry.id, { littleEndian: e.target.checked })
                      }
                      className="accent-accent w-3.5 h-3.5 cursor-pointer"
                    />
                  </label>
                </div>

                {/* Live compact preview inside overrides so user sees changes immediately */}
                {entry.previewUrl && (
                  <div className="border-t border-line pt-3">
                    <span className="text-[11px] font-medium text-ink-muted block mb-1.5">
                      Live Output
                    </span>
                    <div
                      className={`h-36 border border-line flex items-center justify-center p-2 ${getMatteClass(
                        matteMode
                      )}`}
                    >
                      <img
                        src={entry.previewUrl}
                        alt={entry.name}
                        referrerPolicy="no-referrer"
                        className={`max-w-full max-h-full object-contain ${
                          pixelated ? 'pixelated' : ''
                        }`}
                      />
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {/* TAB 3: HEX DUMP */}
        {activeTab === 'hex' && (
          <div className="flex flex-col gap-3">
            {/* Jump bar */}
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => jumpHex(entry.headerOffset)}
                className="px-2 py-1 text-[11px] font-mono border border-line bg-canvas text-ink-muted hover:text-ink hover:border-accent cursor-pointer"
              >
                Header
              </button>
              <button
                type="button"
                onClick={() => jumpHex(entry.params.pixelOffset)}
                className="px-2 py-1 text-[11px] font-mono border border-line bg-canvas text-ink-muted hover:text-ink hover:border-accent cursor-pointer"
              >
                Pixels
              </button>
              {isIndexed && (
                <button
                  type="button"
                  onClick={() => jumpHex(entry.params.paletteOffset)}
                  className="px-2 py-1 text-[11px] font-mono border border-line bg-canvas text-ink-muted hover:text-ink hover:border-warn cursor-pointer"
                >
                  Palette
                </button>
              )}
              <span className="ml-auto text-[11px] font-mono text-ink-dim tabular-nums">
                {formatBytes(archive.byteLength)}
              </span>
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                aria-label="Previous 256 bytes"
                onClick={() => jumpHex(hexStart - 256)}
                className="p-1.5 border border-line bg-canvas text-ink-muted hover:text-ink cursor-pointer"
              >
                <ChevronLeft className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
              <input
                type="text"
                value={hexJumpInput}
                onChange={(e) => setHexJumpInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    const parsed = parseOffsetInput(hexJumpInput);
                    if (parsed !== null) jumpHex(parsed);
                  }
                }}
                placeholder="0x0000"
                className="flex-1 px-2 py-1 text-xs font-mono tabular-nums bg-canvas border border-line text-ink focus:outline-none focus:border-accent"
              />
              <button
                type="button"
                onClick={() => {
                  const parsed = parseOffsetInput(hexJumpInput);
                  if (parsed !== null) jumpHex(parsed);
                }}
                className="px-2.5 py-1 text-xs font-medium border border-line bg-canvas text-ink-muted hover:text-ink cursor-pointer"
              >
                Jump
              </button>
              <button
                type="button"
                aria-label="Next 256 bytes"
                onClick={() => jumpHex(hexStart + 256)}
                className="p-1.5 border border-line bg-canvas text-ink-muted hover:text-ink cursor-pointer"
              >
                <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            </div>

            {/* Color legend as quiet text */}
            <div className="flex items-center gap-3 text-[11px] font-mono text-ink-dim">
              <span className="text-accent">Header</span>
              <span className="text-ink-muted">Pixels</span>
              {isIndexed && <span className="text-warn">Palette</span>}
            </div>

            {/* Hex table */}
            <div className="border border-line bg-canvas p-2 overflow-x-auto font-mono text-[10.5px] leading-[1.65] tabular-nums select-text">
              {hexRows.map((row) => (
                <div key={row.offset} className="flex items-center gap-2 whitespace-nowrap">
                  <span className="text-ink-dim w-14 shrink-0">
                    {row.offset.toString(16).toUpperCase().padStart(6, '0')}
                  </span>
                  <div className="flex gap-1">
                    {row.cells.map((cell, ci) => {
                      const cls =
                        cell.kind === 'header'
                          ? 'text-accent bg-accent/15'
                          : cell.kind === 'palette'
                          ? 'text-warn bg-warn/15'
                          : cell.kind === 'pixel'
                          ? 'text-ink'
                          : 'text-ink-dim';
                      return (
                        <span
                          key={ci}
                          className={`${cls} ${ci === 7 ? 'mr-1' : ''}`}
                        >
                          {cell.byte === null
                            ? '  '
                            : cell.byte.toString(16).toUpperCase().padStart(2, '0')}
                        </span>
                      );
                    })}
                  </div>
                  <span className="text-ink-dim pl-1 border-l border-line">{row.ascii}</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </aside>
  );
};

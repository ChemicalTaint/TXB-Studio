export type ContainerType =
  | 'TIM2'
  | 'TXBP'
  | 'TXRB'
  | 'XPR0'
  | 'DDS'
  | 'PSP GIM'
  | 'TXB Header'
  | 'Embedded Image'
  | 'Raw';

export type PixelFormat =
  | 'DXT1'
  | 'DXT3'
  | 'DXT5'
  | 'RGBA8888'
  | 'BGRA8888'
  | 'BGRX8888'
  | 'ABGR8888'
  | 'RGB888'
  | 'BGR888'
  | 'RGB565'
  | 'RGBA5551'
  | 'ABGR1555'
  | 'ARGB1555'
  | 'RGBA4444'
  | 'ARGB4444'
  | 'INDEXED8'
  | 'INDEXED4'
  | 'L8'
  | 'A8'
  | 'LA88'
  | 'EMBEDDED';

export type PaletteFormat =
  | 'RGBA8888'
  | 'BGRA8888'
  | 'ABGR1555'
  | 'ARGB1555'
  | 'RGBA5551'
  | 'RGB565'
  | 'RGBA4444'
  | 'ARGB4444'
  | 'RGB888';

export type SwizzleMode =
  | 'none'
  | 'psp_16x8'
  | 'xbox_morton'
  | 'ps2_psmt8'
  | 'ps2_psmt4';

export type ClutOrder = 'linear' | 'ps2_csm1';

export type ChannelMask = 'RGBA' | 'RGB' | 'R' | 'G' | 'B' | 'A';

export type MatteMode = 'checker' | 'dark' | 'light' | 'magenta';

export type FormatFilter = 'all' | 'dds' | 'tim2' | 'psp' | 'other';

export interface SuggestedLayout {
  label: string;
  width: number;
  height: number;
  pixelOffset: number;
  pixelFormat: PixelFormat;
  paletteOffset?: number;
  swizzleMode?: SwizzleMode;
  clutOrder?: ClutOrder;
  ps2AlphaScale?: boolean;
}

export interface ArchiveDiagnostics {
  magicHex: string;
  magicAscii: string;
  entropy: number;
  likelyCompressed: boolean;
  detectedDims: { offset: number; width: number; height: number; endian: 'LE' | 'BE' }[];
  suggestions: SuggestedLayout[];
  txrbOffsets?: number[];
}

export interface DecodeParams {
  width: number;
  height: number;
  pixelFormat: PixelFormat;
  pixelOffset: number;
  pixelByteLength: number;
  paletteOffset: number;
  paletteFormat: PaletteFormat;
  paletteEntries: number;
  swizzleMode: SwizzleMode;
  clutOrder: ClutOrder;
  dxtBlockSwap: boolean;
  ps2AlphaScale: boolean;
  flipY: boolean;
  littleEndian: boolean;
  nibbleSwap4Bit: boolean;
}

export interface TextureEntry {
  id: string;
  archiveId: string;
  archiveName: string;
  index: number;
  name: string;
  containerType: ContainerType;
  headerOffset: number;
  headerByteLength: number;
  mipmapCount: number;
  params: DecodeParams;
  autoParams: DecodeParams;
  isModified: boolean;
  status: 'ok' | 'warning' | 'fallback';
  statusNote?: string;
  embeddedMime?: string;
  embeddedByteLength?: number;
  imageData: ImageData | null;
  previewUrl: string | null;
}

export interface SourceArchive {
  id: string;
  name: string;
  byteLength: number;
  buffer: ArrayBuffer;
  detectedSummary: string;
  txiMetadata?: string;
  textureCount: number;
  isSample?: boolean;
  wasDecompressed?: boolean;
  diagnostics?: ArchiveDiagnostics;
}

export interface UIPreferences {
  matteMode: MatteMode;
  pixelated: boolean;
  includeManifest: boolean;
  inspectorOpen: boolean;
}

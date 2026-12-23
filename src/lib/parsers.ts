import {
  ArchiveDiagnostics,
  DecodeParams,
  PaletteFormat,
  PixelFormat,
  SourceArchive,
  SuggestedLayout,
  TextureEntry,
} from '../types/txb';
import {
  decodeTextureToImageData,
  decodeTgaToImageData,
  estimatePixelByteLength,
  getBytesPerPixel,
  imageDataToDataUrl,
} from './decoders';
import { measureXboxSwizzleSmoothness, SwizzleSampleKind } from './unswizzle';

function readAscii(bytes: Uint8Array, offset: number, length: number): string {
  let s = '';
  for (let i = 0; i < length && offset + i < bytes.length; i++) {
    const c = bytes[offset + i];
    s += c >= 32 && c < 127 ? String.fromCharCode(c) : '.';
  }
  return s;
}

function makeBaseName(filename: string): string {
  return filename.replace(/\.[^/.]+$/, '') || 'texture';
}

export function formatHexOffset(offset: number): string {
  return '0x' + offset.toString(16).toUpperCase().padStart(4, '0');
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function isReasonableDim(n: number): boolean {
  return n >= 4 && n <= 4096;
}

function isPowerOfTwo(n: number): boolean {
  return n >= 4 && n <= 4096 && (n & (n - 1)) === 0;
}

function matchMagic(bytes: Uint8Array, offset: number, magic: number[]): boolean {
  if (offset + magic.length > bytes.length) return false;
  for (let i = 0; i < magic.length; i++) {
    if (bytes[offset + i] !== magic[i]) return false;
  }
  return true;
}

function buildEntryFromParams(
  archiveId: string,
  archiveName: string,
  buffer: ArrayBuffer,
  index: number,
  name: string,
  containerType: TextureEntry['containerType'],
  headerOffset: number,
  headerByteLength: number,
  mipmapCount: number,
  params: DecodeParams,
  extraNote?: string
): TextureEntry {
  const { imageData, warning } = decodeTextureToImageData(buffer, params);
  const previewUrl = imageDataToDataUrl(imageData, 'RGBA');
  const note = warning || extraNote;
  return {
    id: `${archiveId}-${index}-${headerOffset}`,
    archiveId,
    archiveName,
    index,
    name,
    containerType,
    headerOffset,
    headerByteLength,
    mipmapCount,
    params: { ...params },
    autoParams: { ...params },
    isModified: false,
    status: warning ? 'warning' : 'ok',
    statusNote: note,
    imageData,
    previewUrl,
  };
}

/**
 * Scan buffer for embedded DDS headers ("DDS " = 0x44 0x44 0x53 0x20).
 */
function scanDds(
  buffer: ArrayBuffer,
  bytes: Uint8Array,
  view: DataView,
  archiveId: string,
  archiveName: string,
  baseName: string,
  startIndex: number
): { entries: TextureEntry[]; consumedRanges: [number, number][] } {
  const entries: TextureEntry[] = [];
  const consumedRanges: [number, number][] = [];
  const ddsMagic = [0x44, 0x44, 0x53, 0x20];

  for (let off = 0; off + 128 <= bytes.length; off++) {
    if (!matchMagic(bytes, off, ddsMagic)) continue;
    const dwSize = view.getUint32(off + 4, true);
    if (dwSize !== 124) continue;

    const height = view.getUint32(off + 12, true);
    const width = view.getUint32(off + 16, true);
    const mipCount = Math.max(1, view.getUint32(off + 28, true));
    if (!isReasonableDim(width) || !isReasonableDim(height)) continue;

    const pfFlags = view.getUint32(off + 80, true);
    const fourCC = readAscii(bytes, off + 84, 4);
    const rgbBits = view.getUint32(off + 88, true);
    const rMask = view.getUint32(off + 92, true);
    const aMask = view.getUint32(off + 104, true);

    let pixelFormat: PixelFormat = 'RGBA8888';
    let headerLen = 128;
    let supported = true;
    let note: string | undefined;

    if ((pfFlags & 0x4) !== 0) {
      // DDPF_FOURCC
      if (fourCC === 'DXT1') pixelFormat = 'DXT1';
      else if (fourCC === 'DXT2' || fourCC === 'DXT3') pixelFormat = 'DXT3';
      else if (fourCC === 'DXT4' || fourCC === 'DXT5') pixelFormat = 'DXT5';
      else if (fourCC === 'DX10' && off + 148 <= bytes.length) {
        headerLen = 148;
        const dxgi = view.getUint32(off + 128, true);
        if (dxgi === 70 || dxgi === 71 || dxgi === 72) pixelFormat = 'DXT1';
        else if (dxgi === 73 || dxgi === 74 || dxgi === 75) pixelFormat = 'DXT3';
        else if (dxgi === 76 || dxgi === 77 || dxgi === 78) pixelFormat = 'DXT5';
        else if (dxgi === 27 || dxgi === 28 || dxgi === 29) pixelFormat = 'RGBA8888';
        else if (dxgi === 87 || dxgi === 90 || dxgi === 91) pixelFormat = 'BGRA8888';
        else {
          supported = false;
          note = `Unsupported DXGI format ${dxgi}`;
        }
      } else {
        supported = false;
        note = `Unsupported FourCC "${fourCC}"`;
      }
    } else if ((pfFlags & 0x40) !== 0) {
      // DDPF_RGB
      if (rgbBits === 32) {
        pixelFormat = rMask === 0x00ff0000 ? 'BGRA8888' : 'RGBA8888';
      } else if (rgbBits === 24) {
        pixelFormat = rMask === 0x00ff0000 ? 'BGR888' : 'RGB888';
      } else if (rgbBits === 16) {
        if (rMask === 0x7c00 && aMask === 0x8000) pixelFormat = 'ABGR1555';
        else if (aMask === 0x8000) pixelFormat = 'ABGR1555';
        else if (aMask === 0xf000) pixelFormat = 'RGBA4444';
        else pixelFormat = 'RGB565';
      } else {
        supported = false;
        note = `Unsupported RGB bit depth ${rgbBits}`;
      }
    } else if ((pfFlags & 0x20000) !== 0) {
      pixelFormat = rgbBits === 16 ? 'LA88' : 'L8';
    } else if ((pfFlags & 0x2) !== 0) {
      pixelFormat = 'A8';
    }

    const pixelOffset = off + headerLen;
    const pixelByteLength = estimatePixelByteLength(width, height, pixelFormat);
    const params: DecodeParams = {
      width,
      height,
      pixelFormat,
      pixelOffset,
      pixelByteLength,
      paletteOffset: 0,
      paletteFormat: 'RGBA8888',
      paletteEntries: 256,
      swizzleMode: 'none',
      clutOrder: 'linear',
      dxtBlockSwap: false,
      ps2AlphaScale: false,
      flipY: false,
      littleEndian: true,
      nibbleSwap4Bit: false,
    };

    const idx = startIndex + entries.length;
    const entry = buildEntryFromParams(
      archiveId,
      archiveName,
      buffer,
      idx,
      `${baseName}_${String(idx).padStart(2, '0')}_${pixelFormat.toLowerCase()}`,
      'DDS',
      off,
      headerLen,
      mipCount,
      params,
      supported ? undefined : note
    );
    if (!supported) {
      entry.status = 'warning';
      entry.statusNote = note;
    }
    entries.push(entry);
    consumedRanges.push([off, Math.min(bytes.length, pixelOffset + pixelByteLength)]);
    off = pixelOffset + Math.min(pixelByteLength, bytes.length - pixelOffset) - 1;
  }

  return { entries, consumedRanges };
}

/**
 * Scan buffer for PS2 TIM2 containers ("TIM2" = 0x54 0x49 0x4D 0x32).
 */
function scanTim2(
  buffer: ArrayBuffer,
  bytes: Uint8Array,
  view: DataView,
  archiveId: string,
  archiveName: string,
  baseName: string,
  startIndex: number
): { entries: TextureEntry[]; consumedRanges: [number, number][] } {
  const entries: TextureEntry[] = [];
  const consumedRanges: [number, number][] = [];
  const tim2Magic = [0x54, 0x49, 0x4d, 0x32];

  for (let off = 0; off + 64 <= bytes.length; off++) {
    if (!matchMagic(bytes, off, tim2Magic)) continue;
    const formatId = bytes[off + 5]; // 0 = 16-byte align, 1 = 128-byte align
    const picCount = view.getUint16(off + 6, true);
    if (picCount === 0 || picCount > 1024) continue;

    const headerEnd = off + (formatId === 1 ? 128 : 16);
    let picOff = headerEnd;
    let parsedAny = false;

    for (let p = 0; p < picCount && picOff + 48 <= bytes.length; p++) {
      const totalSize = view.getUint32(picOff, true);
      const clutSize = view.getUint32(picOff + 4, true);
      const imageSize = view.getUint32(picOff + 8, true);
      const picHeaderSize = view.getUint16(picOff + 12, true);
      const clutColors = view.getUint16(picOff + 14, true);
      const mipTextures = bytes[picOff + 17] || 1;
      const clutType = bytes[picOff + 18];
      const imageType = bytes[picOff + 19];
      const width = view.getUint16(picOff + 20, true);
      const height = view.getUint16(picOff + 22, true);

      if (
        !isReasonableDim(width) ||
        !isReasonableDim(height) ||
        picHeaderSize < 48 ||
        picOff + picHeaderSize > bytes.length
      ) {
        break;
      }

      let pixelFormat: PixelFormat = 'RGBA8888';
      switch (imageType) {
        case 1:
          pixelFormat = 'ABGR1555';
          break;
        case 2:
          pixelFormat = 'RGB888';
          break;
        case 3:
          pixelFormat = 'RGBA8888';
          break;
        case 4:
          pixelFormat = 'INDEXED4';
          break;
        case 5:
          pixelFormat = 'INDEXED8';
          break;
        default:
          pixelFormat = 'RGBA8888';
      }

      // Lower 3 bits of clutType specify color format, bit 7 specifies CSM2 (linear) vs CSM1 (swizzled)
      const clutColorType = clutType & 0x07;
      const isCsm1 = (clutType & 0x80) === 0;
      let paletteFormat: PaletteFormat = 'RGBA8888';
      if (clutColorType === 1) paletteFormat = 'ABGR1555';
      else if (clutColorType === 2) paletteFormat = 'RGB888';
      else if (clutColorType === 3) paletteFormat = 'RGBA8888';

      const pixelOffset = picOff + picHeaderSize;
      const paletteOffset = pixelOffset + imageSize;
      const isIndexed = pixelFormat === 'INDEXED8' || pixelFormat === 'INDEXED4';

      // Check if alpha range appears to be PS2 7-bit (0..128)
      let detectPs2Alpha = false;
      if (isIndexed && paletteFormat === 'RGBA8888' && paletteOffset + clutSize <= bytes.length) {
        let maxA = 0;
        for (let ci = 0; ci < clutColors && paletteOffset + ci * 4 + 3 < bytes.length; ci++) {
          const a = bytes[paletteOffset + ci * 4 + 3];
          if (a > maxA) maxA = a;
        }
        detectPs2Alpha = maxA > 0 && maxA <= 128;
      } else if (pixelFormat === 'RGBA8888') {
        let maxA = 0;
        const samplePixels = Math.min(width * height, 512);
        for (let si = 0; si < samplePixels && pixelOffset + si * 4 + 3 < bytes.length; si++) {
          const a = bytes[pixelOffset + si * 4 + 3];
          if (a > maxA) maxA = a;
        }
        detectPs2Alpha = maxA > 0 && maxA <= 128;
      }

      const params: DecodeParams = {
        width,
        height,
        pixelFormat,
        pixelOffset,
        pixelByteLength: imageSize || estimatePixelByteLength(width, height, pixelFormat),
        paletteOffset: isIndexed ? paletteOffset : 0,
        paletteFormat,
        paletteEntries: clutColors || (pixelFormat === 'INDEXED4' ? 16 : 256),
        swizzleMode: 'none',
        clutOrder: isIndexed && isCsm1 && (clutColors >= 32 || pixelFormat === 'INDEXED8')
          ? 'ps2_csm1'
          : 'linear',
        dxtBlockSwap: false,
        ps2AlphaScale: detectPs2Alpha,
        flipY: false,
        littleEndian: true,
        nibbleSwap4Bit: false,
      };

      const idx = startIndex + entries.length;
      const noteParts: string[] = [];
      if (isIndexed) {
        noteParts.push(params.clutOrder === 'ps2_csm1' ? 'CSM1 CLUT' : 'Linear CLUT');
      }
      if (detectPs2Alpha) {
        noteParts.push('PS2 7-bit alpha scaled');
      }

      entries.push(
        buildEntryFromParams(
          archiveId,
          archiveName,
          buffer,
          idx,
          `${baseName}_tm2_${String(idx).padStart(2, '0')}_${pixelFormat.toLowerCase()}`,
          'TIM2',
          picOff,
          picHeaderSize,
          mipTextures,
          params,
          noteParts.length ? noteParts.join(' · ') : undefined
        )
      );

      const picEnd = Math.min(
        bytes.length,
        totalSize > 0 ? picOff + totalSize : paletteOffset + clutSize
      );
      consumedRanges.push([picOff, picEnd]);
      picOff = picEnd;
      parsedAny = true;
    }

    if (parsedAny) {
      off = Math.max(off, picOff - 1);
    }
  }

  return { entries, consumedRanges };
}

/**
 * Scan buffer for PSP GIM ("MIG.00.1PSP") blocks or our structured PSP TXB header ("PSPT").
 */
function scanPspGim(
  buffer: ArrayBuffer,
  bytes: Uint8Array,
  view: DataView,
  archiveId: string,
  archiveName: string,
  baseName: string,
  startIndex: number
): { entries: TextureEntry[]; consumedRanges: [number, number][] } {
  const entries: TextureEntry[] = [];
  const consumedRanges: [number, number][] = [];
  const gimMagic = [0x4d, 0x49, 0x47, 0x2e, 0x30, 0x30, 0x2e, 0x31, 0x50, 0x53, 0x50];

  for (let off = 0; off + 32 <= bytes.length; off++) {
    if (!matchMagic(bytes, off, gimMagic)) continue;
    // Walk GIM chunks inside this container
    let ptr = off + 16;
    let pendingPalette: { offset: number; format: PaletteFormat; entries: number } | null = null;
    const pendingImages: {
      headerOffset: number;
      headerLen: number;
      pixelOffset: number;
      pixelLen: number;
      width: number;
      height: number;
      format: PixelFormat;
      swizzled: boolean;
    }[] = [];

    // Collect palettes and images inside up to EOF or next MIG header
    while (ptr + 16 <= bytes.length) {
      if (ptr > off && matchMagic(bytes, ptr, gimMagic)) break;
      const blockId = view.getUint16(ptr, true);
      const blockSize = view.getUint32(ptr + 4, true);
      const blockNext = view.getUint32(ptr + 8, true);
      const blockDataOff = view.getUint32(ptr + 12, true);

      if (blockId === 0x0002 || blockId === 0x0003) {
        // Root / Picture container chunk — descend to children
        ptr += blockDataOff >= 16 ? blockDataOff : 16;
        continue;
      }

      if (blockSize < 16 || ptr + blockSize > bytes.length) break;

      if (blockId === 0x0004 || blockId === 0x0005) {
        // 0x0004 = Image block, 0x0005 = Palette block
        const dataStart = ptr + 16;
        if (dataStart + 32 <= ptr + blockSize) {
          const imgFormat = view.getUint16(dataStart + 4, true);
          const pixelOrder = view.getUint16(dataStart + 6, true);
          const width = view.getUint16(dataStart + 8, true);
          const height = view.getUint16(dataStart + 10, true);
          const levelsOffset = view.getUint32(dataStart + 28, true);
          const payloadRel = levelsOffset >= 0x30 ? dataStart + levelsOffset + 16 : dataStart + 0x40;
          const payloadOff = Math.min(payloadRel, ptr + blockSize);
          const payloadLen = Math.max(0, ptr + blockSize - payloadOff);

          if (blockId === 0x0005) {
            let pf: PaletteFormat = 'RGBA8888';
            if (imgFormat === 0) pf = 'RGB565';
            else if (imgFormat === 1) pf = 'RGBA5551';
            else if (imgFormat === 2) pf = 'RGBA4444';
            else if (imgFormat === 3) pf = 'RGBA8888';
            pendingPalette = {
              offset: payloadOff,
              format: pf,
              entries: Math.max(16, Math.min(256, width)),
            };
          } else if (isReasonableDim(width) && isReasonableDim(height)) {
            let pf: PixelFormat = 'RGBA8888';
            if (imgFormat === 0) pf = 'RGB565';
            else if (imgFormat === 1) pf = 'RGBA5551';
            else if (imgFormat === 2) pf = 'RGBA4444';
            else if (imgFormat === 3) pf = 'RGBA8888';
            else if (imgFormat === 4) pf = 'INDEXED4';
            else if (imgFormat === 5) pf = 'INDEXED8';
            else if (imgFormat === 8) pf = 'DXT1';
            else if (imgFormat === 9) pf = 'DXT3';
            else if (imgFormat === 10) pf = 'DXT5';

            pendingImages.push({
              headerOffset: ptr,
              headerLen: Math.max(16, payloadOff - ptr),
              pixelOffset: payloadOff,
              pixelLen: payloadLen || estimatePixelByteLength(width, height, pf),
              width,
              height,
              format: pf,
              swizzled: pixelOrder === 1,
            });
          }
        }
      }

      ptr += blockNext >= 16 ? blockNext : blockSize;
    }

    for (const img of pendingImages) {
      const isDxt = img.format === 'DXT1' || img.format === 'DXT3' || img.format === 'DXT5';
      const isIndexed = img.format === 'INDEXED4' || img.format === 'INDEXED8';
      const params: DecodeParams = {
        width: img.width,
        height: img.height,
        pixelFormat: img.format,
        pixelOffset: img.pixelOffset,
        pixelByteLength: img.pixelLen,
        paletteOffset: isIndexed && pendingPalette ? pendingPalette.offset : 0,
        paletteFormat: isIndexed && pendingPalette ? pendingPalette.format : 'RGBA8888',
        paletteEntries: isIndexed && pendingPalette ? pendingPalette.entries : 256,
        swizzleMode: img.swizzled ? 'psp_16x8' : 'none',
        clutOrder: 'linear',
        dxtBlockSwap: isDxt && img.swizzled,
        ps2AlphaScale: false,
        flipY: false,
        littleEndian: true,
        nibbleSwap4Bit: false,
      };
      const idx = startIndex + entries.length;
      const notes: string[] = [];
      if (img.swizzled) notes.push('PSP 16×8 unswizzled');
      if (params.dxtBlockSwap) notes.push('DXT block swap');

      entries.push(
        buildEntryFromParams(
          archiveId,
          archiveName,
          buffer,
          idx,
          `${baseName}_psp_${String(idx).padStart(2, '0')}_${img.format.toLowerCase()}`,
          'PSP GIM',
          img.headerOffset,
          img.headerLen,
          1,
          params,
          notes.length ? notes.join(' · ') : undefined
        )
      );
      consumedRanges.push([img.headerOffset, img.pixelOffset + img.pixelLen]);
    }

    if (pendingImages.length > 0) {
      off = Math.max(off, ptr - 1);
    }
  }

  return { entries, consumedRanges };
}

/**
 * Scan buffer for Yakuza / Sega PS2 TXBP containers ("TXBP" = 0x54 0x58 0x42 0x50).
 */
function scanTxbp(
  buffer: ArrayBuffer,
  bytes: Uint8Array,
  view: DataView,
  archiveId: string,
  archiveName: string,
  baseName: string,
  startIndex: number
): { entries: TextureEntry[]; consumedRanges: [number, number][] } {
  const entries: TextureEntry[] = [];
  const consumedRanges: [number, number][] = [];
  const magic = [0x54, 0x58, 0x42, 0x50]; // "TXBP"

  for (let off = 0; off + 64 <= bytes.length; off++) {
    if (!matchMagic(bytes, off, magic)) continue;
    const texCount = view.getUint32(off + 4, true);
    if (texCount === 0 || texCount > 2048) continue;

    let ptr = off + 0x20;
    let parsedAny = false;

    for (let i = 0; i < texCount && ptr + 32 <= bytes.length; i++) {
      const payloadSize = view.getUint32(ptr, true);
      const width = view.getUint32(ptr + 4, true);
      const height = view.getUint32(ptr + 8, true);
      const rawFmt = view.getUint32(ptr + 12, true);
      const clutFmt = view.getUint32(ptr + 16, true);

      if (
        !isReasonableDim(width) ||
        !isReasonableDim(height) ||
        payloadSize === 0 ||
        ptr + 32 + payloadSize > bytes.length
      ) {
        break;
      }

      let pixelFormat: PixelFormat = 'RGBA8888';
      let isIndexed = false;
      let clutBytes = 0;
      let paletteEntries = 0;

      if (rawFmt === 0x14) {
        pixelFormat = 'INDEXED4';
        isIndexed = true;
        paletteEntries = 16;
        clutBytes = clutFmt === 0x1d ? 16 * 4 : 0;
      } else if (rawFmt === 0x15) {
        pixelFormat = 'INDEXED8';
        isIndexed = true;
        paletteEntries = 256;
        clutBytes = clutFmt === 0x1d ? 256 * 4 : 0;
      } else if (rawFmt === 0x1d) {
        pixelFormat = 'RGBA8888';
      } else {
        pixelFormat = 'RGBA8888';
      }

      const pixelBytes = estimatePixelByteLength(width, height, pixelFormat);
      const dataStart = ptr + 32;
      // TXBP packs pixels followed by CLUT (or CLUT first if payload starts before pixel length).
      const pixelOffset = dataStart;
      const paletteOffset = isIndexed ? Math.min(bytes.length, dataStart + pixelBytes) : 0;

      const params: DecodeParams = {
        width,
        height,
        pixelFormat,
        pixelOffset,
        pixelByteLength: pixelBytes,
        paletteOffset,
        paletteFormat: 'RGBA8888',
        paletteEntries: paletteEntries || 256,
        swizzleMode:
          pixelFormat === 'INDEXED8'
            ? 'ps2_psmt8'
            : pixelFormat === 'INDEXED4'
            ? 'ps2_psmt4'
            : 'none',
        clutOrder: isIndexed && paletteEntries >= 32 ? 'ps2_csm1' : 'linear',
        dxtBlockSwap: false,
        ps2AlphaScale: true,
        flipY: false,
        littleEndian: true,
        nibbleSwap4Bit: false,
      };

      const idx = startIndex + entries.length;
      entries.push(
        buildEntryFromParams(
          archiveId,
          archiveName,
          buffer,
          idx,
          `${baseName}_txbp_${String(idx).padStart(2, '0')}_${pixelFormat.toLowerCase()}`,
          'TXBP',
          ptr,
          32,
          1,
          params,
          isIndexed ? `TXBP PS2 ${pixelFormat} · ${params.clutOrder === 'ps2_csm1' ? 'CSM1' : 'Linear'}` : 'TXBP PS2 RGBA8888'
        )
      );
      const entryEnd = Math.min(bytes.length, dataStart + Math.max(payloadSize, pixelBytes + clutBytes));
      consumedRanges.push([ptr, entryEnd]);
      ptr = entryEnd;
      parsedAny = true;
    }

    if (parsedAny) {
      off = Math.max(off, ptr - 1);
    }
  }

  return { entries, consumedRanges };
}

/**
 * Attempt to parse a BioWare Aurora / KotOR-style headerless .txb/.tpc texture (128-byte header).
 */
function scanAuroraTxb(
  buffer: ArrayBuffer,
  bytes: Uint8Array,
  view: DataView,
  archiveId: string,
  archiveName: string,
  baseName: string,
  startIndex: number
): { entries: TextureEntry[]; txiMetadata?: string } {
  if (bytes.length < 144) return { entries: [] };

  const dataSize = view.getUint32(0, true);
  const width = view.getUint16(8, true);
  const height = view.getUint16(10, true);
  const encoding = bytes[12];
  const mipCount = bytes[13];

  // Strict validation to avoid false positives turning arbitrary binaries into noise
  if (
    !isPowerOfTwo(width) ||
    !isPowerOfTwo(height) ||
    mipCount < 1 ||
    mipCount > 13 ||
    bytes[14] !== 0 ||
    bytes[15] !== 0
  ) {
    return { entries: [] };
  }

  let pixelFormat: PixelFormat | null = null;
  let swizzleMode: DecodeParams['swizzleMode'] = 'none';
  if (dataSize === 0) {
    if (encoding === 1) pixelFormat = 'L8';
    else if (encoding === 2) pixelFormat = 'RGB888';
    else if (encoding === 4) pixelFormat = 'RGBA8888';
    else if (encoding === 12) {
      pixelFormat = 'BGRA8888';
      swizzleMode = 'xbox_morton';
    }
  } else {
    if (encoding === 2) pixelFormat = 'DXT1';
    else if (encoding === 3) pixelFormat = 'DXT3';
    else if (encoding === 4) pixelFormat = 'DXT5';
  }

  if (!pixelFormat) return { entries: [] };

  const expected = estimatePixelByteLength(width, height, pixelFormat);
  if (128 + expected > bytes.length) return { entries: [] };
  // For compressed Aurora textures, dataSize must equal expected mip0 byte size.
  if (dataSize > 0 && Math.abs(dataSize - expected) > Math.max(16, expected * 0.05)) {
    return { entries: [] };
  }

  let totalTexBytes = 0;
  let mw = width;
  let mh = height;
  for (let m = 0; m < mipCount; m++) {
    totalTexBytes += estimatePixelByteLength(mw, mh, pixelFormat);
    mw = Math.max(1, mw >> 1);
    mh = Math.max(1, mh >> 1);
  }
  let txiMetadata: string | undefined;
  const txiStart = 128 + (dataSize > 0 ? dataSize : totalTexBytes);
  if (txiStart < bytes.length) {
    const decoded = new TextDecoder().decode(bytes.subarray(txiStart)).trim();
    if (decoded.length > 0 && /^[\x20-\x7E\r\n\t]+$/.test(decoded)) {
      txiMetadata = decoded;
    }
  }

  const params: DecodeParams = {
    width,
    height,
    pixelFormat,
    pixelOffset: 128,
    pixelByteLength: expected,
    paletteOffset: 0,
    paletteFormat: 'RGBA8888',
    paletteEntries: 256,
    swizzleMode,
    clutOrder: 'linear',
    dxtBlockSwap: false,
    ps2AlphaScale: false,
    flipY: true,
    littleEndian: true,
    nibbleSwap4Bit: false,
  };

  return {
    entries: [
      buildEntryFromParams(
        archiveId,
        archiveName,
        buffer,
        startIndex,
        `${baseName}_txb_${pixelFormat.toLowerCase()}`,
        'TXB Header',
        0,
        128,
        mipCount,
        params,
        'Aurora/KotOR 128-byte header'
      ),
    ],
    txiMetadata,
  };
}

async function decodeEmbeddedImageToData(
  slice: Uint8Array,
  mime: string
): Promise<{ imageData: ImageData | null; previewUrl: string | null }> {
  try {
    const copied = new Uint8Array(slice.byteLength);
    copied.set(slice);
    const blob = new Blob([copied], { type: mime });
    const bitmap = await createImageBitmap(blob);
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return { imageData: null, previewUrl: null };
    ctx.drawImage(bitmap, 0, 0);
    const imageData = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
    bitmap.close();
    return {
      imageData,
      previewUrl: imageDataToDataUrl(imageData, 'RGBA'),
    };
  } catch {
    return { imageData: null, previewUrl: null };
  }
}

/**
 * Carve embedded standard PNG, JPEG, BMP, and uncompressed/RLE TGA images.
 */
async function scanEmbeddedImages(
  bytes: Uint8Array,
  view: DataView,
  consumedRanges: [number, number][],
  archiveId: string,
  archiveName: string,
  baseName: string,
  startIndex: number
): Promise<TextureEntry[]> {
  const entries: TextureEntry[] = [];
  const isConsumed = (off: number) =>
    consumedRanges.some(([s, e]) => off >= s && off < e);

  const pngSig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const pngEnd = [0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82];
  const jpgSig = [0xff, 0xd8, 0xff];

  for (let off = 0; off + 24 < bytes.length; off++) {
    if (isConsumed(off)) continue;

    // Embedded PNG
    if (matchMagic(bytes, off, pngSig)) {
      let end = -1;
      for (let j = off + 8; j + 8 <= bytes.length; j++) {
        if (matchMagic(bytes, j, pngEnd)) {
          end = j + 8;
          break;
        }
      }
      if (end > off) {
        const slice = bytes.subarray(off, end);
        const { imageData, previewUrl } = await decodeEmbeddedImageToData(slice, 'image/png');
        if (imageData && previewUrl) {
          const idx = startIndex + entries.length;
          const params: DecodeParams = {
            width: imageData.width,
            height: imageData.height,
            pixelFormat: 'EMBEDDED',
            pixelOffset: off,
            pixelByteLength: end - off,
            paletteOffset: 0,
            paletteFormat: 'RGBA8888',
            paletteEntries: 0,
            swizzleMode: 'none',
            clutOrder: 'linear',
            dxtBlockSwap: false,
            ps2AlphaScale: false,
            flipY: false,
            littleEndian: true,
            nibbleSwap4Bit: false,
          };
          entries.push({
            id: `${archiveId}-${idx}-${off}`,
            archiveId,
            archiveName,
            index: idx,
            name: `${baseName}_png_${String(idx).padStart(2, '0')}`,
            containerType: 'Embedded Image',
            headerOffset: off,
            headerByteLength: 8,
            mipmapCount: 1,
            params,
            autoParams: { ...params },
            isModified: false,
            status: 'ok',
            statusNote: 'Carved PNG stream',
            embeddedMime: 'image/png',
            embeddedByteLength: end - off,
            imageData,
            previewUrl,
          });
          off = end - 1;
          continue;
        }
      }
    }

    // Embedded JPEG
    if (matchMagic(bytes, off, jpgSig) && (bytes[off + 3] === 0xe0 || bytes[off + 3] === 0xe1 || bytes[off + 3] === 0xdb)) {
      let end = -1;
      for (let j = off + 4; j + 2 <= bytes.length; j++) {
        if (bytes[j] === 0xff && bytes[j + 1] === 0xd9) {
          end = j + 2;
          break;
        }
      }
      if (end > off && end - off > 128) {
        const slice = bytes.subarray(off, end);
        const { imageData, previewUrl } = await decodeEmbeddedImageToData(slice, 'image/jpeg');
        if (imageData && previewUrl) {
          const idx = startIndex + entries.length;
          const params: DecodeParams = {
            width: imageData.width,
            height: imageData.height,
            pixelFormat: 'EMBEDDED',
            pixelOffset: off,
            pixelByteLength: end - off,
            paletteOffset: 0,
            paletteFormat: 'RGBA8888',
            paletteEntries: 0,
            swizzleMode: 'none',
            clutOrder: 'linear',
            dxtBlockSwap: false,
            ps2AlphaScale: false,
            flipY: false,
            littleEndian: true,
            nibbleSwap4Bit: false,
          };
          entries.push({
            id: `${archiveId}-${idx}-${off}`,
            archiveId,
            archiveName,
            index: idx,
            name: `${baseName}_jpg_${String(idx).padStart(2, '0')}`,
            containerType: 'Embedded Image',
            headerOffset: off,
            headerByteLength: 4,
            mipmapCount: 1,
            params,
            autoParams: { ...params },
            isModified: false,
            status: 'ok',
            statusNote: 'Carved JPEG stream',
            embeddedMime: 'image/jpeg',
            embeddedByteLength: end - off,
            imageData,
            previewUrl,
          });
          off = end - 1;
          continue;
        }
      }
    }

    // Embedded BMP
    if (bytes[off] === 0x42 && bytes[off + 1] === 0x4d && off + 54 <= bytes.length) {
      const fileSize = view.getUint32(off + 2, true);
      const dataOff = view.getUint32(off + 10, true);
      const dibSize = view.getUint32(off + 14, true);
      if (
        (dibSize === 40 || dibSize === 108 || dibSize === 124) &&
        fileSize > 54 &&
        off + fileSize <= bytes.length &&
        dataOff >= 54 &&
        dataOff < fileSize
      ) {
        const slice = bytes.subarray(off, off + fileSize);
        const { imageData, previewUrl } = await decodeEmbeddedImageToData(slice, 'image/bmp');
        if (imageData && previewUrl) {
          const idx = startIndex + entries.length;
          const params: DecodeParams = {
            width: imageData.width,
            height: imageData.height,
            pixelFormat: 'EMBEDDED',
            pixelOffset: off + dataOff,
            pixelByteLength: fileSize - dataOff,
            paletteOffset: 0,
            paletteFormat: 'RGBA8888',
            paletteEntries: 0,
            swizzleMode: 'none',
            clutOrder: 'linear',
            dxtBlockSwap: false,
            ps2AlphaScale: false,
            flipY: false,
            littleEndian: true,
            nibbleSwap4Bit: false,
          };
          entries.push({
            id: `${archiveId}-${idx}-${off}`,
            archiveId,
            archiveName,
            index: idx,
            name: `${baseName}_bmp_${String(idx).padStart(2, '0')}`,
            containerType: 'Embedded Image',
            headerOffset: off,
            headerByteLength: dataOff,
            mipmapCount: 1,
            params,
            autoParams: { ...params },
            isModified: false,
            status: 'ok',
            statusNote: 'Carved BMP image',
            embeddedMime: 'image/bmp',
            embeddedByteLength: fileSize,
            imageData,
            previewUrl,
          });
          off = off + fileSize - 1;
        }
      }
    }
  }

  // Fallback check: whole-file TGA if nothing else matched
  if (entries.length === 0 && consumedRanges.length === 0) {
    const tgaData = decodeTgaToImageData(bytes);
    if (tgaData) {
      const params: DecodeParams = {
        width: tgaData.width,
        height: tgaData.height,
        pixelFormat: 'EMBEDDED',
        pixelOffset: 18,
        pixelByteLength: bytes.length - 18,
        paletteOffset: 0,
        paletteFormat: 'RGBA8888',
        paletteEntries: 0,
        swizzleMode: 'none',
        clutOrder: 'linear',
        dxtBlockSwap: false,
        ps2AlphaScale: false,
        flipY: false,
        littleEndian: true,
        nibbleSwap4Bit: false,
      };
      entries.push({
        id: `${archiveId}-0-tga`,
        archiveId,
        archiveName,
        index: startIndex,
        name: `${baseName}_tga`,
        containerType: 'Embedded Image',
        headerOffset: 0,
        headerByteLength: 18,
        mipmapCount: 1,
        params,
        autoParams: { ...params },
        isModified: false,
        status: 'ok',
        statusNote: 'Decoded TGA texture',
        imageData: tgaData,
        previewUrl: imageDataToDataUrl(tgaData, 'RGBA'),
      });
    }
  }

  return entries;
}

function guessRawDimensions(byteLength: number): { width: number; height: number; format: PixelFormat } {
  const candidates = [512, 256, 128, 64, 32, 16];
  // Check exact RGBA8888 square match first
  for (const dim of candidates) {
    if (byteLength === dim * dim * 4) return { width: dim, height: dim, format: 'RGBA8888' };
  }
  for (const dim of candidates) {
    if (byteLength >= dim * dim * 4) return { width: dim, height: dim, format: 'RGBA8888' };
  }
  const side = Math.max(8, Math.min(256, Math.floor(Math.sqrt(byteLength / 4))));
  return { width: side, height: side, format: 'RGBA8888' };
}

async function tryInflateZlib(buffer: ArrayBuffer): Promise<ArrayBuffer | null> {
  if (typeof DecompressionStream === 'undefined') return null;
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 8) return null;
  // Standard zlib header bytes: 0x78 followed by 0x01, 0x5E, 0x9C, or 0xDA
  const cmf = bytes[0];
  const flg = bytes[1];
  if (cmf !== 0x78 || ((cmf << 8) | flg) % 31 !== 0) return null;
  try {
    const stream = new Blob([buffer]).stream().pipeThrough(new DecompressionStream('deflate'));
    const out = await new Response(stream).arrayBuffer();
    return out.byteLength > 0 ? out : null;
  } catch {
    return null;
  }
}

function computeEntropy(bytes: Uint8Array): number {
  const sampleLen = Math.min(bytes.length, 65536);
  if (sampleLen === 0) return 0;
  const counts = new Uint32Array(256);
  for (let i = 0; i < sampleLen; i++) counts[bytes[i]]++;
  let entropy = 0;
  for (let i = 0; i < 256; i++) {
    if (counts[i] === 0) continue;
    const p = counts[i] / sampleLen;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

const XBOX_NV2A_FORMAT_MAP: Record<
  number,
  { format: PixelFormat; swizzled: boolean; label: string }
> = {
  0x00: { format: 'L8', swizzled: true, label: 'L8' },
  0x01: { format: 'A8', swizzled: true, label: 'AL8' },
  0x02: { format: 'ARGB1555', swizzled: true, label: 'A1R5G5B5' },
  0x03: { format: 'ARGB1555', swizzled: true, label: 'X1R5G5B5' },
  0x04: { format: 'ARGB4444', swizzled: true, label: 'A4R4G4B4' },
  0x05: { format: 'RGB565', swizzled: true, label: 'R5G6B5' },
  0x06: { format: 'BGRA8888', swizzled: true, label: 'A8R8G8B8' },
  0x07: { format: 'BGRX8888', swizzled: true, label: 'X8R8G8B8' },
  0x0b: { format: 'INDEXED8', swizzled: true, label: 'P8' },
  0x0c: { format: 'DXT1', swizzled: false, label: 'DXT1' },
  0x0e: { format: 'DXT3', swizzled: false, label: 'DXT3' },
  0x0f: { format: 'DXT5', swizzled: false, label: 'DXT5' },
  0x10: { format: 'ARGB1555', swizzled: false, label: 'LIN_A1R5G5B5' },
  0x11: { format: 'RGB565', swizzled: false, label: 'LIN_R5G6B5' },
  0x12: { format: 'BGRA8888', swizzled: false, label: 'LIN_A8R8G8B8' },
  0x13: { format: 'L8', swizzled: false, label: 'LIN_L8' },
  0x19: { format: 'A8', swizzled: true, label: 'A8' },
  0x1a: { format: 'LA88', swizzled: true, label: 'A8L8' },
  0x1c: { format: 'ARGB1555', swizzled: false, label: 'LIN_X1R5G5B5' },
  0x1d: { format: 'ARGB4444', swizzled: false, label: 'LIN_A4R4G4B4' },
  0x1e: { format: 'BGRX8888', swizzled: false, label: 'LIN_X8R8G8B8' },
  0x1f: { format: 'A8', swizzled: false, label: 'LIN_A8' },
  0x20: { format: 'LA88', swizzled: false, label: 'LIN_A8L8' },
  0x3a: { format: 'RGBA8888', swizzled: true, label: 'A8B8G8R8' },
  0x3f: { format: 'RGBA8888', swizzled: false, label: 'LIN_A8B8G8R8' },
};

function decodeXboxD3DTextureDescriptor(
  view: DataView,
  off: number,
  dataBase: number,
  totalLen: number
): {
  width: number;
  height: number;
  mips: number;
  pixelOffset: number;
  pixelBytes: number;
  pixelFormat: PixelFormat;
  swizzled: boolean;
  label: string;
} | null {
  if (off + 20 > totalLen) return null;
  const common = view.getUint32(off, true);
  const dataOff = view.getUint32(off + 4, true);
  const lock = view.getUint32(off + 8, true);
  const format = view.getUint32(off + 12, true);
  const size = view.getUint32(off + 16, true);

  // D3DRTYPE_TEXTURE == 0x4 shifted into bits 16..18
  const rtype = (common >> 16) & 0x07;
  const refLow = common & 0xffff;
  if (rtype !== 0x04 || refLow === 0 || refLow > 64) return null;
  if (lock !== 0) return null;

  const dim = (format >> 4) & 0x0f;
  if (dim !== 2) return null;

  const fmtByte = (format >> 8) & 0xff;
  const mapped = XBOX_NV2A_FORMAT_MAP[fmtByte];
  if (!mapped) return null;

  const mips = Math.max(1, (format >> 16) & 0x0f);
  const uShift = (format >> 20) & 0x0f;
  const vShift = (format >> 24) & 0x0f;

  let width = 0;
  let height = 0;
  if (!mapped.swizzled && size !== 0 && mapped.format !== 'DXT1' && mapped.format !== 'DXT3' && mapped.format !== 'DXT5') {
    width = (size & 0x0fff) + 1;
    height = ((size >> 12) & 0x0fff) + 1;
  } else {
    if (uShift < 2 || uShift > 11 || vShift < 2 || vShift > 11) return null;
    width = 1 << uShift;
    height = 1 << vShift;
  }

  if (!isReasonableDim(width) || !isReasonableDim(height)) return null;

  const pixelOffset = dataBase + dataOff;
  const pixelBytes = estimatePixelByteLength(width, height, mapped.format);
  if (pixelOffset < 0 || pixelOffset >= totalLen || pixelOffset + pixelBytes > totalLen) {
    return null;
  }

  return {
    width,
    height,
    mips,
    pixelOffset,
    pixelBytes,
    pixelFormat: mapped.format,
    swizzled: mapped.swizzled,
    label: mapped.label,
  };
}

/**
 * Scan buffer for Microsoft Xbox Packed Resource containers ("XPR0" = 0x58 0x50 0x52 0x30).
 */
function scanXpr0(
  buffer: ArrayBuffer,
  bytes: Uint8Array,
  view: DataView,
  archiveId: string,
  archiveName: string,
  baseName: string,
  startIndex: number
): { entries: TextureEntry[]; consumedRanges: [number, number][] } {
  const entries: TextureEntry[] = [];
  const consumedRanges: [number, number][] = [];
  const xprMagic = [0x58, 0x50, 0x52, 0x30]; // "XPR0"

  for (let off = 0; off + 32 <= bytes.length; off++) {
    if (!matchMagic(bytes, off, xprMagic)) continue;
    const totalSize = view.getUint32(off + 4, true);
    const headerSize = view.getUint32(off + 8, true);
    if (headerSize < 20 || headerSize > bytes.length - off) continue;

    const dataBase = off + headerSize;
    let ptr = off + 12;
    let parsedAny = false;

    while (ptr + 20 <= dataBase) {
      const common = view.getUint32(ptr, true);
      if (common === 0xffffffff) break;

      const desc = decodeXboxD3DTextureDescriptor(view, ptr, dataBase, bytes.length);
      if (desc) {
        const isIndexed = desc.pixelFormat === 'INDEXED8';
        const params: DecodeParams = {
          width: desc.width,
          height: desc.height,
          pixelFormat: desc.pixelFormat,
          pixelOffset: desc.pixelOffset,
          pixelByteLength: desc.pixelBytes,
          paletteOffset: isIndexed ? Math.max(0, desc.pixelOffset - 1024) : 0,
          paletteFormat: 'BGRA8888',
          paletteEntries: 256,
          swizzleMode: desc.swizzled ? 'xbox_morton' : 'none',
          clutOrder: 'linear',
          dxtBlockSwap: false,
          ps2AlphaScale: false,
          flipY: false,
          littleEndian: true,
          nibbleSwap4Bit: false,
        };
        const idx = startIndex + entries.length;
        entries.push(
          buildEntryFromParams(
            archiveId,
            archiveName,
            buffer,
            idx,
            `${baseName}_xpr_${String(idx).padStart(2, '0')}_${desc.label.toLowerCase()}`,
            'XPR0',
            ptr,
            20,
            desc.mips,
            params,
            `Xbox XPR0 ${desc.label}${desc.swizzled ? ' · Morton unswizzled' : ''}`
          )
        );
        consumedRanges.push([desc.pixelOffset, desc.pixelOffset + desc.pixelBytes]);
        parsedAny = true;
      }
      ptr += 20;
    }

    if (parsedAny) {
      const end = totalSize > 0 && off + totalSize <= bytes.length ? off + totalSize : dataBase;
      consumedRanges.push([off, dataBase]);
      off = Math.max(off, end - 1);
    }
  }

  return { entries, consumedRanges };
}

function scoreDxtColorBlock(bytes: Uint8Array, offset: number): number {
  if (offset + 8 > bytes.length) return -1;
  const c0 = bytes[offset] | (bytes[offset + 1] << 8);
  const c1 = bytes[offset + 2] | (bytes[offset + 3] << 8);
  const b0 = bytes[offset + 4];
  const b1 = bytes[offset + 5];
  const b2 = bytes[offset + 6];
  const b3 = bytes[offset + 7];

  // Solid single-color block is a very strong DXT signature
  if (c0 === c1 && b0 === 0 && b1 === 0 && b2 === 0 && b3 === 0) {
    return c0 === 0 ? 0.5 : 1.0;
  }

  const r0 = (c0 >> 11) & 0x1f;
  const g0 = (c0 >> 5) & 0x3f;
  const b0c = c0 & 0x1f;
  const r1 = (c1 >> 11) & 0x1f;
  const g1 = (c1 >> 5) & 0x3f;
  const b1c = c1 & 0x1f;

  // Normalized RGB distance between endpoints (real 4x4 texel blocks usually stay close)
  const dr = Math.abs(r0 - r1) / 31;
  const dg = Math.abs(g0 - g1) / 63;
  const db = Math.abs(b0c - b1c) / 31;
  const colorDist = (dr + dg + db) / 3;

  // Vertical coherence in 2-bit index rows
  let rowMatches = 0;
  if (b0 === b1) rowMatches++;
  if (b1 === b2) rowMatches++;
  if (b2 === b3) rowMatches++;

  let score = 0;
  if (colorDist < 0.25) score += 0.55;
  else if (colorDist < 0.45) score += 0.2;
  if (rowMatches >= 1) score += 0.45;
  else if ((b0 & 0x0f) === (b1 & 0x0f) || (b2 & 0x0f) === (b3 & 0x0f)) score += 0.2;
  return Math.min(1, score);
}

function isAllSameByte(bytes: Uint8Array, offset: number, len: number, val: number): boolean {
  for (let i = 0; i < len; i++) {
    if (bytes[offset + i] !== val) return false;
  }
  return true;
}

function isAlphaHalf8Bytes(bytes: Uint8Array, offset: number): boolean {
  if (offset + 8 > bytes.length) return false;
  // All-zero (transparent DXT3 or DXT5) or all-FF (opaque DXT3)
  if (isAllSameByte(bytes, offset, 8, 0x00) || isAllSameByte(bytes, offset, 8, 0xff)) {
    return true;
  }
  // Opaque DXT5 alpha block: a0=0xFF, a1=0xFF, indices=0
  if (bytes[offset] === 0xff && bytes[offset + 1] === 0xff) {
    let tailZero = true;
    for (let i = 2; i < 8; i++) {
      if (bytes[offset + i] !== 0) {
        tailZero = false;
        break;
      }
    }
    if (tailZero) return true;
  }
  // DXT3 uniform-row alpha pattern (e.g., 00 00 00 00 88 88 FF FF)
  if (
    bytes[offset] === bytes[offset + 1] &&
    bytes[offset + 2] === bytes[offset + 3] &&
    bytes[offset + 4] === bytes[offset + 5] &&
    bytes[offset + 6] === bytes[offset + 7] &&
    (bytes[offset] === 0 || bytes[offset + 6] === 0 || bytes[offset] === 0xff || bytes[offset + 6] === 0xff)
  ) {
    return true;
  }
  return false;
}

function looksLikeDxt1Blocks(bytes: Uint8Array, offset: number, blockCount = 12): boolean {
  const maxBlocks = Math.min(blockCount, Math.floor((bytes.length - offset) / 8));
  if (maxBlocks < 4) return false;
  let totalScore = 0;
  let nonZero = 0;
  let evenAlphaCount = 0;
  let oddAlphaCount = 0;
  let pairCount = 0;
  for (let i = 0; i < maxBlocks; i++) {
    const off = offset + i * 8;
    const isZero8 = isAllSameByte(bytes, off, 8, 0x00);
    const isAlpha8 = isAlphaHalf8Bytes(bytes, off);
    if ((i & 1) === 0) {
      pairCount++;
      if (isAlpha8) evenAlphaCount++;
    } else if (isAlpha8) {
      oddAlphaCount++;
    }
    const s = scoreDxtColorBlock(bytes, off);
    if (s < 0) break;
    totalScore += s;
    if (!isZero8) {
      nonZero++;
    }
  }
  // Reject alternating [alpha][color] layout (DXT3/DXT5 misread as DXT1)
  if (pairCount >= 3 && evenAlphaCount >= Math.ceil(pairCount * 0.65) && oddAlphaCount < evenAlphaCount) {
    return false;
  }
  return nonZero >= 1 && totalScore / maxBlocks >= 0.55;
}

function looksLikeDxt35Blocks(
  bytes: Uint8Array,
  offset: number,
  blockCount = 12,
  maxEnd = bytes.length
): boolean {
  const availBytes = Math.max(0, Math.min(bytes.length, maxEnd) - offset);
  const maxBlocks = Math.min(blockCount, Math.floor(availBytes / 16));
  if (maxBlocks < 4) return false;
  let oddColorScore = 0;
  let oddNonZero = 0;
  let evenAlphaLike = 0;
  let evenColorNonAlpha = 0;
  for (let i = 0; i < maxBlocks; i++) {
    const off = offset + i * 16;
    const evenIsAlpha = isAlphaHalf8Bytes(bytes, off);
    if (evenIsAlpha) {
      evenAlphaLike++;
    } else {
      evenColorNonAlpha++;
    }
    const s = scoreDxtColorBlock(bytes, off + 8);
    if (s < 0) break;
    oddColorScore += s;
    if (!isAllSameByte(bytes, off + 8, 8, 0x00)) {
      oddNonZero++;
    }
  }
  // Strong alternating [alpha][valid color] signature (like dragon_tank.txb)
  if (
    oddNonZero >= 1 &&
    evenAlphaLike >= Math.ceil(maxBlocks * 0.5) &&
    evenAlphaLike > evenColorNonAlpha &&
    oddColorScore / maxBlocks >= 0.5
  ) {
    return true;
  }
  return false;
}

function detectDxt3VsDxt5(
  bytes: Uint8Array,
  offset: number,
  maxEnd: number,
  defaultFmt: 'DXT3' | 'DXT5' = 'DXT3'
): { format: 'DXT3' | 'DXT5'; dxt3Votes: number; dxt5Votes: number } {
  const availBytes = Math.max(0, Math.min(bytes.length, maxEnd) - offset);
  const scanBlocks = Math.min(4096, Math.floor(availBytes / 16));
  let dxt3Votes = 0;
  let dxt5Votes = 0;

  for (let i = 0; i < scanBlocks; i++) {
    const off = offset + i * 16;
    if (off + 8 > bytes.length) break;
    const b0 = bytes[off];
    const b1 = bytes[off + 1];
    const b2 = bytes[off + 2];
    const b3 = bytes[off + 3];
    const b4 = bytes[off + 4];
    const b5 = bytes[off + 5];
    const b6 = bytes[off + 6];
    const b7 = bytes[off + 7];

    // All-zero block is ambiguous (transparent in both DXT3 and DXT5)
    if ((b0 | b1 | b2 | b3 | b4 | b5 | b6 | b7) === 0) continue;

    // Classic opaque solid alpha fingerprint:
    // DXT5 = FF FF 00 00 00 00 00 00, DXT3 = FF FF FF FF FF FF FF FF
    if (b0 === 0xff && b1 === 0xff) {
      if ((b2 | b3 | b4 | b5 | b6 | b7) === 0) {
        dxt5Votes += 3;
        continue;
      }
      if ((b2 & b3 & b4 & b5 & b6 & b7) === 0xff) {
        dxt3Votes += 3;
        continue;
      }
    }

    // DXT5 solid non-FF alpha block: a0 === a1 and all 48 index bits zero
    if (b0 === b1 && (b2 | b3 | b4 | b5 | b6 | b7) === 0 && b0 !== 0) {
      dxt5Votes += 2;
      continue;
    }

    // DXT3 partial 4-bit row alpha: first row is 0x0000 while later rows have nibbles
    if (b0 === 0 && b1 === 0 && (b2 | b3 | b4 | b5 | b6 | b7) !== 0) {
      dxt3Votes += 1;
      continue;
    }

    // DXT3 near-opaque 4-bit nibble alpha blocks (e.g., FF FF FF FE FF FF EF FF)
    if (
      b0 >= 0xe0 &&
      b1 >= 0xe0 &&
      b2 >= 0xe0 &&
      b3 >= 0xe0 &&
      b4 >= 0xe0 &&
      b5 >= 0xe0 &&
      b6 >= 0xe0 &&
      b7 >= 0xe0
    ) {
      dxt3Votes += 2;
      continue;
    }

    // DXT3 uniform per-row 4-bit alpha blocks (e.g. 00 00 88 88 FF FF FF FF)
    if (b0 === b1 && b2 === b3 && b4 === b5 && b6 === b7) {
      dxt3Votes += 1;
    }
  }

  if (dxt5Votes > dxt3Votes) return { format: 'DXT5', dxt3Votes, dxt5Votes };
  if (dxt3Votes > dxt5Votes) return { format: 'DXT3', dxt3Votes, dxt5Votes };
  return { format: defaultFmt, dxt3Votes, dxt5Votes };
}

function findTxrbOffsets(bytes: Uint8Array, view: DataView): number[] {
  const txrbMagic = [0x54, 0x58, 0x52, 0x42]; // "TXRB"
  const offsets: number[] = [];
  for (let off = 0; off + 32 <= bytes.length; off += 4) {
    if (!matchMagic(bytes, off, txrbMagic)) continue;
    if (off === 0) {
      offsets.push(0);
      continue;
    }
    const f04 = view.getUint32(off + 4, true);
    const f08 = view.getUint32(off + 8, true);
    const f0c = view.getUint32(off + 12, true);
    const f14 = view.getUint32(off + 0x14, true);
    // Guard against random 4-byte ASCII collisions inside texture pixels
    const plausibleHdr =
      (f08 === 0 && f0c === 0) ||
      isPowerOfTwo(f14) ||
      (f04 > 0 && f04 <= 128 && looksLikeDxt1Blocks(bytes, off + 0x20, 8));
    if (plausibleHdr) {
      offsets.push(off);
    }
  }
  return offsets;
}

function chooseTxrbDimensions(
  val14: number,
  val18: number,
  avail: number,
  fmt: PixelFormat
): { width: number; height: number } {
  // Start with val14 if it is a clean power-of-two width (e.g. 0x200 = 512 in w_sab.txb)
  let width = isPowerOfTwo(val14) && val14 >= 16 && val14 <= 2048 ? val14 : 256;
  const hi18 = (val18 >> 8) & 0xff;
  // If val18 is an exact power of two, honor it directly
  if (isPowerOfTwo(val18) && val18 >= 16 && val18 <= 2048) {
    const needed = estimatePixelByteLength(width, val18, fmt);
    if (needed <= avail) return { width, height: val18 };
  }

  // Prefer square (e.g., 512x512) when it fits so any trailing mipmaps/sub-textures
  // are also visible immediately; otherwise pick largest power-of-two height fitting.
  const heightCandidates =
    hi18 === 0x01 && width >= 512 ? [512, 256, 128, 64, 32] : [width, width * 2, width / 2, 256, 128, 64, 32];
  for (const rawH of heightCandidates) {
    const h = Math.round(rawH);
    if (!isPowerOfTwo(h) || h < 16 || h > 2048) continue;
    if (estimatePixelByteLength(width, h, fmt) <= avail) {
      return { width, height: h };
    }
  }

  // Shrink width if chunk is smaller than width x 16
  while (width > 16 && estimatePixelByteLength(width, 16, fmt) > avail) {
    width >>= 1;
  }
  let height = 16;
  while (height * 2 <= width && estimatePixelByteLength(width, height * 2, fmt) <= avail) {
    height <<= 1;
  }
  return { width, height };
}

/**
 * Scan buffer for Sega / Smilebit original Xbox TXRB containers ("TXRB" = 0x54 0x58 0x52 0x42),
 * used in GunValkyrie, Panzer Dragoon Orta, and related Smilebit Xbox releases.
 * Supports embedded Xbox D3DTexture 20-byte descriptors as well as Smilebit's direct
 * 32-byte TXRB header followed immediately at +0x20 by raw DXT1/DXT3/DXT5 blocks.
 */
function scanXboxTxrb(
  buffer: ArrayBuffer,
  bytes: Uint8Array,
  view: DataView,
  archiveId: string,
  archiveName: string,
  baseName: string,
  startIndex: number
): { entries: TextureEntry[]; consumedRanges: [number, number][] } {
  const entries: TextureEntry[] = [];
  const consumedRanges: [number, number][] = [];
  const txrbMagic = [0x54, 0x58, 0x52, 0x42]; // "TXRB"

  if (!matchMagic(bytes, 0, txrbMagic)) {
    return { entries, consumedRanges };
  }

  // 1. Check for embedded Xbox D3DTexture descriptors aligned on 4-byte boundaries
  const seenOffsets = new Set<number>();
  const scanEnd = Math.min(bytes.length - 20, 0x4000);
  const candidateBases = [0, 0x20, 0x40, 0x80, 0x100, 0x800];

  for (let off = 4; off <= scanEnd; off += 4) {
    const common = view.getUint32(off, true);
    // Strict match on common Xbox D3DTexture Resource header pattern
    if ((common & 0x00070000) !== 0x00040000) continue;
    const refLow = common & 0xffff;
    if (refLow !== 1) continue;

    for (const base of candidateBases) {
      if (base >= bytes.length) continue;
      const desc = decodeXboxD3DTextureDescriptor(view, off, base, bytes.length);
      if (!desc) continue;
      if (seenOffsets.has(desc.pixelOffset)) break;
      seenOffsets.add(desc.pixelOffset);

      const isIndexed = desc.pixelFormat === 'INDEXED8';
      const params: DecodeParams = {
        width: desc.width,
        height: desc.height,
        pixelFormat: desc.pixelFormat,
        pixelOffset: desc.pixelOffset,
        pixelByteLength: desc.pixelBytes,
        paletteOffset: isIndexed ? Math.max(0, desc.pixelOffset - 1024) : 0,
        paletteFormat: 'BGRA8888',
        paletteEntries: 256,
        swizzleMode: desc.swizzled ? 'xbox_morton' : 'none',
        clutOrder: 'linear',
        dxtBlockSwap: false,
        ps2AlphaScale: false,
        flipY: false,
        littleEndian: true,
        nibbleSwap4Bit: false,
      };
      const idx = startIndex + entries.length;
      entries.push(
        buildEntryFromParams(
          archiveId,
          archiveName,
          buffer,
          idx,
          `${baseName}_txrb_${String(idx).padStart(2, '0')}_${desc.label.toLowerCase()}`,
          'TXRB',
          off,
          20,
          desc.mips,
          params,
          `Smilebit TXRB · Xbox D3D ${desc.label}${desc.swizzled ? ' · Morton' : ''}`
        )
      );
      consumedRanges.push([desc.pixelOffset, desc.pixelOffset + desc.pixelBytes]);
      break;
    }
  }

  if (entries.length > 0) {
    return { entries, consumedRanges };
  }

  // 2. Smilebit 16-byte TXRB file header + sequential (16-byte entry header + pixel data) bank walker.
  //    Layout verified across w_sab.txb, dragon_tank.txb, ggdra_lv1.txb, txo_h_ice01.txb,
  //    txo_s2_h_suimen01.txb, planet.txb, txg_st04.txb (74 entries), and d1g_st07.txb (55 entries):
  //      File header @ +0x00 (16B): "TXRB", u32 texCount, u32 0, u32 0
  //      Entry header (16B): u32 index (0..texCount-1), u32 size (1 or PoT),
  //                          u8 fmt, u8 mipOrComp (0=uncompressed NV2A, >0=compressed DXT),
  //                          u8 flagA, u8 0, u32 extra
  const isStrictTxrbEntryHeader = (
    p: number,
    expectedIdx: number,
    maxEnd: number,
    requireCommonFmt = false
  ): boolean => {
    if (p < 0 || p + 16 > maxEnd) return false;
    if (view.getUint32(p, true) !== expectedIdx) return false;
    const size = view.getUint32(p + 4, true);
    if (size !== 1 && (!isPowerOfTwo(size) || size < 4 || size > 2048)) return false;
    const fmt = bytes[p + 8];
    const b9 = bytes[p + 9];
    const bA = bytes[p + 10];
    const bB = bytes[p + 11];
    const extra = view.getUint32(p + 12, true);
    if (fmt > 0x3f || b9 > 16 || bA > 0xff || bB !== 0 || extra > 0xffff) return false;
    if (requireCommonFmt) {
      if (size > 1) {
        if (b9 === 0) {
          if (!XBOX_NV2A_FORMAT_MAP[fmt]) return false;
        } else if (fmt !== 0x05 && fmt !== 0x06 && fmt !== 0x07) {
          return false;
        }
      }
      if (extra > 64) return false;
    }
    return true;
  };

  const sumMipBytes = (w: number, h: number, fmt: PixelFormat, levels: number): number => {
    let total = 0;
    let cw = w;
    let ch = h;
    for (let m = 0; m < levels; m++) {
      total += estimatePixelByteLength(cw, ch, fmt);
      if (cw <= 1 && ch <= 1) break;
      cw = Math.max(1, cw >> 1);
      ch = Math.max(1, ch >> 1);
    }
    return total;
  };

  const looksLikeX8R8G8B8 = (dataStart: number, maxEnd: number, squareSize: number): boolean => {
    const avail = maxEnd - dataStart;
    if (squareSize > 0 && avail < squareSize * squareSize * 4) return false;
    const sampleBytes = squareSize > 0 ? Math.min(avail, squareSize * squareSize * 4) : avail;
    const totalPixels = Math.floor(sampleBytes / 4);
    if (totalPixels < 4) return false;
    const samples = Math.min(64, totalPixels);
    const step = Math.max(1, Math.floor(totalPixels / samples));
    let zeroA = 0;
    let ffA = 0;
    let checked = 0;
    for (let i = 0; i < totalPixels && checked < samples; i += step) {
      const a = bytes[dataStart + i * 4 + 3];
      if (a === 0x00) zeroA++;
      else if (a === 0xff) ffA++;
      checked++;
    }
    return checked >= 4 && (zeroA / checked >= 0.9 || ffA / checked >= 0.9);
  };

  const decodeTxrbEntryMeta = (
    fmt: number,
    b9: number,
    dataStart: number,
    maxEnd: number,
    squareSize = 0
  ): {
    pixelFormat: PixelFormat;
    swizzleMode: DecodeParams['swizzleMode'];
    kindLabel: string;
    dxtAlphaDetail: string;
    isUncompressedNv2a: boolean;
  } | null => {
    // +0x09 === 0x00 -> uncompressed Xbox texture at +0x08 (Morton swizzled).
    // Verified in nh.txb #1, mg2.txb #1, txg_st04.txb #0, d1g_st07.txb #0:
    // Smilebit TXRB stores fmt=0x05, b9=0x00 as 32-bit X8R8G8B8 (byte3=0x00), NOT 16-bit R5G6B5.
    if (b9 === 0x00 && fmt === 0x05 && looksLikeX8R8G8B8(dataStart, maxEnd, squareSize)) {
      return {
        pixelFormat: 'BGRX8888',
        swizzleMode: 'xbox_morton',
        kindLabel: 'Xbox X8R8G8B8',
        dxtAlphaDetail: '',
        isUncompressedNv2a: true,
      };
    }

    if (b9 === 0x00 && XBOX_NV2A_FORMAT_MAP[fmt]) {
      const mapped = XBOX_NV2A_FORMAT_MAP[fmt];
      return {
        pixelFormat: mapped.format,
        swizzleMode: mapped.swizzled ? 'xbox_morton' : 'none',
        kindLabel: `Xbox ${mapped.label}`,
        dxtAlphaDetail: '',
        isUncompressedNv2a: true,
      };
    }

    // +0x09 !== 0x00 -> compressed block texture; +0x08 selects DXT format (NOT +0x09!).
    // Confirmed: txo_h_ice01.txb has (+0x08=0x06, +0x09=0x01) = DXT3, NOT DXT1.
    if (fmt === 0x05) {
      return {
        pixelFormat: 'DXT1',
        swizzleMode: 'none',
        kindLabel: 'DXT1',
        dxtAlphaDetail: '',
        isUncompressedNv2a: false,
      };
    }
    if (fmt === 0x06) {
      const alphaCheck = detectDxt3VsDxt5(bytes, dataStart, maxEnd, 'DXT3');
      const resolved =
        alphaCheck.dxt5Votes >= 12 && alphaCheck.dxt5Votes > alphaCheck.dxt3Votes * 3
          ? 'DXT5'
          : 'DXT3';
      const detail =
        alphaCheck.dxt3Votes > 0 || alphaCheck.dxt5Votes > 0
          ? ` · alpha vote DXT3=${alphaCheck.dxt3Votes}/DXT5=${alphaCheck.dxt5Votes}`
          : '';
      return {
        pixelFormat: resolved,
        swizzleMode: 'none',
        kindLabel: resolved,
        dxtAlphaDetail: detail,
        isUncompressedNv2a: false,
      };
    }
    if (fmt === 0x07) {
      return {
        pixelFormat: 'DXT5',
        swizzleMode: 'none',
        kindLabel: 'DXT5',
        dxtAlphaDetail: '',
        isUncompressedNv2a: false,
      };
    }

    // Fallback block-signature check for unknown format codes
    if (looksLikeDxt35Blocks(bytes, dataStart, 16, maxEnd)) {
      const alphaCheck = detectDxt3VsDxt5(bytes, dataStart, maxEnd, 'DXT3');
      return {
        pixelFormat: alphaCheck.format,
        swizzleMode: 'none',
        kindLabel: alphaCheck.format,
        dxtAlphaDetail: ` · alpha vote DXT3=${alphaCheck.dxt3Votes}/DXT5=${alphaCheck.dxt5Votes}`,
        isUncompressedNv2a: false,
      };
    }
    if (looksLikeDxt1Blocks(bytes, dataStart, 12)) {
      return {
        pixelFormat: 'DXT1',
        swizzleMode: 'none',
        kindLabel: 'DXT1',
        dxtAlphaDetail: '',
        isUncompressedNv2a: false,
      };
    }
    return null;
  };

  const findNextTxrbEntryOffset = (
    dataStart: number,
    expectedNextIdx: number,
    chunkEnd: number,
    size: number,
    pixelFormat: PixelFormat,
    b9: number,
    extra: number
  ): number | null => {
    if (size === 1) {
      if (isStrictTxrbEntryHeader(dataStart + 4, expectedNextIdx, chunkEnd, false)) {
        return dataStart + 4;
      }
      return null;
    }

    const mip0 = estimatePixelByteLength(size, size, pixelFormat);
    const candidates = new Set<number>([mip0]);
    if (b9 >= 2) candidates.add(sumMipBytes(size, size, pixelFormat, b9));
    if (extra >= 2) candidates.add(sumMipBytes(size, size, pixelFormat, extra));
    candidates.add(sumMipBytes(size, size, pixelFormat, 12));
    candidates.add(Math.max(16, Math.floor(mip0 / 2)));
    candidates.add(Math.max(16, Math.floor(mip0 / 4)));
    candidates.add(Math.max(16, Math.floor(mip0 / 8)));
    candidates.add(mip0 * 2);
    candidates.add(mip0 * 4);
    if (b9 >= 2) candidates.add(mip0 * b9);

    for (const sz of candidates) {
      for (const pad of [0, 4, 8, 12, 16]) {
        const nextPtr = dataStart + sz + pad;
        if (nextPtr + 16 <= chunkEnd && isStrictTxrbEntryHeader(nextPtr, expectedNextIdx, chunkEnd, false)) {
          return nextPtr;
        }
      }
    }

    // Bounded forward resync for unexpected mip counts, rectangular textures, or cubemap faces
    const scanStart = Math.min(chunkEnd, dataStart + 16);
    const alignedStart = Math.ceil(scanStart / 4) * 4;
    for (let p = alignedStart; p + 16 <= chunkEnd; p += 4) {
      if (isStrictTxrbEntryHeader(p, expectedNextIdx, chunkEnd, true)) {
        return p;
      }
    }
    return null;
  };

  const txrbOffsets = findTxrbOffsets(bytes, view);
  for (let b = 0; b < txrbOffsets.length; b++) {
    const bankOff = txrbOffsets[b];
    const chunkEnd = b + 1 < txrbOffsets.length ? txrbOffsets[b + 1] : bytes.length;
    if (bankOff + 32 > chunkEnd) continue;

    const texCount = view.getUint32(bankOff + 0x04, true);
    const f08 = view.getUint32(bankOff + 0x08, true);
    const f0c = view.getUint32(bankOff + 0x0c, true);

    const isSequentialBank =
      f08 === 0 &&
      f0c === 0 &&
      texCount >= 1 &&
      texCount <= 512 &&
      isStrictTxrbEntryHeader(bankOff + 0x10, 0, chunkEnd, false);

    if (isSequentialBank) {
      let ptr = bankOff + 0x10;
      let bankAdded = 0;

      for (let ti = 0; ti < texCount && ptr + 16 <= chunkEnd; ti++) {
        if (!isStrictTxrbEntryHeader(ptr, ti, chunkEnd, false)) break;

        const size = view.getUint32(ptr + 4, true);
        const fmt = bytes[ptr + 8];
        const b9 = bytes[ptr + 9];
        const bA = bytes[ptr + 10];
        const extra = view.getUint32(ptr + 12, true);
        const dataStart = ptr + 16;

        // 1x1 dummy placeholder entry (4 bytes, e.g. FF FF FF 00) — advance past without cluttering grid
        if (size === 1) {
          const nextPtr =
            ti + 1 < texCount
              ? findNextTxrbEntryOffset(dataStart, ti + 1, chunkEnd, 1, 'BGRA8888', b9, extra)
              : null;
          consumedRanges.push([ptr, Math.min(chunkEnd, dataStart + 4)]);
          if (nextPtr === null) break;
          ptr = nextPtr;
          continue;
        }

        const meta = decodeTxrbEntryMeta(fmt, b9, dataStart, chunkEnd, size);
        if (!meta) break;

        const nextPtr =
          ti + 1 < texCount
            ? findNextTxrbEntryOffset(dataStart, ti + 1, chunkEnd, size, meta.pixelFormat, b9, extra)
            : null;
        const entryEnd = nextPtr !== null ? nextPtr : chunkEnd;
        const avail = entryEnd - dataStart;

        // Infer exact height if entry byte distance indicates rectangular dimensions
        let width = size;
        let height = size;
        const sqBytes = estimatePixelByteLength(size, size, meta.pixelFormat);
        if (nextPtr !== null && avail >= 16) {
          const rectHeights = [
            Math.max(4, size >> 1),
            Math.max(4, size >> 2),
            Math.max(4, size >> 3),
            Math.min(2048, size << 1),
            Math.min(2048, size << 2),
          ];
          let matchedRect = false;
          for (const candH of rectHeights) {
            if (candH === size || candH < 4 || candH > 2048) continue;
            const rectBytes = estimatePixelByteLength(size, candH, meta.pixelFormat);
            if (Math.abs(avail - rectBytes) <= 16) {
              height = candH;
              matchedRect = true;
              break;
            }
          }
          if (!matchedRect && avail < sqBytes) {
            const dims = chooseTxrbDimensions(size, 0, avail, meta.pixelFormat);
            width = dims.width;
            height = dims.height;
          }
        } else if (avail < sqBytes) {
          const dims = chooseTxrbDimensions(size, 0, avail, meta.pixelFormat);
          width = dims.width;
          height = dims.height;
        }

        const pixelByteLength = estimatePixelByteLength(width, height, meta.pixelFormat);
        const chooseTxrbSwizzle = (): DecodeParams['swizzleMode'] => {
          if (!meta.isUncompressedNv2a || meta.swizzleMode !== 'xbox_morton') {
            return meta.swizzleMode;
          }
          const bpp = getBytesPerPixel(meta.pixelFormat);
          if (bpp < 1) return meta.swizzleMode;
          const kind: SwizzleSampleKind =
            meta.pixelFormat === 'BGRA8888' || meta.pixelFormat === 'BGRX8888'
              ? 'bgrx4'
              : meta.pixelFormat === 'RGB565'
              ? 'rgb565'
              : meta.pixelFormat === 'ARGB1555'
              ? 'argb1555'
              : meta.pixelFormat === 'ARGB4444'
              ? 'argb4444'
              : 'raw';
          const slice = bytes.subarray(dataStart, Math.min(chunkEnd, dataStart + pixelByteLength));
          return measureXboxSwizzleSmoothness(slice, width, height, bpp, kind).recommended;
        };

        const resolvedSwizzle = chooseTxrbSwizzle();
        const params: DecodeParams = {
          width,
          height,
          pixelFormat: meta.pixelFormat,
          pixelOffset: dataStart,
          pixelByteLength,
          paletteOffset: 0,
          paletteFormat: 'BGRA8888',
          paletteEntries: 256,
          swizzleMode: resolvedSwizzle,
          clutOrder: 'linear',
          dxtBlockSwap: false,
          ps2AlphaScale: false,
          flipY: false,
          littleEndian: true,
          nibbleSwap4Bit: false,
        };

        const idx = startIndex + entries.length;
        const hdrInfo = `entry #${ti}/${texCount} · fmt=0x${fmt.toString(16).toUpperCase().padStart(2, '0')}, mips/cmp=0x${b9.toString(16).toUpperCase().padStart(2, '0')}, flag=0x${bA.toString(16).toUpperCase().padStart(2, '0')}, extra=${extra}`;
        const swzLabel = meta.isUncompressedNv2a
          ? resolvedSwizzle === 'xbox_morton'
            ? ' (Morton)'
            : ' (Linear)'
          : '';
        const note = `Smilebit TXRB ${meta.kindLabel}${swzLabel} @ ${formatHexOffset(dataStart)} · ${hdrInfo}${meta.dxtAlphaDetail}`;

        entries.push(
          buildEntryFromParams(
            archiveId,
            archiveName,
            buffer,
            idx,
            `${baseName}_txrb_${String(ti).padStart(2, '0')}_${meta.pixelFormat.toLowerCase()}`,
            'TXRB',
            ptr,
            16,
            Math.max(1, b9),
            params,
            note
          )
        );
        consumedRanges.push([ptr, Math.min(entryEnd, dataStart + pixelByteLength)]);
        bankAdded++;

        if (nextPtr === null) break;
        ptr = nextPtr;
      }

      if (bankAdded > 0) continue;
    }

    // Legacy single-entry fallback if header did not match sequential layout
    const dataStart = bankOff + 0x20;
    const avail = chunkEnd - dataStart;
    if (avail < 32) continue;

    const val04 = view.getUint32(bankOff + 0x04, true);
    const val14 = view.getUint32(bankOff + 0x14, true);
    const val18 = view.getUint32(bankOff + 0x18, true);
    const val1c = view.getUint32(bankOff + 0x1c, true);
    const fmt = val18 & 0xff;
    const b9 = (val18 >> 8) & 0xff;
    const meta = decodeTxrbEntryMeta(
      fmt,
      b9,
      dataStart,
      chunkEnd,
      isPowerOfTwo(val14) && val14 >= 4 && val14 <= 2048 ? val14 : 0
    );
    if (!meta) continue;

    const { width, height } = chooseTxrbDimensions(val14, val18, avail, meta.pixelFormat);
    const pixelByteLength = estimatePixelByteLength(width, height, meta.pixelFormat);
    let legacySwizzle: DecodeParams['swizzleMode'] = meta.swizzleMode;
    if (meta.isUncompressedNv2a && meta.swizzleMode === 'xbox_morton') {
      const bpp = getBytesPerPixel(meta.pixelFormat);
      if (bpp >= 1) {
        const kind: SwizzleSampleKind =
          meta.pixelFormat === 'BGRA8888' || meta.pixelFormat === 'BGRX8888'
            ? 'bgrx4'
            : meta.pixelFormat === 'RGB565'
            ? 'rgb565'
            : meta.pixelFormat === 'ARGB1555'
            ? 'argb1555'
            : meta.pixelFormat === 'ARGB4444'
            ? 'argb4444'
            : 'raw';
        const slice = bytes.subarray(dataStart, Math.min(chunkEnd, dataStart + pixelByteLength));
        legacySwizzle = measureXboxSwizzleSmoothness(slice, width, height, bpp, kind).recommended;
      }
    }
    const params: DecodeParams = {
      width,
      height,
      pixelFormat: meta.pixelFormat,
      pixelOffset: dataStart,
      pixelByteLength,
      paletteOffset: 0,
      paletteFormat: 'BGRA8888',
      paletteEntries: 256,
      swizzleMode: legacySwizzle,
      clutOrder: 'linear',
      dxtBlockSwap: false,
      ps2AlphaScale: false,
      flipY: false,
      littleEndian: true,
      nibbleSwap4Bit: false,
    };

    const idx = startIndex + entries.length;
    const hdrSummary = `hdr f04=0x${val04.toString(16).toUpperCase().padStart(2, '0')} (${val04}), f14=${val14}, f18=0x${val18.toString(16).toUpperCase().padStart(6, '0')}, f1C=0x${val1c.toString(16).toUpperCase().padStart(2, '0')}`;
    const legacySwzLabel = meta.isUncompressedNv2a
      ? legacySwizzle === 'xbox_morton'
        ? ' (Morton)'
        : ' (Linear)'
      : '';
    const note = `Smilebit TXRB ${meta.kindLabel}${legacySwzLabel} @ ${formatHexOffset(dataStart)} · ${hdrSummary}${meta.dxtAlphaDetail}`;

    entries.push(
      buildEntryFromParams(
        archiveId,
        archiveName,
        buffer,
        idx,
        `${baseName}_txrb_${String(idx).padStart(2, '0')}_${meta.pixelFormat.toLowerCase()}`,
        'TXRB',
        bankOff,
        0x20,
        1,
        params,
        note
      )
    );
    consumedRanges.push([bankOff, Math.min(chunkEnd, dataStart + pixelByteLength)]);
  }

  return { entries, consumedRanges };
}

/**
 * Compute header signature, entropy, embedded power-of-2 dimensions, and exact-size
 * layout guesses to help recover unknown/variant TXB files instead of showing raw noise.
 */
export function analyzeArchiveDiagnostics(buffer: ArrayBuffer): ArchiveDiagnostics {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const head = bytes.subarray(0, Math.min(4, bytes.length));
  const magicHex = Array.from(head)
    .map((b) => b.toString(16).toUpperCase().padStart(2, '0'))
    .join(' ');
  const magicAscii = readAscii(bytes, 0, Math.min(4, bytes.length));
  const entropy = computeEntropy(bytes);
  const likelyCompressed = entropy > 7.6;
  const isXboxBank = magicAscii === 'TXRB' || magicAscii === 'XPR0';

  // Scan first 128 bytes for adjacent power-of-two width/height pairs (uint16 & uint32)
  const detectedDims: ArchiveDiagnostics['detectedDims'] = [];
  const seenDimKeys = new Set<string>();
  const addDim = (offset: number, w: number, h: number, endian: 'LE' | 'BE') => {
    if (!isPowerOfTwo(w) || !isPowerOfTwo(h) || w < 16 || h < 16 || w > 2048 || h > 2048) return;
    if (w / h > 8 || h / w > 8) return;
    const key = `${w}x${h}`;
    if (seenDimKeys.has(key)) return;
    seenDimKeys.add(key);
    detectedDims.push({ offset, width: w, height: h, endian });
  };

  const scanLimit = Math.min(128, bytes.length - 4);
  for (let off = 0; off <= scanLimit; off += 2) {
    addDim(off, view.getUint16(off, true), view.getUint16(off + 2, true), 'LE');
    addDim(off, view.getUint16(off, false), view.getUint16(off + 2, false), 'BE');
    if (off + 8 <= bytes.length) {
      addDim(off, view.getUint32(off, true), view.getUint32(off + 4, true), 'LE');
      addDim(off, view.getUint32(off, false), view.getUint32(off + 4, false), 'BE');
    }
  }

  // Exact file-size-matching candidate layouts for common TXB / Xbox TXRB headers
  const suggestions: SuggestedLayout[] = [];
  const headerOffsets = isXboxBank
    ? [0x10, 0x20, 0x30, 0x40, 0x60, 0x80, 0x100, 0x800]
    : [0x00, 0x10, 0x20, 0x30, 0x40, 0x80, 0x100];
  const dims: [number, number][] = [
    [1024, 512],
    [512, 512],
    [512, 256],
    [256, 256],
    [256, 128],
    [128, 128],
    [128, 64],
    [64, 64],
    [32, 32],
  ];
  const formats: { format: PixelFormat; bpp: number; label: string; extra?: Partial<SuggestedLayout> }[] = isXboxBank
    ? [
        { format: 'DXT1', bpp: 0.5, label: 'DXT1' },
        { format: 'DXT3', bpp: 1, label: 'DXT3' },
        { format: 'DXT5', bpp: 1, label: 'DXT5' },
        { format: 'BGRA8888', bpp: 4, label: 'A8R8G8B8 (Morton)', extra: { swizzleMode: 'xbox_morton' } },
        { format: 'ARGB1555', bpp: 2, label: 'A1R5G5B5 (Morton)', extra: { swizzleMode: 'xbox_morton' } },
        { format: 'ARGB4444', bpp: 2, label: 'A4R4G4B4 (Morton)', extra: { swizzleMode: 'xbox_morton' } },
        { format: 'RGB565', bpp: 2, label: 'R5G6B5 (Morton)', extra: { swizzleMode: 'xbox_morton' } },
        { format: 'INDEXED8', bpp: 1, label: 'P8 (Morton)', extra: { swizzleMode: 'xbox_morton' } },
      ]
    : [
        { format: 'RGBA8888', bpp: 4, label: 'RGBA8888' },
        { format: 'DXT5', bpp: 1, label: 'DXT5' },
        { format: 'DXT1', bpp: 0.5, label: 'DXT1' },
        { format: 'RGB565', bpp: 2, label: 'RGB565' },
        { format: 'INDEXED8', bpp: 1, label: 'PS2 8-bit CSM1', extra: { clutOrder: 'ps2_csm1', ps2AlphaScale: true } },
        { format: 'INDEXED4', bpp: 0.5, label: 'PS2 4-bit', extra: { clutOrder: 'linear', ps2AlphaScale: true } },
      ];

  // Prioritize detected header dimensions first
  for (const d of detectedDims.slice(0, 4)) {
    for (const hOff of headerOffsets) {
      if (hOff >= bytes.length) continue;
      const avail = bytes.length - hOff;
      for (const f of formats) {
        const palBytes = f.format === 'INDEXED8' ? 1024 : f.format === 'INDEXED4' ? 64 : 0;
        const needed = Math.ceil(d.width * d.height * f.bpp) + palBytes;
        if (Math.abs(avail - needed) <= 32) {
          suggestions.push({
            label: `${d.width}×${d.height} ${f.label} @ ${formatHexOffset(hOff)}`,
            width: d.width,
            height: d.height,
            pixelOffset: hOff,
            pixelFormat: f.format,
            paletteOffset: palBytes > 0 ? hOff + Math.ceil(d.width * d.height * f.bpp) : undefined,
            ...f.extra,
          });
        }
      }
    }
  }

  // Fallback exact-size sweep across standard square/2:1 dimensions
  if (suggestions.length < 6) {
    for (const [w, h] of dims) {
      for (const hOff of headerOffsets) {
        if (hOff >= bytes.length) continue;
        const avail = bytes.length - hOff;
        for (const f of formats) {
          const palBytes = f.format === 'INDEXED8' ? 1024 : f.format === 'INDEXED4' ? 64 : 0;
          const needed = Math.ceil(w * h * f.bpp) + palBytes;
          if (Math.abs(avail - needed) <= 16) {
            const exists = suggestions.some(
              (s) => s.width === w && s.height === h && s.pixelFormat === f.format && s.pixelOffset === hOff
            );
            if (!exists) {
              suggestions.push({
                label: `${w}×${h} ${f.label} @ ${formatHexOffset(hOff)}`,
                width: w,
                height: h,
                pixelOffset: hOff,
                pixelFormat: f.format,
                paletteOffset: palBytes > 0 ? hOff + Math.ceil(w * h * f.bpp) : undefined,
                ...f.extra,
              });
            }
          }
          if (suggestions.length >= 8) break;
        }
        if (suggestions.length >= 8) break;
      }
      if (suggestions.length >= 8) break;
    }
  }

  const txrbOffsets = magicAscii === 'TXRB' ? findTxrbOffsets(bytes, view) : undefined;

  return {
    magicHex: magicHex || '—',
    magicAscii: magicAscii || '—',
    entropy,
    likelyCompressed,
    detectedDims: detectedDims.slice(0, 6),
    suggestions: suggestions.slice(0, 8),
    txrbOffsets,
  };
}

interface MultNormChunk {
  index: number;
  start: number;
  size: number;
  end: number;
}

function isPow2InRange(n: number, min = 4, max = 2048): boolean {
  return n >= min && n <= max && (n & (n - 1)) === 0;
}

function expectedMipChainBytes(
  width: number,
  height: number,
  mipCount: number,
  format: PixelFormat
): number {
  const levels = Math.max(1, Math.min(13, mipCount));
  let total = 0;
  let w = width;
  let h = height;
  for (let i = 0; i < levels; i++) {
    if (format === 'DXT1') {
      total += Math.max(1, Math.ceil(w / 4)) * Math.max(1, Math.ceil(h / 4)) * 8;
    } else if (format === 'DXT3' || format === 'DXT5') {
      total += Math.max(1, Math.ceil(w / 4)) * Math.max(1, Math.ceil(h / 4)) * 16;
    } else if (
      format === 'RGBA8888' ||
      format === 'BGRA8888' ||
      format === 'BGRX8888' ||
      format === 'ABGR8888'
    ) {
      total += w * h * 4;
    } else if (
      format === 'RGB565' ||
      format === 'RGBA5551' ||
      format === 'ARGB1555' ||
      format === 'ABGR1555' ||
      format === 'RGBA4444' ||
      format === 'ARGB4444' ||
      format === 'LA88'
    ) {
      total += w * h * 2;
    } else {
      total += w * h;
    }
    if (w === 1 && h === 1) break;
    w = Math.max(1, w >> 1);
    h = Math.max(1, h >> 1);
  }
  return total;
}

function walkMultNormChunks(
  bytes: Uint8Array,
  view: DataView,
  baseOffset: number,
  maxEnd: number
): MultNormChunk[] | null {
  if (baseOffset + 0x20 > maxEnd) return null;
  const m0 = bytes[baseOffset];
  const m1 = bytes[baseOffset + 1];
  const m2 = bytes[baseOffset + 2];
  const m3 = bytes[baseOffset + 3];
  const isMult = m0 === 0x4d && m1 === 0x55 && m2 === 0x4c && m3 === 0x54;
  const isNorm = m0 === 0x4e && m1 === 0x4f && m2 === 0x52 && m3 === 0x4d;
  if (!isMult && !isNorm) return null;

  const count = view.getUint32(baseOffset + 4, true);
  if (count < 1 || count > 4096) return null;

  const chunks: MultNormChunk[] = [];
  let descOff = baseOffset + 0x10;
  for (let i = 0; i < count; i++) {
    if (descOff + 0x10 > maxEnd) break;
    const dataRel = view.getUint32(descOff, true);
    const nextRel = view.getUint32(descOff + 4, true);
    const dataSize = view.getUint32(descOff + 8, true);
    const start = baseOffset + dataRel;
    const end = Math.min(maxEnd, start + dataSize);
    if (dataSize > 0 && start >= baseOffset + 0x20 && start < maxEnd && end <= maxEnd) {
      chunks.push({ index: i, start, size: dataSize, end });
    }
    if (i + 1 >= count) break;
    if (nextRel === 0 || baseOffset + nextRel <= descOff || baseOffset + nextRel + 0x10 > maxEnd) {
      break;
    }
    descOff = baseOffset + nextRel;
  }
  return chunks;
}

/**
 * Scan Smilebit Jet Set Radio Future MULT/NORM containers (e.g. Akumu.dat):
 * Both MULT and NORM use a linked chain of 0x10-byte descriptors:
 *   +0x00: u32 dataRelOffset (from MULT/NORM header)
 *   +0x04: u32 nextDescRelOffset (from MULT/NORM header)
 *   +0x08: u32 dataSize
 * Leaf texture entries inside NORM store:
 *   +0x00..+0x0F: u32 textureId + padding
 *   +0x10..+0x1F: Smilebit TXRB texture header (u32 dim @+0x14, u8 fmt @+0x18, u8 b9 @+0x19, u32 mips @+0x1C)
 *   +0x20..end:   raw DXT1/DXT3/DXT5 or Morton-swizzled NV2A mipmap chain
 */
function scanXboxMultNorm(
  buffer: ArrayBuffer,
  bytes: Uint8Array,
  view: DataView,
  archiveId: string,
  archiveName: string,
  baseName: string,
  startIndex: number
): { entries: TextureEntry[]; consumedRanges: [number, number][]; sectionCount: number } {
  const entries: TextureEntry[] = [];
  const consumedRanges: [number, number][] = [];
  const topChunks = walkMultNormChunks(bytes, view, 0, bytes.length);
  if (!topChunks) {
    return { entries, consumedRanges, sectionCount: 0 };
  }

  const visit = (base: number, maxEnd: number, depth: number) => {
    if (depth > 4) return;
    const chunks = walkMultNormChunks(bytes, view, base, maxEnd);
    if (!chunks) return;

    for (const chunk of chunks) {
      if (chunk.size >= 0x20) {
        const c0 = bytes[chunk.start];
        const c1 = bytes[chunk.start + 1];
        const c2 = bytes[chunk.start + 2];
        const c3 = bytes[chunk.start + 3];
        const subIsMult = c0 === 0x4d && c1 === 0x55 && c2 === 0x4c && c3 === 0x54;
        const subIsNorm = c0 === 0x4e && c1 === 0x4f && c2 === 0x52 && c3 === 0x4d;
        if (subIsMult || subIsNorm) {
          visit(chunk.start, chunk.end, depth + 1);
          continue;
        }
      }

      // Leaf chunk: test JSRF texture layout (16B texId + 16B TXRB header + pixel bytes)
      if (chunk.size < 0x28) continue;
      const texId = view.getUint32(chunk.start, true);
      const hdr = chunk.start + 0x10;
      const dimRaw = view.getUint32(hdr + 0x04, true);
      const w16 = view.getUint16(hdr + 0x04, true);
      const h16 = view.getUint16(hdr + 0x06, true);
      const fmtByte = bytes[hdr + 0x08];
      const b9 = bytes[hdr + 0x09];
      const mipsRaw = view.getUint32(hdr + 0x0c, true);
      const dataStart = chunk.start + 0x20;
      const pixelBytes = chunk.size - 0x20;

      if (mipsRaw > 13) continue;
      const mips = Math.max(1, mipsRaw);

      // Build candidate (width, height) pairs
      const dimPairs: [number, number][] = [];
      if (h16 !== 0 && isPow2InRange(w16) && isPow2InRange(h16)) {
        dimPairs.push([w16, h16]);
      } else if (isPow2InRange(dimRaw)) {
        dimPairs.push([dimRaw, dimRaw]);
        for (const altH of [dimRaw >> 1, dimRaw << 1, dimRaw >> 2, dimRaw << 2]) {
          if (isPow2InRange(altH)) dimPairs.push([dimRaw, altH]);
        }
      } else {
        continue;
      }

      // Build candidate pixel formats ordered by Smilebit header flags
      const fmtCandidates: { format: PixelFormat; swizzle: DecodeParams['swizzleMode']; label: string }[] = [];
      const pushUnique = (format: PixelFormat, swizzle: DecodeParams['swizzleMode'], label: string) => {
        if (!fmtCandidates.some((c) => c.format === format)) {
          fmtCandidates.push({ format, swizzle, label });
        }
      };

      if (b9 !== 0x00) {
        if (fmtByte === 0x05) {
          pushUnique('DXT1', 'none', 'DXT1');
          pushUnique('DXT3', 'none', 'DXT3');
          pushUnique('DXT5', 'none', 'DXT5');
        } else if (fmtByte === 0x06) {
          const vote = detectDxt3VsDxt5(bytes, dataStart, chunk.end, 'DXT3');
          pushUnique(vote.format, 'none', vote.format);
          pushUnique(vote.format === 'DXT3' ? 'DXT5' : 'DXT3', 'none', vote.format === 'DXT3' ? 'DXT5' : 'DXT3');
          pushUnique('DXT1', 'none', 'DXT1');
        } else if (fmtByte === 0x07) {
          pushUnique('DXT5', 'none', 'DXT5');
          pushUnique('DXT3', 'none', 'DXT3');
          pushUnique('DXT1', 'none', 'DXT1');
        } else {
          pushUnique('DXT1', 'none', 'DXT1');
          pushUnique('DXT3', 'none', 'DXT3');
          pushUnique('DXT5', 'none', 'DXT5');
        }
      } else if (XBOX_NV2A_FORMAT_MAP[fmtByte]) {
        const mapped = XBOX_NV2A_FORMAT_MAP[fmtByte];
        pushUnique(mapped.format, mapped.swizzled ? 'xbox_morton' : 'none', mapped.label);
      }
      // Fallback exact-size checks for other common Xbox formats
      pushUnique('BGRA8888', 'xbox_morton', 'BGRA8888');
      pushUnique('BGRX8888', 'xbox_morton', 'BGRX8888');
      pushUnique('RGB565', 'xbox_morton', 'RGB565');
      pushUnique('ARGB4444', 'xbox_morton', 'ARGB4444');
      pushUnique('ARGB1555', 'xbox_morton', 'ARGB1555');
      pushUnique('A8', 'xbox_morton', 'A8');

      let chosen: {
        width: number;
        height: number;
        format: PixelFormat;
        swizzle: DecodeParams['swizzleMode'];
        label: string;
        mipCount: number;
      } | null = null;

      // Pass 1: exact match against declared mip-chain byte length
      for (const [w, h] of dimPairs) {
        for (const fc of fmtCandidates) {
          if (expectedMipChainBytes(w, h, mips, fc.format) === pixelBytes) {
            chosen = { width: w, height: h, ...fc, mipCount: mips };
            break;
          }
        }
        if (chosen) break;
      }

      // Pass 2: exact match against single-mip (base level only)
      if (!chosen) {
        for (const [w, h] of dimPairs) {
          for (const fc of fmtCandidates) {
            if (expectedMipChainBytes(w, h, 1, fc.format) === pixelBytes) {
              chosen = { width: w, height: h, ...fc, mipCount: 1 };
              break;
            }
          }
          if (chosen) break;
        }
      }

      // Pass 3: conservative fallback when fmt is a known compressed Smilebit code and base level fits
      if (!chosen && b9 !== 0x00 && (fmtByte === 0x05 || fmtByte === 0x06 || fmtByte === 0x07)) {
        const [w, h] = dimPairs[0];
        const fc = fmtCandidates[0];
        if (fc && expectedMipChainBytes(w, h, 1, fc.format) <= pixelBytes) {
          chosen = { width: w, height: h, ...fc, mipCount: mips };
        }
      }

      if (!chosen) continue;

      const idx = startIndex + entries.length;
      const texIdHex = texId.toString(16).toUpperCase().padStart(8, '0');
      const level0Bytes = estimatePixelByteLength(chosen.width, chosen.height, chosen.format);
      const params: DecodeParams = {
        width: chosen.width,
        height: chosen.height,
        pixelFormat: chosen.format,
        pixelOffset: dataStart,
        pixelByteLength: level0Bytes,
        paletteOffset: 0,
        paletteFormat: 'BGRA8888',
        paletteEntries: 256,
        swizzleMode: chosen.swizzle,
        clutOrder: 'linear',
        dxtBlockSwap: false,
        ps2AlphaScale: false,
        flipY: false,
        littleEndian: true,
        nibbleSwap4Bit: false,
      };
      const fmtHex = fmtByte.toString(16).toUpperCase().padStart(2, '0');
      const b9Hex = b9.toString(16).toUpperCase().padStart(2, '0');
      entries.push(
        buildEntryFromParams(
          archiveId,
          archiveName,
          buffer,
          idx,
          `${baseName}_${texIdHex}_${String(idx).padStart(2, '0')}_${chosen.label.toLowerCase()}`,
          'TXRB',
          chunk.start,
          0x20,
          chosen.mipCount,
          params,
          `JSRF MULT/NORM (${texIdHex}) · ${chosen.label}${chosen.swizzle === 'xbox_morton' ? ' · Morton' : ''} @ ${formatHexOffset(dataStart)} · fmt=0x${fmtHex}/0x${b9Hex}`
        )
      );
      consumedRanges.push([chunk.start, chunk.end]);
    }
  };

  visit(0, bytes.length, 0);
  return { entries, consumedRanges, sectionCount: topChunks.length };
}

/**
 * Primary archive parser: scans a TXB (or TM2/DDS/GIM/XPR0/BIN) buffer through all
 * supported container detectors and falls back to Manual Decode Mode with smart
 * header diagnostics if unknown.
 */
export async function parseArchiveBuffer(
  name: string,
  originalBuffer: ArrayBuffer,
  isSample = false
): Promise<{ archive: SourceArchive; textures: TextureEntry[] }> {
  const archiveId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const inflated = await tryInflateZlib(originalBuffer);
  const buffer = inflated ?? originalBuffer;
  const wasDecompressed = inflated !== null;
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const baseName = makeBaseName(name);
  const diagnostics = analyzeArchiveDiagnostics(buffer);

  const textures: TextureEntry[] = [];
  const consumed: [number, number][] = [];
  const detectedTypes = new Set<string>();
  if (wasDecompressed) detectedTypes.add('zlib');
  let txiMetadata: string | undefined;

  // 1. Scan Xbox Packed Resources (XPR0)
  const xprRes = scanXpr0(buffer, bytes, view, archiveId, name, baseName, textures.length);
  if (xprRes.entries.length > 0) {
    textures.push(...xprRes.entries);
    consumed.push(...xprRes.consumedRanges);
    detectedTypes.add(`XPR0 (${xprRes.entries.length})`);
  }

  // 2. Scan Smilebit Jet Set Radio Future MULT/NORM texture banks (e.g. Akumu.dat)
  if (textures.length === 0) {
    const multRes = scanXboxMultNorm(buffer, bytes, view, archiveId, name, baseName, textures.length);
    if (multRes.entries.length > 0) {
      textures.push(...multRes.entries);
      consumed.push(...multRes.consumedRanges);
      detectedTypes.add(`MULT/NORM (${multRes.entries.length})`);
    }
  }

  // 3. Scan Smilebit / Sega original Xbox TXRB banks (GunValkyrie / Panzer Dragoon Orta)
  if (textures.length === 0) {
    const txrbRes = scanXboxTxrb(buffer, bytes, view, archiveId, name, baseName, textures.length);
    if (txrbRes.entries.length > 0) {
      textures.push(...txrbRes.entries);
      consumed.push(...txrbRes.consumedRanges);
      detectedTypes.add(`TXRB (${txrbRes.entries.length})`);
    }
  }

  // 3. Scan Yakuza / Sega PS2 TXBP containers
  const txbpRes = scanTxbp(buffer, bytes, view, archiveId, name, baseName, textures.length);
  if (txbpRes.entries.length > 0) {
    textures.push(...txbpRes.entries);
    consumed.push(...txbpRes.consumedRanges);
    detectedTypes.add(`TXBP (${txbpRes.entries.length})`);
  }

  // 4. Scan PS2 TIM2 containers
  const tim2Res = scanTim2(buffer, bytes, view, archiveId, name, baseName, textures.length);
  if (tim2Res.entries.length > 0) {
    textures.push(...tim2Res.entries);
    consumed.push(...tim2Res.consumedRanges);
    detectedTypes.add(`PS2 TIM2 (${tim2Res.entries.length})`);
  }

  // 5. Scan DDS containers
  const ddsRes = scanDds(buffer, bytes, view, archiveId, name, baseName, textures.length);
  if (ddsRes.entries.length > 0) {
    textures.push(...ddsRes.entries);
    consumed.push(...ddsRes.consumedRanges);
    detectedTypes.add(`DDS (${ddsRes.entries.length})`);
  }

  // 6. Scan PSP GIM containers
  const gimRes = scanPspGim(buffer, bytes, view, archiveId, name, baseName, textures.length);
  if (gimRes.entries.length > 0) {
    textures.push(...gimRes.entries);
    consumed.push(...gimRes.consumedRanges);
    detectedTypes.add(`PSP GIM (${gimRes.entries.length})`);
  }

  // 7. If no container magic matched, test Aurora/KotOR 128-byte TXB header
  if (textures.length === 0) {
    const aurora = scanAuroraTxb(buffer, bytes, view, archiveId, name, baseName, textures.length);
    if (aurora.entries.length > 0) {
      textures.push(...aurora.entries);
      txiMetadata = aurora.txiMetadata;
      detectedTypes.add('TXB Header');
    }
  }

  // 8. Carve embedded PNG/JPEG/BMP/TGA images
  const embedded = await scanEmbeddedImages(bytes, view, consumed, archiveId, name, baseName, textures.length);
  if (embedded.length > 0) {
    textures.push(...embedded);
    detectedTypes.add(`Embedded (${embedded.length})`);
  }

  // 9. Unknown binary fallback -> use best diagnostic suggestion if available
  if (textures.length === 0) {
    const isTxrb = diagnostics.magicAscii === 'TXRB';
    const best = diagnostics.suggestions[0];
    const guess = best
      ? { width: best.width, height: best.height, format: best.pixelFormat, offset: best.pixelOffset }
      : {
          width: diagnostics.detectedDims[0]?.width ?? guessRawDimensions(bytes.length).width,
          height: diagnostics.detectedDims[0]?.height ?? guessRawDimensions(bytes.length).height,
          format: (isTxrb ? 'DXT5' : guessRawDimensions(bytes.length).format) as PixelFormat,
          offset: isTxrb ? Math.min(0x40, Math.max(0, bytes.length - 1)) : 0,
        };

    const params: DecodeParams = {
      width: guess.width,
      height: guess.height,
      pixelFormat: guess.format,
      pixelOffset: guess.offset,
      pixelByteLength: estimatePixelByteLength(guess.width, guess.height, guess.format),
      paletteOffset: best?.paletteOffset ?? 0,
      paletteFormat: isTxrb ? 'BGRA8888' : 'RGBA8888',
      paletteEntries: guess.format === 'INDEXED4' ? 16 : 256,
      swizzleMode: best?.swizzleMode ?? (isTxrb && guess.format !== 'DXT1' && guess.format !== 'DXT3' && guess.format !== 'DXT5' ? 'xbox_morton' : 'none'),
      clutOrder: best?.clutOrder ?? 'linear',
      dxtBlockSwap: false,
      ps2AlphaScale: best?.ps2AlphaScale ?? false,
      flipY: false,
      littleEndian: true,
      nibbleSwap4Bit: false,
    };

    const note = isTxrb
      ? 'Smilebit Xbox TXRB bank detected (no embedded XPR0/D3DTexture descriptor matched automatically). Try the Size-Matched Layout Probes below or click "Copy Header Hex" to inspect/share the first 128 bytes.'
      : diagnostics.likelyCompressed
      ? `Unrecognized magic "${diagnostics.magicAscii}" (${diagnostics.magicHex}) with high entropy (${diagnostics.entropy.toFixed(2)}/8.0) — this TXB may be compressed or encrypted.`
      : `Unrecognized TXB header "${diagnostics.magicAscii}" (${diagnostics.magicHex}). Use Suggested Layouts or Overrides to tune format, offset, and swizzle.`;

    const entry = buildEntryFromParams(
      archiveId,
      name,
      buffer,
      0,
      `${baseName}_${isTxrb ? 'txrb' : 'raw'}`,
      isTxrb ? 'TXRB' : 'Raw',
      0,
      guess.offset,
      1,
      params,
      note
    );
    entry.status = 'fallback';
    textures.push(entry);
    detectedTypes.add(isTxrb ? 'TXRB (manual)' : 'Raw fallback');
  }

  const archive: SourceArchive = {
    id: archiveId,
    name,
    byteLength: buffer.byteLength,
    buffer,
    detectedSummary: Array.from(detectedTypes).join(' · '),
    txiMetadata,
    textureCount: textures.length,
    isSample,
    wasDecompressed,
    diagnostics,
  };

  return { archive, textures };
}


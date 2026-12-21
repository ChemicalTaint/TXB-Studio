import { ChannelMask, DecodeParams, PaletteFormat, PixelFormat } from '../types/txb';
import {
  reorderPs2Csm1Palette,
  swapPspDxtBlocks,
  unswizzlePs2Psmt4,
  unswizzlePs2Psmt8,
  unswizzlePsp16x8,
  unswizzleXboxMorton,
  unswizzleXboxMortonBlocks,
} from './unswizzle';

export function getBytesPerPixel(format: PixelFormat): number {
  switch (format) {
    case 'RGBA8888':
    case 'BGRA8888':
    case 'BGRX8888':
    case 'ABGR8888':
      return 4;
    case 'RGB888':
    case 'BGR888':
      return 3;
    case 'RGB565':
    case 'RGBA5551':
    case 'ABGR1555':
    case 'ARGB1555':
    case 'RGBA4444':
    case 'ARGB4444':
    case 'LA88':
      return 2;
    case 'INDEXED8':
    case 'L8':
    case 'A8':
      return 1;
    case 'INDEXED4':
      return 0.5;
    default:
      return 0;
  }
}

export function getPaletteEntryBytes(format: PaletteFormat): number {
  switch (format) {
    case 'RGBA8888':
    case 'BGRA8888':
      return 4;
    case 'RGB888':
      return 3;
    default:
      return 2;
  }
}

export function estimatePixelByteLength(
  width: number,
  height: number,
  format: PixelFormat
): number {
  const w = Math.max(1, width);
  const h = Math.max(1, height);
  if (format === 'DXT1') {
    return Math.ceil(w / 4) * Math.ceil(h / 4) * 8;
  }
  if (format === 'DXT3' || format === 'DXT5') {
    return Math.ceil(w / 4) * Math.ceil(h / 4) * 16;
  }
  if (format === 'INDEXED4') {
    return Math.ceil((w * h) / 2);
  }
  const bpp = getBytesPerPixel(format);
  return Math.ceil(w * h * bpp);
}

function rgb565ToRgb(c: number): [number, number, number] {
  const r = (c >> 11) & 0x1f;
  const g = (c >> 5) & 0x3f;
  const b = c & 0x1f;
  return [
    (r << 3) | (r >> 2),
    (g << 2) | (g >> 4),
    (b << 3) | (b >> 2),
  ];
}

function scalePs2Alpha(a: number): number {
  // PS2 GS encodes alpha as 0x00..0x80 (where 0x80 is full opacity 255).
  if (a >= 128) return 255;
  return Math.min(255, Math.round((a * 255) / 128));
}

function readU16(bytes: Uint8Array, offset: number, le: boolean): number {
  if (offset + 1 >= bytes.length) return 0;
  return le
    ? bytes[offset] | (bytes[offset + 1] << 8)
    : (bytes[offset] << 8) | bytes[offset + 1];
}

function readU32(bytes: Uint8Array, offset: number, le: boolean): number {
  if (offset + 3 >= bytes.length) return 0;
  return le
    ? (bytes[offset] |
        (bytes[offset + 1] << 8) |
        (bytes[offset + 2] << 16) |
        (bytes[offset + 3] << 24)) >>>
        0
    : ((bytes[offset] << 24) |
        (bytes[offset + 1] << 16) |
        (bytes[offset + 2] << 8) |
        bytes[offset + 3]) >>>
        0;
}

function decodeDxt1(
  src: Uint8Array,
  width: number,
  height: number,
  out: Uint8ClampedArray
): void {
  const blocksX = Math.ceil(width / 4);
  const blocksY = Math.ceil(height / 4);
  let ptr = 0;

  for (let by = 0; by < blocksY; by++) {
    for (let bx = 0; bx < blocksX; bx++) {
      if (ptr + 8 > src.length) return;
      const c0 = readU16(src, ptr, true);
      const c1 = readU16(src, ptr + 2, true);
      const bits = readU32(src, ptr + 4, true);
      ptr += 8;

      const [r0, g0, b0] = rgb565ToRgb(c0);
      const [r1, g1, b1] = rgb565ToRgb(c1);

      const palette: [number, number, number, number][] = [
        [r0, g0, b0, 255],
        [r1, g1, b1, 255],
        [0, 0, 0, 255],
        [0, 0, 0, 255],
      ];

      if (c0 > c1) {
        palette[2] = [
          Math.round((2 * r0 + r1) / 3),
          Math.round((2 * g0 + g1) / 3),
          Math.round((2 * b0 + b1) / 3),
          255,
        ];
        palette[3] = [
          Math.round((r0 + 2 * r1) / 3),
          Math.round((g0 + 2 * g1) / 3),
          Math.round((b0 + 2 * b1) / 3),
          255,
        ];
      } else {
        palette[2] = [(r0 + r1) >> 1, (g0 + g1) >> 1, (b0 + b1) >> 1, 255];
        palette[3] = [0, 0, 0, 0];
      }

      for (let py = 0; py < 4; py++) {
        const y = by * 4 + py;
        if (y >= height) continue;
        for (let px = 0; px < 4; px++) {
          const x = bx * 4 + px;
          if (x >= width) continue;
          const idx = (bits >>> ((py * 4 + px) * 2)) & 0x3;
          const [r, g, b, a] = palette[idx];
          const di = (y * width + x) * 4;
          out[di] = r;
          out[di + 1] = g;
          out[di + 2] = b;
          out[di + 3] = a;
        }
      }
    }
  }
}

function decodeDxt3(
  src: Uint8Array,
  width: number,
  height: number,
  out: Uint8ClampedArray
): void {
  const blocksX = Math.ceil(width / 4);
  const blocksY = Math.ceil(height / 4);
  let ptr = 0;

  for (let by = 0; by < blocksY; by++) {
    for (let bx = 0; bx < blocksX; bx++) {
      if (ptr + 16 > src.length) return;
      const alphaOff = ptr;
      const c0 = readU16(src, ptr + 8, true);
      const c1 = readU16(src, ptr + 10, true);
      const bits = readU32(src, ptr + 12, true);
      ptr += 16;

      const [r0, g0, b0] = rgb565ToRgb(c0);
      const [r1, g1, b1] = rgb565ToRgb(c1);
      const palette: [number, number, number][] = [
        [r0, g0, b0],
        [r1, g1, b1],
        [
          Math.round((2 * r0 + r1) / 3),
          Math.round((2 * g0 + g1) / 3),
          Math.round((2 * b0 + b1) / 3),
        ],
        [
          Math.round((r0 + 2 * r1) / 3),
          Math.round((g0 + 2 * g1) / 3),
          Math.round((b0 + 2 * b1) / 3),
        ],
      ];

      for (let py = 0; py < 4; py++) {
        const y = by * 4 + py;
        if (y >= height) continue;
        const alphaRow = readU16(src, alphaOff + py * 2, true);
        for (let px = 0; px < 4; px++) {
          const x = bx * 4 + px;
          if (x >= width) continue;
          const idx = (bits >>> ((py * 4 + px) * 2)) & 0x3;
          const [r, g, b] = palette[idx];
          const a4 = (alphaRow >> (px * 4)) & 0xf;
          const a = (a4 << 4) | a4;
          const di = (y * width + x) * 4;
          out[di] = r;
          out[di + 1] = g;
          out[di + 2] = b;
          out[di + 3] = a;
        }
      }
    }
  }
}

function decodeDxt5(
  src: Uint8Array,
  width: number,
  height: number,
  out: Uint8ClampedArray
): void {
  const blocksX = Math.ceil(width / 4);
  const blocksY = Math.ceil(height / 4);
  let ptr = 0;

  for (let by = 0; by < blocksY; by++) {
    for (let bx = 0; bx < blocksX; bx++) {
      if (ptr + 16 > src.length) return;
      const a0 = src[ptr];
      const a1 = src[ptr + 1];
      // 48-bit alpha lookup table (6 bytes at ptr + 2..7)
      const ab0 = src[ptr + 2] | (src[ptr + 3] << 8) | (src[ptr + 4] << 16);
      const ab1 = src[ptr + 5] | (src[ptr + 6] << 8) | (src[ptr + 7] << 16);

      const alphas = new Uint8Array(8);
      alphas[0] = a0;
      alphas[1] = a1;
      if (a0 > a1) {
        alphas[2] = Math.round((6 * a0 + 1 * a1) / 7);
        alphas[3] = Math.round((5 * a0 + 2 * a1) / 7);
        alphas[4] = Math.round((4 * a0 + 3 * a1) / 7);
        alphas[5] = Math.round((3 * a0 + 4 * a1) / 7);
        alphas[6] = Math.round((2 * a0 + 5 * a1) / 7);
        alphas[7] = Math.round((1 * a0 + 6 * a1) / 7);
      } else {
        alphas[2] = Math.round((4 * a0 + 1 * a1) / 5);
        alphas[3] = Math.round((3 * a0 + 2 * a1) / 5);
        alphas[4] = Math.round((2 * a0 + 3 * a1) / 5);
        alphas[5] = Math.round((1 * a0 + 4 * a1) / 5);
        alphas[6] = 0;
        alphas[7] = 255;
      }

      const c0 = readU16(src, ptr + 8, true);
      const c1 = readU16(src, ptr + 10, true);
      const bits = readU32(src, ptr + 12, true);
      ptr += 16;

      const [r0, g0, b0] = rgb565ToRgb(c0);
      const [r1, g1, b1] = rgb565ToRgb(c1);
      const palette: [number, number, number][] = [
        [r0, g0, b0],
        [r1, g1, b1],
        [
          Math.round((2 * r0 + r1) / 3),
          Math.round((2 * g0 + g1) / 3),
          Math.round((2 * b0 + b1) / 3),
        ],
        [
          Math.round((r0 + 2 * r1) / 3),
          Math.round((g0 + 2 * g1) / 3),
          Math.round((b0 + 2 * b1) / 3),
        ],
      ];

      for (let py = 0; py < 4; py++) {
        const y = by * 4 + py;
        if (y >= height) continue;
        for (let px = 0; px < 4; px++) {
          const x = bx * 4 + px;
          if (x >= width) continue;
          const pIdx = py * 4 + px;
          const cIdx = (bits >>> (pIdx * 2)) & 0x3;
          const aBit = pIdx * 3;
          const aIdx =
            aBit < 24
              ? (ab0 >>> aBit) & 0x7
              : (ab1 >>> (aBit - 24)) & 0x7;
          const [r, g, b] = palette[cIdx];
          const di = (y * width + x) * 4;
          out[di] = r;
          out[di + 1] = g;
          out[di + 2] = b;
          out[di + 3] = alphas[aIdx];
        }
      }
    }
  }
}

function decodePalette(
  buffer: Uint8Array,
  params: DecodeParams
): Uint8Array {
  const entries = params.paletteEntries || (params.pixelFormat === 'INDEXED4' ? 16 : 256);
  const entryBytes = getPaletteEntryBytes(params.paletteFormat);
  const start = Math.max(0, Math.min(params.paletteOffset, buffer.length));
  const raw = new Uint8Array(entries * 4);

  for (let i = 0; i < entries; i++) {
    const off = start + i * entryBytes;
    const di = i * 4;
    if (off >= buffer.length) {
      raw[di] = i & 255;
      raw[di + 1] = i & 255;
      raw[di + 2] = i & 255;
      raw[di + 3] = 255;
      continue;
    }

    let r = 0;
    let g = 0;
    let b = 0;
    let a = 255;

    switch (params.paletteFormat) {
      case 'RGBA8888':
        r = buffer[off] ?? 0;
        g = buffer[off + 1] ?? 0;
        b = buffer[off + 2] ?? 0;
        a = buffer[off + 3] ?? 255;
        break;
      case 'BGRA8888':
        b = buffer[off] ?? 0;
        g = buffer[off + 1] ?? 0;
        r = buffer[off + 2] ?? 0;
        a = buffer[off + 3] ?? 255;
        break;
      case 'RGB888':
        r = buffer[off] ?? 0;
        g = buffer[off + 1] ?? 0;
        b = buffer[off + 2] ?? 0;
        a = 255;
        break;
      case 'ABGR1555': {
        const v = readU16(buffer, off, params.littleEndian);
        r = ((v & 0x1f) << 3) | ((v & 0x1f) >> 2);
        g = (((v >> 5) & 0x1f) << 3) | (((v >> 5) & 0x1f) >> 2);
        b = (((v >> 10) & 0x1f) << 3) | (((v >> 10) & 0x1f) >> 2);
        a = (v & 0x8000) ? 255 : 0;
        break;
      }
      case 'ARGB1555': {
        const v = readU16(buffer, off, params.littleEndian);
        b = ((v & 0x1f) << 3) | ((v & 0x1f) >> 2);
        g = (((v >> 5) & 0x1f) << 3) | (((v >> 5) & 0x1f) >> 2);
        r = (((v >> 10) & 0x1f) << 3) | (((v >> 10) & 0x1f) >> 2);
        a = (v & 0x8000) ? 255 : 0;
        break;
      }
      case 'RGBA5551': {
        const v = readU16(buffer, off, params.littleEndian);
        r = (((v >> 11) & 0x1f) << 3) | (((v >> 11) & 0x1f) >> 2);
        g = (((v >> 6) & 0x1f) << 3) | (((v >> 6) & 0x1f) >> 2);
        b = (((v >> 1) & 0x1f) << 3) | (((v >> 1) & 0x1f) >> 2);
        a = (v & 1) ? 255 : 0;
        break;
      }
      case 'RGB565': {
        const v = readU16(buffer, off, params.littleEndian);
        [r, g, b] = rgb565ToRgb(v);
        a = 255;
        break;
      }
      case 'RGBA4444': {
        const v = readU16(buffer, off, params.littleEndian);
        r = ((v & 0xf) << 4) | (v & 0xf);
        g = (((v >> 4) & 0xf) << 4) | ((v >> 4) & 0xf);
        b = (((v >> 8) & 0xf) << 4) | ((v >> 8) & 0xf);
        a = (((v >> 12) & 0xf) << 4) | ((v >> 12) & 0xf);
        break;
      }
      case 'ARGB4444': {
        const v = readU16(buffer, off, params.littleEndian);
        b = ((v & 0xf) << 4) | (v & 0xf);
        g = (((v >> 4) & 0xf) << 4) | ((v >> 4) & 0xf);
        r = (((v >> 8) & 0xf) << 4) | ((v >> 8) & 0xf);
        a = (((v >> 12) & 0xf) << 4) | ((v >> 12) & 0xf);
        break;
      }
    }

    if (params.ps2AlphaScale && (params.paletteFormat === 'RGBA8888' || params.paletteFormat === 'BGRA8888')) {
      a = scalePs2Alpha(a);
    }

    raw[di] = r;
    raw[di + 1] = g;
    raw[di + 2] = b;
    raw[di + 3] = a;
  }

  return params.clutOrder === 'ps2_csm1'
    ? reorderPs2Csm1Palette(raw, entries)
    : raw;
}

/**
 * Main decode entry point converting raw bytes from an archive buffer
 * into an ImageData object using the supplied DecodeParams.
 */
export function decodeTextureToImageData(
  archiveBuffer: ArrayBuffer,
  params: DecodeParams
): { imageData: ImageData; warning?: string } {
  const bytes = new Uint8Array(archiveBuffer);
  const width = Math.max(1, Math.min(4096, Math.floor(params.width)));
  const height = Math.max(1, Math.min(4096, Math.floor(params.height)));
  const start = Math.max(0, Math.min(params.pixelOffset, bytes.length));
  const expectedLen = estimatePixelByteLength(width, height, params.pixelFormat);
  const sliceLen = Math.min(bytes.length - start, Math.max(expectedLen, params.pixelByteLength || 0));
  let src: Uint8Array = bytes.subarray(start, start + sliceLen);

  let warning: string | undefined;
  if (bytes.length - start < expectedLen) {
    warning = `Buffer shorter than expected (${(bytes.length - start).toLocaleString()} B available, ${expectedLen.toLocaleString()} B needed).`;
  }

  // Stage 1: Memory Unswizzle
  if (params.swizzleMode === 'psp_16x8') {
    if (params.pixelFormat === 'DXT1' || params.pixelFormat === 'DXT3' || params.pixelFormat === 'DXT5') {
      const blocksX = Math.ceil(width / 4);
      const blocksY = Math.ceil(height / 4);
      const blockSize = params.pixelFormat === 'DXT1' ? 8 : 16;
      src = unswizzlePsp16x8(src, blocksX * blockSize, blocksY);
    } else {
      const widthBytes =
        params.pixelFormat === 'INDEXED4'
          ? Math.ceil(width / 2)
          : Math.ceil(width * getBytesPerPixel(params.pixelFormat));
      src = unswizzlePsp16x8(src, widthBytes, height);
    }
  } else if (params.swizzleMode === 'xbox_morton') {
    if (params.pixelFormat === 'DXT1' || params.pixelFormat === 'DXT3' || params.pixelFormat === 'DXT5') {
      const blocksX = Math.ceil(width / 4);
      const blocksY = Math.ceil(height / 4);
      const blockSize = params.pixelFormat === 'DXT1' ? 8 : 16;
      src = unswizzleXboxMortonBlocks(src, blocksX, blocksY, blockSize);
    } else {
      const bpp = getBytesPerPixel(params.pixelFormat);
      if (bpp >= 1) {
        src = unswizzleXboxMorton(src, width, height, bpp);
      }
    }
  } else if (params.swizzleMode === 'ps2_psmt8') {
    src = unswizzlePs2Psmt8(src, width, height);
  } else if (params.swizzleMode === 'ps2_psmt4') {
    src = unswizzlePs2Psmt4(src, width, height);
  }

  // Stage 2: PSP DXT block reordering
  if (
    params.dxtBlockSwap &&
    (params.pixelFormat === 'DXT1' || params.pixelFormat === 'DXT3' || params.pixelFormat === 'DXT5')
  ) {
    src = swapPspDxtBlocks(src, params.pixelFormat);
  }

  // Stage 3: Pixel Decoding
  const out = new Uint8ClampedArray(width * height * 4);

  switch (params.pixelFormat) {
    case 'DXT1':
      decodeDxt1(src, width, height, out);
      break;
    case 'DXT3':
      decodeDxt3(src, width, height, out);
      break;
    case 'DXT5':
      decodeDxt5(src, width, height, out);
      break;
    case 'RGBA8888':
      for (let i = 0, p = 0; i < width * height; i++, p += 4) {
        const di = i * 4;
        out[di] = src[p] ?? 0;
        out[di + 1] = src[p + 1] ?? 0;
        out[di + 2] = src[p + 2] ?? 0;
        const a = src[p + 3] ?? 255;
        out[di + 3] = params.ps2AlphaScale ? scalePs2Alpha(a) : a;
      }
      break;
    case 'BGRA8888':
      for (let i = 0, p = 0; i < width * height; i++, p += 4) {
        const di = i * 4;
        out[di] = src[p + 2] ?? 0;
        out[di + 1] = src[p + 1] ?? 0;
        out[di + 2] = src[p] ?? 0;
        const a = src[p + 3] ?? 255;
        out[di + 3] = params.ps2AlphaScale ? scalePs2Alpha(a) : a;
      }
      break;
    case 'BGRX8888':
      for (let i = 0, p = 0; i < width * height; i++, p += 4) {
        const di = i * 4;
        out[di] = src[p + 2] ?? 0;
        out[di + 1] = src[p + 1] ?? 0;
        out[di + 2] = src[p] ?? 0;
        out[di + 3] = 255;
      }
      break;
    case 'ABGR8888':
      for (let i = 0, p = 0; i < width * height; i++, p += 4) {
        const di = i * 4;
        const a = src[p] ?? 255;
        out[di] = src[p + 3] ?? 0;
        out[di + 1] = src[p + 2] ?? 0;
        out[di + 2] = src[p + 1] ?? 0;
        out[di + 3] = params.ps2AlphaScale ? scalePs2Alpha(a) : a;
      }
      break;
    case 'RGB888':
      for (let i = 0, p = 0; i < width * height; i++, p += 3) {
        const di = i * 4;
        out[di] = src[p] ?? 0;
        out[di + 1] = src[p + 1] ?? 0;
        out[di + 2] = src[p + 2] ?? 0;
        out[di + 3] = 255;
      }
      break;
    case 'BGR888':
      for (let i = 0, p = 0; i < width * height; i++, p += 3) {
        const di = i * 4;
        out[di] = src[p + 2] ?? 0;
        out[di + 1] = src[p + 1] ?? 0;
        out[di + 2] = src[p] ?? 0;
        out[di + 3] = 255;
      }
      break;
    case 'RGB565':
      for (let i = 0, p = 0; i < width * height; i++, p += 2) {
        const v = readU16(src, p, params.littleEndian);
        const [r, g, b] = rgb565ToRgb(v);
        const di = i * 4;
        out[di] = r;
        out[di + 1] = g;
        out[di + 2] = b;
        out[di + 3] = 255;
      }
      break;
    case 'RGBA5551':
      for (let i = 0, p = 0; i < width * height; i++, p += 2) {
        const v = readU16(src, p, params.littleEndian);
        const di = i * 4;
        out[di] = (((v >> 11) & 0x1f) << 3) | (((v >> 11) & 0x1f) >> 2);
        out[di + 1] = (((v >> 6) & 0x1f) << 3) | (((v >> 6) & 0x1f) >> 2);
        out[di + 2] = (((v >> 1) & 0x1f) << 3) | (((v >> 1) & 0x1f) >> 2);
        out[di + 3] = (v & 1) ? 255 : 0;
      }
      break;
    case 'ABGR1555':
      for (let i = 0, p = 0; i < width * height; i++, p += 2) {
        const v = readU16(src, p, params.littleEndian);
        const di = i * 4;
        out[di] = ((v & 0x1f) << 3) | ((v & 0x1f) >> 2);
        out[di + 1] = (((v >> 5) & 0x1f) << 3) | (((v >> 5) & 0x1f) >> 2);
        out[di + 2] = (((v >> 10) & 0x1f) << 3) | (((v >> 10) & 0x1f) >> 2);
        out[di + 3] = (v & 0x8000) ? 255 : 0;
      }
      break;
    case 'ARGB1555':
      for (let i = 0, p = 0; i < width * height; i++, p += 2) {
        const v = readU16(src, p, params.littleEndian);
        const di = i * 4;
        out[di + 2] = ((v & 0x1f) << 3) | ((v & 0x1f) >> 2);
        out[di + 1] = (((v >> 5) & 0x1f) << 3) | (((v >> 5) & 0x1f) >> 2);
        out[di] = (((v >> 10) & 0x1f) << 3) | (((v >> 10) & 0x1f) >> 2);
        out[di + 3] = (v & 0x8000) ? 255 : 0;
      }
      break;
    case 'RGBA4444':
      for (let i = 0, p = 0; i < width * height; i++, p += 2) {
        const v = readU16(src, p, params.littleEndian);
        const di = i * 4;
        out[di] = ((v & 0xf) << 4) | (v & 0xf);
        out[di + 1] = (((v >> 4) & 0xf) << 4) | ((v >> 4) & 0xf);
        out[di + 2] = (((v >> 8) & 0xf) << 4) | ((v >> 8) & 0xf);
        out[di + 3] = (((v >> 12) & 0xf) << 4) | ((v >> 12) & 0xf);
      }
      break;
    case 'ARGB4444':
      for (let i = 0, p = 0; i < width * height; i++, p += 2) {
        const v = readU16(src, p, params.littleEndian);
        const di = i * 4;
        out[di + 2] = ((v & 0xf) << 4) | (v & 0xf);
        out[di + 1] = (((v >> 4) & 0xf) << 4) | ((v >> 4) & 0xf);
        out[di] = (((v >> 8) & 0xf) << 4) | ((v >> 8) & 0xf);
        out[di + 3] = (((v >> 12) & 0xf) << 4) | ((v >> 12) & 0xf);
      }
      break;
    case 'INDEXED8': {
      const pal = decodePalette(bytes, params);
      const maxEntries = pal.length / 4;
      for (let i = 0; i < width * height; i++) {
        const idx = (src[i] ?? 0) % maxEntries;
        const pi = idx * 4;
        const di = i * 4;
        out[di] = pal[pi];
        out[di + 1] = pal[pi + 1];
        out[di + 2] = pal[pi + 2];
        out[di + 3] = pal[pi + 3];
      }
      break;
    }
    case 'INDEXED4': {
      const pal = decodePalette(bytes, params);
      const maxEntries = pal.length / 4;
      for (let i = 0; i < width * height; i++) {
        const byte = src[i >> 1] ?? 0;
        const lowFirst = !params.nibbleSwap4Bit;
        const nibble = (i & 1) === 0
          ? (lowFirst ? byte & 0xf : (byte >> 4) & 0xf)
          : (lowFirst ? (byte >> 4) & 0xf : byte & 0xf);
        const idx = nibble % maxEntries;
        const pi = idx * 4;
        const di = i * 4;
        out[di] = pal[pi];
        out[di + 1] = pal[pi + 1];
        out[di + 2] = pal[pi + 2];
        out[di + 3] = pal[pi + 3];
      }
      break;
    }
    case 'L8':
      for (let i = 0; i < width * height; i++) {
        const v = src[i] ?? 0;
        const di = i * 4;
        out[di] = v;
        out[di + 1] = v;
        out[di + 2] = v;
        out[di + 3] = 255;
      }
      break;
    case 'A8':
      for (let i = 0; i < width * height; i++) {
        const a = src[i] ?? 0;
        const di = i * 4;
        out[di] = 255;
        out[di + 1] = 255;
        out[di + 2] = 255;
        out[di + 3] = params.ps2AlphaScale ? scalePs2Alpha(a) : a;
      }
      break;
    case 'LA88':
      for (let i = 0, p = 0; i < width * height; i++, p += 2) {
        const l = src[p] ?? 0;
        const a = src[p + 1] ?? 255;
        const di = i * 4;
        out[di] = l;
        out[di + 1] = l;
        out[di + 2] = l;
        out[di + 3] = params.ps2AlphaScale ? scalePs2Alpha(a) : a;
      }
      break;
    default:
      break;
  }

  // Stage 4: Optional Vertical Flip
  if (params.flipY) {
    const rowBytes = width * 4;
    const temp = new Uint8ClampedArray(rowBytes);
    for (let y = 0; y < Math.floor(height / 2); y++) {
      const top = y * rowBytes;
      const bot = (height - 1 - y) * rowBytes;
      temp.set(out.subarray(top, top + rowBytes));
      out.copyWithin(top, bot, bot + rowBytes);
      out.set(temp, bot);
    }
  }

  return {
    imageData: new ImageData(out, width, height),
    warning,
  };
}

/**
 * Decode an uncompressed or RLE-compressed TGA image buffer into ImageData.
 */
export function decodeTgaToImageData(bytes: Uint8Array): ImageData | null {
  if (bytes.length < 18) return null;
  const idLength = bytes[0];
  const colorMapType = bytes[1];
  const imageType = bytes[2];
  const width = bytes[12] | (bytes[13] << 8);
  const height = bytes[14] | (bytes[15] << 8);
  const bpp = bytes[16];
  const descriptor = bytes[17];

  if (
    width <= 0 ||
    height <= 0 ||
    width > 4096 ||
    height > 4096 ||
    colorMapType !== 0 ||
    (imageType !== 2 && imageType !== 3 && imageType !== 10 && imageType !== 11) ||
    (bpp !== 8 && bpp !== 24 && bpp !== 32)
  ) {
    return null;
  }

  const pixelBytes = bpp / 8;
  const totalPixels = width * height;
  const out = new Uint8ClampedArray(totalPixels * 4);
  let ptr = 18 + idLength;

  const writePixel = (idx: number, offset: number) => {
    const di = idx * 4;
    if (pixelBytes === 4) {
      out[di] = bytes[offset + 2] ?? 0;
      out[di + 1] = bytes[offset + 1] ?? 0;
      out[di + 2] = bytes[offset] ?? 0;
      out[di + 3] = bytes[offset + 3] ?? 255;
    } else if (pixelBytes === 3) {
      out[di] = bytes[offset + 2] ?? 0;
      out[di + 1] = bytes[offset + 1] ?? 0;
      out[di + 2] = bytes[offset] ?? 0;
      out[di + 3] = 255;
    } else {
      const l = bytes[offset] ?? 0;
      out[di] = l;
      out[di + 1] = l;
      out[di + 2] = l;
      out[di + 3] = 255;
    }
  };

  if (imageType === 2 || imageType === 3) {
    for (let i = 0; i < totalPixels && ptr + pixelBytes <= bytes.length; i++) {
      writePixel(i, ptr);
      ptr += pixelBytes;
    }
  } else {
    let i = 0;
    while (i < totalPixels && ptr < bytes.length) {
      const packet = bytes[ptr++];
      const count = (packet & 0x7f) + 1;
      if (packet & 0x80) {
        if (ptr + pixelBytes > bytes.length) break;
        for (let c = 0; c < count && i < totalPixels; c++, i++) {
          writePixel(i, ptr);
        }
        ptr += pixelBytes;
      } else {
        for (let c = 0; c < count && i < totalPixels && ptr + pixelBytes <= bytes.length; c++, i++) {
          writePixel(i, ptr);
          ptr += pixelBytes;
        }
      }
    }
  }

  // TGA origin bit 5: 0 = bottom-left, 1 = top-left
  const isTopOrigin = (descriptor & 0x20) !== 0;
  if (!isTopOrigin) {
    const rowBytes = width * 4;
    const temp = new Uint8ClampedArray(rowBytes);
    for (let y = 0; y < Math.floor(height / 2); y++) {
      const top = y * rowBytes;
      const bot = (height - 1 - y) * rowBytes;
      temp.set(out.subarray(top, top + rowBytes));
      out.copyWithin(top, bot, bot + rowBytes);
      out.set(temp, bot);
    }
  }

  return new ImageData(out, width, height);
}

/**
 * Render an ImageData onto a Canvas with optional channel mask and return a PNG data URL.
 */
export function imageDataToDataUrl(
  imageData: ImageData,
  channelMask: ChannelMask = 'RGBA'
): string {
  const canvas = document.createElement('canvas');
  canvas.width = imageData.width;
  canvas.height = imageData.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';

  if (channelMask === 'RGBA') {
    ctx.putImageData(imageData, 0, 0);
  } else {
    const masked = new Uint8ClampedArray(imageData.data.length);
    const src = imageData.data;
    for (let i = 0; i < src.length; i += 4) {
      if (channelMask === 'RGB') {
        masked[i] = src[i];
        masked[i + 1] = src[i + 1];
        masked[i + 2] = src[i + 2];
        masked[i + 3] = 255;
      } else if (channelMask === 'R') {
        masked[i] = src[i];
        masked[i + 1] = src[i];
        masked[i + 2] = src[i];
        masked[i + 3] = 255;
      } else if (channelMask === 'G') {
        masked[i] = src[i + 1];
        masked[i + 1] = src[i + 1];
        masked[i + 2] = src[i + 1];
        masked[i + 3] = 255;
      } else if (channelMask === 'B') {
        masked[i] = src[i + 2];
        masked[i + 1] = src[i + 2];
        masked[i + 2] = src[i + 2];
        masked[i + 3] = 255;
      } else if (channelMask === 'A') {
        masked[i] = src[i + 3];
        masked[i + 1] = src[i + 3];
        masked[i + 2] = src[i + 3];
        masked[i + 3] = 255;
      }
    }
    ctx.putImageData(new ImageData(masked, imageData.width, imageData.height), 0, 0);
  }

  return canvas.toDataURL('image/png');
}

export function imageDataToPngBlob(imageData: ImageData): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const canvas = document.createElement('canvas');
    canvas.width = imageData.width;
    canvas.height = imageData.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      reject(new Error('Canvas context unavailable'));
      return;
    }
    ctx.putImageData(imageData, 0, 0);
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error('Failed to encode PNG'));
      },
      'image/png'
    );
  });
}

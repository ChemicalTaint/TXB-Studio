/**
 * Hardware texture unswizzling and swizzling utilities for PSP GE,
 * PS2 GS (CSM1 CLUT), and Xbox Morton / Z-order memory layouts.
 */

/**
 * Unswizzle PSP GE texture memory arranged in 16-byte × 8-row blocks.
 * Operates strictly on raw bytes regardless of pixel depth.
 */
export function unswizzlePsp16x8(
  src: Uint8Array,
  widthBytes: number,
  height: number
): Uint8Array {
  const out = new Uint8Array(widthBytes * height);
  const rowBlocks = Math.floor(widthBytes / 16);
  if (rowBlocks <= 0 || height <= 0) {
    out.set(src.subarray(0, out.length));
    return out;
  }

  // If widthBytes is not a multiple of 16, copy tail bytes linearly per row
  const alignedWidthBytes = rowBlocks * 16;

  for (let y = 0; y < height; y++) {
    const blockY = y >> 3;
    const insideY = y & 7;
    const dstRowStart = y * widthBytes;

    for (let x = 0; x < alignedWidthBytes; x++) {
      const blockX = x >> 4;
      const insideX = x & 15;
      const blockIndex = blockX + blockY * rowBlocks;
      const srcIndex = blockIndex * 128 + insideY * 16 + insideX;
      if (srcIndex < src.length) {
        out[dstRowStart + x] = src[srcIndex];
      }
    }

    // Preserve any unaligned tail bytes if widthBytes isn't divisible by 16
    for (let x = alignedWidthBytes; x < widthBytes; x++) {
      const srcIndex = dstRowStart + x;
      if (srcIndex < src.length) {
        out[srcIndex] = src[srcIndex];
      }
    }
  }

  return out;
}

/**
 * Swizzle linear bytes into PSP GE 16-byte × 8-row block layout.
 * Used by the built-in PSP sample archive generator.
 */
export function swizzlePsp16x8(
  src: Uint8Array,
  widthBytes: number,
  height: number
): Uint8Array {
  const rowBlocks = Math.floor(widthBytes / 16);
  if (rowBlocks <= 0 || height <= 0) {
    return new Uint8Array(src);
  }
  const alignedHeight = Math.ceil(height / 8) * 8;
  const out = new Uint8Array(rowBlocks * 16 * alignedHeight);

  for (let y = 0; y < height; y++) {
    const blockY = y >> 3;
    const insideY = y & 7;
    const srcRowStart = y * widthBytes;

    for (let x = 0; x < rowBlocks * 16; x++) {
      const blockX = x >> 4;
      const insideX = x & 15;
      const blockIndex = blockX + blockY * rowBlocks;
      const dstIndex = blockIndex * 128 + insideY * 16 + insideX;
      if (srcRowStart + x < src.length && dstIndex < out.length) {
        out[dstIndex] = src[srcRowStart + x];
      }
    }
  }

  return out;
}

/**
 * Convert a PS2 GS CSM1-swizzled 256-entry CLUT into linear order (or vice versa,
 * since CSM1 swapping blocks 1 and 2 in every 32-entry segment is its own inverse).
 */
export function reorderPs2Csm1Palette(paletteRgba: Uint8Array, entries: number): Uint8Array {
  if (entries < 32) {
    return paletteRgba;
  }
  const out = new Uint8Array(paletteRgba.length);
  for (let i = 0; i < entries; i++) {
    const mod = i & 0x18;
    let srcIndex = i;
    if (mod === 0x08) {
      srcIndex = i + 8;
    } else if (mod === 0x10) {
      srcIndex = i - 8;
    }
    const dstOff = i * 4;
    const srcOff = srcIndex * 4;
    if (srcOff + 3 < paletteRgba.length && dstOff + 3 < out.length) {
      out[dstOff] = paletteRgba[srcOff];
      out[dstOff + 1] = paletteRgba[srcOff + 1];
      out[dstOff + 2] = paletteRgba[srcOff + 2];
      out[dstOff + 3] = paletteRgba[srcOff + 3];
    }
  }
  return out;
}

/**
 * Compute Morton / Z-order index for Xbox-style swizzled textures.
 * Supports non-square power-of-two dimensions by clamping bit masks.
 */
function morton2D(x: number, y: number, width: number, height: number): number {
  let maskX = width - 1;
  let maskY = height - 1;
  let bit = 1;
  let shift = 0;
  let index = 0;
  let cx = x;
  let cy = y;

  while (maskX !== 0 || maskY !== 0) {
    if (maskX !== 0) {
      if ((cx & 1) !== 0) index |= bit << shift;
      cx >>= 1;
      maskX >>= 1;
      shift++;
    }
    if (maskY !== 0) {
      if ((cy & 1) !== 0) index |= bit << shift;
      cy >>= 1;
      maskY >>= 1;
      shift++;
    }
  }
  return index;
}

function isPowerOfTwo(n: number): boolean {
  return n > 0 && (n & (n - 1)) === 0;
}

/**
 * Unswizzle Morton / Z-order pixel buffer (Xbox NV2A layout).
 */
export function unswizzleXboxMorton(
  src: Uint8Array,
  width: number,
  height: number,
  bytesPerPixel: number
): Uint8Array {
  const out = new Uint8Array(width * height * bytesPerPixel);
  if (!isPowerOfTwo(width) || !isPowerOfTwo(height)) {
    out.set(src.subarray(0, out.length));
    return out;
  }

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const mIdx = morton2D(x, y, width, height) * bytesPerPixel;
      const dstIdx = (y * width + x) * bytesPerPixel;
      for (let b = 0; b < bytesPerPixel; b++) {
        if (mIdx + b < src.length) {
          out[dstIdx + b] = src[mIdx + b];
        }
      }
    }
  }
  return out;
}

/**
 * PSP GE stores DXT1/DXT3/DXT5 blocks with color/index halves reversed compared to PC DDS.
 * Converts PSP DXT block ordering to standard PC BC1/BC2/BC3 ordering.
 */
export function swapPspDxtBlocks(
  src: Uint8Array,
  format: 'DXT1' | 'DXT3' | 'DXT5'
): Uint8Array {
  const blockSize = format === 'DXT1' ? 8 : 16;
  const out = new Uint8Array(src.length);
  const blockCount = Math.floor(src.length / blockSize);

  for (let b = 0; b < blockCount; b++) {
    const off = b * blockSize;
    if (format === 'DXT1') {
      // PSP: [indices: 4 bytes][c0,c1: 4 bytes] -> PC: [c0,c1: 4 bytes][indices: 4 bytes]
      out[off] = src[off + 4];
      out[off + 1] = src[off + 5];
      out[off + 2] = src[off + 6];
      out[off + 3] = src[off + 7];
      out[off + 4] = src[off];
      out[off + 5] = src[off + 1];
      out[off + 6] = src[off + 2];
      out[off + 7] = src[off + 3];
    } else {
      // PSP DXT3/5: [indices: 4][c0,c1: 4][alpha: 8] -> PC: [alpha: 8][c0,c1: 4][indices: 4]
      for (let i = 0; i < 8; i++) out[off + i] = src[off + 8 + i];
      out[off + 8] = src[off + 4];
      out[off + 9] = src[off + 5];
      out[off + 10] = src[off + 6];
      out[off + 11] = src[off + 7];
      out[off + 12] = src[off];
      out[off + 13] = src[off + 1];
      out[off + 14] = src[off + 2];
      out[off + 15] = src[off + 3];
    }
  }

  return out;
}

/**
 * Unswizzle PS2 GS PSMT8 (8-bit indexed) swizzled VRAM texture layout.
 * Uses the standard GS block/column permutation (block_location + swap_selector + column_location + byte_num).
 */
export function unswizzlePs2Psmt8(
  src: Uint8Array,
  width: number,
  height: number
): Uint8Array {
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const blockLocation = (y & ~0x0f) * width + (x & ~0x0f) * 2;
      const swapSelector = (((y + 2) >> 2) & 0x01) * 4;
      const posY = (((y & ~3) >> 1) + (y & 1)) & 0x07;
      const columnLocation = posY * width * 2 + ((x + swapSelector) & 0x07) * 4;
      const byteNum = ((y >> 1) & 1) + ((x >> 2) & 2);
      const swizzledOffset = blockLocation + columnLocation + byteNum;
      if (swizzledOffset >= 0 && swizzledOffset < src.length) {
        out[y * width + x] = src[swizzledOffset];
      }
    }
  }
  return out;
}

/**
 * Unswizzle PS2 GS PSMT4 (4-bit indexed) packed nibble texture layout.
 */
export function unswizzlePs2Psmt4(
  src: Uint8Array,
  width: number,
  height: number
): Uint8Array {
  const byteWidth = Math.ceil(width / 2);
  const out = new Uint8Array(byteWidth * height);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const halfX = x >> 1;
      const blockLocation = (y & ~0x0f) * byteWidth + (halfX & ~0x0f) * 2;
      const swapSelector = (((y + 2) >> 2) & 0x01) * 4;
      const posY = (((y & ~3) >> 1) + (y & 1)) & 0x07;
      const columnLocation = posY * byteWidth * 2 + ((halfX + swapSelector) & 0x07) * 4;
      const byteNum = ((y >> 1) & 1) + ((halfX >> 2) & 2);
      const swizzledOffset = blockLocation + columnLocation + byteNum;

      const srcByte = swizzledOffset >= 0 && swizzledOffset < src.length ? src[swizzledOffset] : 0;
      const shift = (x & 1) * 4;
      const nib = (srcByte >> shift) & 0x0f;
      const dstByteIdx = y * byteWidth + halfX;
      if ((x & 1) === 0) {
        out[dstByteIdx] = (out[dstByteIdx] & 0xf0) | nib;
      } else {
        out[dstByteIdx] = (out[dstByteIdx] & 0x0f) | (nib << 4);
      }
    }
  }

  return out;
}

/**
 * Unswizzle Xbox Morton / Z-order block array (used for swizzled DXT1/3/5 block buffers).
 */
export function unswizzleXboxMortonBlocks(
  src: Uint8Array,
  blocksX: number,
  blocksY: number,
  blockSize: number
): Uint8Array {
  return unswizzleXboxMorton(src, blocksX, blocksY, blockSize);
}

export type SwizzleSampleKind = 'bgrx4' | 'rgb565' | 'argb1555' | 'argb4444' | 'raw';

function pixelDistAt(
  src: Uint8Array,
  offA: number,
  offB: number,
  bpp: number,
  kind: SwizzleSampleKind
): number {
  if (kind === 'bgrx4') {
    return (
      Math.abs((src[offA] ?? 0) - (src[offB] ?? 0)) +
      Math.abs((src[offA + 1] ?? 0) - (src[offB + 1] ?? 0)) +
      Math.abs((src[offA + 2] ?? 0) - (src[offB + 2] ?? 0))
    );
  }
  if (kind === 'rgb565') {
    const a = (src[offA] ?? 0) | ((src[offA + 1] ?? 0) << 8);
    const b = (src[offB] ?? 0) | ((src[offB + 1] ?? 0) << 8);
    return (
      Math.abs(((a >> 11) & 31) - ((b >> 11) & 31)) * 8 +
      Math.abs(((a >> 5) & 63) - ((b >> 5) & 63)) * 4 +
      Math.abs((a & 31) - (b & 31)) * 8
    );
  }
  if (kind === 'argb1555') {
    const a = (src[offA] ?? 0) | ((src[offA + 1] ?? 0) << 8);
    const b = (src[offB] ?? 0) | ((src[offB + 1] ?? 0) << 8);
    return (
      Math.abs(((a >> 10) & 31) - ((b >> 10) & 31)) * 8 +
      Math.abs(((a >> 5) & 31) - ((b >> 5) & 31)) * 8 +
      Math.abs((a & 31) - (b & 31)) * 8
    );
  }
  if (kind === 'argb4444') {
    const a = (src[offA] ?? 0) | ((src[offA + 1] ?? 0) << 8);
    const b = (src[offB] ?? 0) | ((src[offB + 1] ?? 0) << 8);
    return (
      Math.abs(((a >> 8) & 15) - ((b >> 8) & 15)) * 17 +
      Math.abs(((a >> 4) & 15) - ((b >> 4) & 15)) * 17 +
      Math.abs((a & 15) - (b & 15)) * 17
    );
  }
  let diff = 0;
  for (let i = 0; i < bpp; i++) {
    diff += Math.abs((src[offA + i] ?? 0) - (src[offB + i] ?? 0));
  }
  return diff;
}

/**
 * Compare 2D neighbor total variation between linear and Xbox Morton layouts across
 * representative interior patches (crossing 2x2, 4x4, 8x8, and 16x16 Morton boundaries).
 */
export function measureXboxSwizzleSmoothness(
  src: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  kind: SwizzleSampleKind
): { linearScore: number; mortonScore: number; recommended: 'none' | 'xbox_morton' } {
  const needed = width * height * bpp;
  if (!isPowerOfTwo(width) || !isPowerOfTwo(height) || width < 8 || height < 8 || src.length < needed) {
    return { linearScore: 0, mortonScore: 0, recommended: 'xbox_morton' };
  }

  const patchW = Math.min(16, width);
  const patchH = Math.min(16, height);
  const xs = [0, width >> 2, width >> 1, (width * 3) >> 2].map((v) =>
    Math.max(0, Math.min(width - patchW, v & ~15))
  );
  const ys = [0, height >> 2, height >> 1, (height * 3) >> 2].map((v) =>
    Math.max(0, Math.min(height - patchH, v & ~15))
  );

  const seenPatches = new Set<string>();
  let linearSum = 0;
  let mortonSum = 0;
  let pairs = 0;

  for (const py of ys) {
    for (const px of xs) {
      const key = `${px},${py}`;
      if (seenPatches.has(key)) continue;
      seenPatches.add(key);

      for (let dy = 0; dy < patchH; dy++) {
        const y = py + dy;
        for (let dx = 0; dx < patchW; dx++) {
          const x = px + dx;
          const linHere = (y * width + x) * bpp;
          const mrtHere = morton2D(x, y, width, height) * bpp;

          if (dx + 1 < patchW && x + 1 < width) {
            const linRight = (y * width + x + 1) * bpp;
            const mrtRight = morton2D(x + 1, y, width, height) * bpp;
            linearSum += pixelDistAt(src, linHere, linRight, bpp, kind);
            mortonSum += pixelDistAt(src, mrtHere, mrtRight, bpp, kind);
            pairs++;
          }
          if (dy + 1 < patchH && y + 1 < height) {
            const linDown = ((y + 1) * width + x) * bpp;
            const mrtDown = morton2D(x, y + 1, width, height) * bpp;
            linearSum += pixelDistAt(src, linHere, linDown, bpp, kind);
            mortonSum += pixelDistAt(src, mrtHere, mrtDown, bpp, kind);
            pairs++;
          }
        }
      }
    }
  }

  if (pairs === 0) {
    return { linearScore: 0, mortonScore: 0, recommended: 'xbox_morton' };
  }

  const linearScore = linearSum / pairs;
  const mortonScore = mortonSum / pairs;
  const recommended =
    mortonScore > 0.5 && linearScore < mortonScore * 0.88 ? 'none' : 'xbox_morton';
  return { linearScore, mortonScore, recommended };
}

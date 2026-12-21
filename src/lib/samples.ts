import { reorderPs2Csm1Palette, swizzlePsp16x8 } from './unswizzle';

/**
 * Generates authentic binary .txb sample archives in memory so users can test
 * DDS/DXT decompression, PS2 TIM2/CSM1 CLUT unswizzling, and PSP 16x8 byte-block
 * unswizzling immediately without locating external game files.
 */

function packRgb565(r: number, g: number, b: number): number {
  const r5 = (r >> 3) & 0x1f;
  const g6 = (g >> 2) & 0x3f;
  const b5 = (b >> 3) & 0x1f;
  return (r5 << 11) | (g6 << 5) | b5;
}

function encodeSolidDxt1Block(
  r0: number,
  g0: number,
  b0: number,
  r1: number,
  g1: number,
  b1: number,
  bits: number
): Uint8Array {
  const b = new Uint8Array(8);
  const c0 = packRgb565(r0, g0, b0);
  const c1 = packRgb565(r1, g1, b1);
  b[0] = c0 & 0xff;
  b[1] = (c0 >> 8) & 0xff;
  b[2] = c1 & 0xff;
  b[3] = (c1 >> 8) & 0xff;
  b[4] = bits & 0xff;
  b[5] = (bits >> 8) & 0xff;
  b[6] = (bits >> 16) & 0xff;
  b[7] = (bits >> 24) & 0xff;
  return b;
}

function buildDdsHeader(
  width: number,
  height: number,
  fourCC: 'DXT1' | 'DXT5',
  linearSize: number
): Uint8Array {
  const hdr = new Uint8Array(128);
  const dv = new DataView(hdr.buffer);
  hdr[0] = 0x44; // 'D'
  hdr[1] = 0x44; // 'D'
  hdr[2] = 0x53; // 'S'
  hdr[3] = 0x20; // ' '
  dv.setUint32(4, 124, true);
  dv.setUint32(8, 0x00081007, true);
  dv.setUint32(12, height, true);
  dv.setUint32(16, width, true);
  dv.setUint32(20, linearSize, true);
  dv.setUint32(28, 1, true); // mip count
  dv.setUint32(76, 32, true); // pf size
  dv.setUint32(80, 0x4, true); // DDPF_FOURCC
  for (let i = 0; i < 4; i++) hdr[84 + i] = fourCC.charCodeAt(i);
  dv.setUint32(108, 0x1000, true);
  return hdr;
}

/**
 * Sample 1: Multi-texture DDS/DXT bundle (DXT5 alpha armor emblem + DXT1 hazard panel).
 */
export function generateDdsSampleTxb(): { name: string; buffer: ArrayBuffer } {
  // Texture 1: 128x128 DXT5 sci-fi reticle/emblem with alpha transparency
  const w1 = 128;
  const h1 = 128;
  const bx1 = w1 / 4;
  const by1 = h1 / 4;
  const dxt5Data = new Uint8Array(bx1 * by1 * 16);
  for (let by = 0; by < by1; by++) {
    for (let bx = 0; bx < bx1; bx++) {
      const cx = bx * 4 + 2 - w1 / 2;
      const cy = by * 4 + 2 - h1 / 2;
      const dist = Math.sqrt(cx * cx + cy * cy);
      const off = (by * bx1 + bx) * 16;

      // Crisp octagonal armor badge silhouette via alpha channel
      let alpha0 = 255;
      let alpha1 = 255;
      let r = 64;
      let g = 148;
      let b = 246;
      if (dist > 54) {
        alpha0 = 0;
        alpha1 = 0;
        r = 16;
        g = 24;
        b = 36;
      } else if (dist > 44) {
        r = 220;
        g = 230;
        b = 242;
      } else if (dist > 28 && dist < 34) {
        alpha0 = 165;
        alpha1 = 130;
        r = 59;
        g = 130;
        b = 246;
      } else if (Math.abs(cx) < 5 || Math.abs(cy) < 5) {
        r = 245;
        g = 158;
        b = 11;
      } else if (dist < 14) {
        r = 235;
        g = 242;
        b = 250;
      } else {
        r = 24 + ((bx + by) & 1) * 14;
        g = 34 + ((bx + by) & 1) * 16;
        b = 48 + ((bx + by) & 1) * 20;
      }

      dxt5Data[off] = alpha0;
      dxt5Data[off + 1] = alpha1;
      // Leave alpha index bytes 0 (always selects alpha0)
      const cBlock = encodeSolidDxt1Block(
        r,
        g,
        b,
        Math.max(0, r - 28),
        Math.max(0, g - 28),
        Math.max(0, b - 28),
        0xaa55aa55
      );
      dxt5Data.set(cBlock, off + 8);
    }
  }
  const hdr1 = buildDdsHeader(w1, h1, 'DXT5', dxt5Data.length);

  // Texture 2: 128x64 DXT1 hazard panel texture
  const w2 = 128;
  const h2 = 64;
  const bx2 = w2 / 4;
  const by2 = h2 / 4;
  const dxt1Data = new Uint8Array(bx2 * by2 * 8);
  for (let by = 0; by < by2; by++) {
    for (let bx = 0; bx < bx2; bx++) {
      const off = (by * bx2 + bx) * 8;
      const isBorder = by < 2 || by >= by2 - 2;
      const stripe = ((bx + by) % 6) < 3;
      if (isBorder) {
        const blk = stripe
          ? encodeSolidDxt1Block(234, 179, 8, 190, 130, 8, 0x00000000)
          : encodeSolidDxt1Block(24, 28, 36, 12, 16, 22, 0x00000000);
        dxt1Data.set(blk, off);
      } else {
        const steel = 56 + ((bx * 3 + by * 5) % 24);
        const isRivet = (bx % 8 === 1) && (by === 3 || by === by2 - 4);
        const blk = isRivet
          ? encodeSolidDxt1Block(190, 200, 214, 110, 120, 136, 0x55aa55aa)
          : encodeSolidDxt1Block(steel + 12, steel + 18, steel + 28, steel - 8, steel - 4, steel + 4, 0x11441144);
        dxt1Data.set(blk, off);
      }
    }
  }
  const hdr2 = buildDdsHeader(w2, h2, 'DXT1', dxt1Data.length);

  // Pack inside a custom TXB wrapper table
  const wrapper = new Uint8Array(32);
  wrapper[0] = 0x54; // 'T'
  wrapper[1] = 0x58; // 'X'
  wrapper[2] = 0x42; // 'B'
  wrapper[3] = 0x31; // '1'
  new DataView(wrapper.buffer).setUint32(4, 2, true);

  const total = wrapper.length + hdr1.length + dxt5Data.length + 16 + hdr2.length + dxt1Data.length;
  const out = new Uint8Array(total);
  let p = 0;
  out.set(wrapper, p); p += wrapper.length;
  out.set(hdr1, p); p += hdr1.length;
  out.set(dxt5Data, p); p += dxt5Data.length;
  p += 16; // alignment padding
  out.set(hdr2, p); p += hdr2.length;
  out.set(dxt1Data, p);

  return { name: 'mech_armor_bundle.txb', buffer: out.buffer };
}

/**
 * Sample 2: PS2 TIM2 archive with CSM1-swizzled 256-color CLUT (PSMT8) and PS2 7-bit alpha.
 */
export function generatePs2Tim2SampleTxb(): { name: string; buffer: ArrayBuffer } {
  const width = 64;
  const height = 64;
  const pixels = new Uint8Array(width * height);

  // Build linear 256-entry RGBA palette with PS2 7-bit alpha (0..128)
  const linearClut = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i++) {
    const o = i * 4;
    if (i === 0) {
      // Transparent background
      linearClut[o] = 0;
      linearClut[o + 1] = 0;
      linearClut[o + 2] = 0;
      linearClut[o + 3] = 0;
    } else if (i < 64) {
      // Slate armor gradient
      const v = 32 + i * 3;
      linearClut[o] = Math.min(255, v);
      linearClut[o + 1] = Math.min(255, v + 10);
      linearClut[o + 2] = Math.min(255, v + 24);
      linearClut[o + 3] = 128; // PS2 full opacity
    } else if (i < 128) {
      // Blue energy ramp
      const t = (i - 64) / 63;
      linearClut[o] = Math.round(28 + t * 140);
      linearClut[o + 1] = Math.round(100 + t * 130);
      linearClut[o + 2] = 248;
      linearClut[o + 3] = Math.round(70 + t * 58);
    } else if (i < 192) {
      // Amber highlight ramp
      const t = (i - 128) / 63;
      linearClut[o] = 245;
      linearClut[o + 1] = Math.round(130 + t * 105);
      linearClut[o + 2] = Math.round(20 + t * 80);
      linearClut[o + 3] = 128;
    } else {
      // Crimson indicator ramp
      const t = (i - 192) / 63;
      linearClut[o] = 235;
      linearClut[o + 1] = Math.round(45 + t * 65);
      linearClut[o + 2] = Math.round(60 + t * 40);
      linearClut[o + 3] = 128;
    }
  }

  // Draw crisp retro PS2 HUD radar gauge sprite using indexed colors
  const cx = width / 2;
  const cy = height / 2;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dx = x - cx + 0.5;
      const dy = y - cy + 0.5;
      const r = Math.sqrt(dx * dx + dy * dy);
      const angle = Math.atan2(dy, dx);
      if (r > 30) {
        pixels[y * width + x] = 0;
      } else if (r > 27) {
        pixels[y * width + x] = 56;
      } else if (r > 24.5) {
        pixels[y * width + x] = Math.abs(Math.sin(angle * 4)) > 0.35 ? 110 : 12;
      } else if (Math.abs(dx) < 0.8 || Math.abs(dy) < 0.8) {
        pixels[y * width + x] = 88;
      } else if (Math.abs(r - 16) < 1) {
        pixels[y * width + x] = 84;
      } else if (r < 6) {
        pixels[y * width + x] = 175;
      } else if (dx > 8 && dy < -8 && r < 22 && Math.abs(dx + dy) < 4) {
        pixels[y * width + x] = 220;
      } else {
        // Subtle radial sweep
        const sweep = ((angle + Math.PI) / (2 * Math.PI));
        pixels[y * width + x] = sweep > 0.72 && sweep < 0.88 ? 72 + Math.floor(r) : 8 + Math.floor(r * 0.6);
      }
    }
  }

  // Swizzle the palette into PS2 CSM1 order so the extractor genuinely unswizzles it!
  const csm1Clut = reorderPs2Csm1Palette(linearClut, 256);

  // Build TIM2 container (16-byte header + 48-byte pic header + pixels + CLUT)
  const picHeaderSize = 48;
  const totalPicSize = picHeaderSize + pixels.length + csm1Clut.length;
  const out = new Uint8Array(16 + totalPicSize);
  const dv = new DataView(out.buffer);
  out[0] = 0x54; // T
  out[1] = 0x49; // I
  out[2] = 0x4d; // M
  out[3] = 0x32; // 2
  out[4] = 4; // Version 4
  out[5] = 0; // 16-byte alignment
  dv.setUint16(6, 1, true); // 1 picture

  const p = 16;
  dv.setUint32(p + 0, totalPicSize, true);
  dv.setUint32(p + 4, csm1Clut.length, true);
  dv.setUint32(p + 8, pixels.length, true);
  dv.setUint16(p + 12, picHeaderSize, true);
  dv.setUint16(p + 14, 256, true); // 256 CLUT colors
  out[p + 16] = 0;
  out[p + 17] = 1; // 1 mip level
  out[p + 18] = 0x03; // CSM1 (bit 7 = 0), RGBA8888 (3)
  out[p + 19] = 0x05; // PSMT8 (8-bit indexed)
  dv.setUint16(p + 20, width, true);
  dv.setUint16(p + 22, height, true);

  out.set(pixels, p + picHeaderSize);
  out.set(csm1Clut, p + picHeaderSize + pixels.length);

  return { name: 'ps2_hud_atlas.txb', buffer: out.buffer };
}

/**
 * Sample 3: PSP GIM-wrapped TXB archive with genuine 16-byte x 8-row swizzled RGBA8888 tile.
 */
export function generatePspSwizzledSampleTxb(): { name: string; buffer: ArrayBuffer } {
  const width = 64;
  const height = 64;
  const linearRgba = new Uint8Array(width * height * 4);

  // Create crisp architectural sci-fi grate / floor tile texture
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const border = x < 3 || y < 3 || x >= width - 3 || y >= height - 3;
      const bevel = x === 3 || y === 3 || x === width - 4 || y === height - 4;
      const diag = ((x + y) % 16) < 4 || ((x - y + 64) % 16) < 4;
      const centerFrame = x > 14 && x < 50 && y > 14 && y < 50;
      const slot = centerFrame && (y % 8 < 4) && x > 18 && x < 46;

      if (border) {
        linearRgba[i] = 36;
        linearRgba[i + 1] = 44;
        linearRgba[i + 2] = 56;
        linearRgba[i + 3] = 255;
      } else if (bevel) {
        linearRgba[i] = 104;
        linearRgba[i + 1] = 122;
        linearRgba[i + 2] = 148;
        linearRgba[i + 3] = 255;
      } else if (slot) {
        linearRgba[i] = 16;
        linearRgba[i + 1] = 20;
        linearRgba[i + 2] = 28;
        linearRgba[i + 3] = 110; // Semi-transparent vent cutout
      } else if (centerFrame) {
        linearRgba[i] = 68;
        linearRgba[i + 1] = 80;
        linearRgba[i + 2] = 98;
        linearRgba[i + 3] = 255;
      } else if (diag) {
        linearRgba[i] = 52;
        linearRgba[i + 1] = 62;
        linearRgba[i + 2] = 78;
        linearRgba[i + 3] = 255;
      } else {
        // Accent corner bolts
        const isCorner = (x < 10 || x > width - 11) && (y < 10 || y > height - 11);
        if (isCorner) {
          linearRgba[i] = 59;
          linearRgba[i + 1] = 130;
          linearRgba[i + 2] = 246;
          linearRgba[i + 3] = 255;
        } else {
          linearRgba[i] = 76;
          linearRgba[i + 1] = 86;
          linearRgba[i + 2] = 102;
          linearRgba[i + 3] = 255;
        }
      }
    }
  }

  // Swizzle using the genuine PSP 16-byte x 8-row GE layout
  const swizzled = swizzlePsp16x8(linearRgba, width * 4, height);

  const imgHeaderLen = 0x40;
  const imgBlockSize = 16 + imgHeaderLen + swizzled.length;
  const out = new Uint8Array(16 + imgBlockSize);
  const dv = new DataView(out.buffer);

  // "MIG.00.1PSP" header
  const magic = 'MIG.00.1PSP';
  for (let i = 0; i < magic.length; i++) out[i] = magic.charCodeAt(i);

  const blk = 16;
  dv.setUint16(blk, 0x0004, true); // Image block
  dv.setUint32(blk + 4, imgBlockSize, true);
  dv.setUint32(blk + 8, imgBlockSize, true);
  dv.setUint32(blk + 12, 16, true);

  const ds = blk + 16;
  dv.setUint16(ds + 4, 3, true); // RGBA8888
  dv.setUint16(ds + 6, 1, true); // pixelOrder = 1 (PSP swizzled)
  dv.setUint16(ds + 8, width, true);
  dv.setUint16(ds + 10, height, true);
  dv.setUint32(ds + 28, 0x30, true); // levelsOffset

  out.set(swizzled, ds + imgHeaderLen);

  return { name: 'psp_env_swizzled.txb', buffer: out.buffer };
}

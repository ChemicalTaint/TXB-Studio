import { SAMPLE_GV_MAGIC } from './modelParser';

interface PartBuilder {
  name: string;
  materialSlot: number;
  positions: number[];
  normals: number[];
  uvs: number[];
  indices: number[];
}

function createPart(name: string, materialSlot: number): PartBuilder {
  return { name, materialSlot, positions: [], normals: [], uvs: [], indices: [] };
}

function pushQuad(
  part: PartBuilder,
  p0: [number, number, number],
  p1: [number, number, number],
  p2: [number, number, number],
  p3: [number, number, number],
  normal: [number, number, number],
  uvScaleX = 1,
  uvScaleY = 1
) {
  const base = Math.floor(part.positions.length / 3);
  part.positions.push(...p0, ...p1, ...p2, ...p3);
  part.normals.push(...normal, ...normal, ...normal, ...normal);
  part.uvs.push(0, 0, uvScaleX, 0, uvScaleX, uvScaleY, 0, uvScaleY);
  part.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
}

function addBox(
  part: PartBuilder,
  cx: number,
  cy: number,
  cz: number,
  sx: number,
  sy: number,
  sz: number,
  taperTop = 1,
  taperZ = 0
) {
  const hx = sx * 0.5;
  const hy = sy * 0.5;
  const hz = sz * 0.5;
  const tx = hx * taperTop;
  const tz = hz * taperTop;

  const b0: [number, number, number] = [cx - hx, cy - hy, cz + hz];
  const b1: [number, number, number] = [cx + hx, cy - hy, cz + hz];
  const b2: [number, number, number] = [cx + hx, cy - hy, cz - hz];
  const b3: [number, number, number] = [cx - hx, cy - hy, cz - hz];

  const t0: [number, number, number] = [cx - tx, cy + hy, cz + tz + taperZ];
  const t1: [number, number, number] = [cx + tx, cy + hy, cz + tz + taperZ];
  const t2: [number, number, number] = [cx + tx, cy + hy, cz - tz + taperZ];
  const t3: [number, number, number] = [cx - tx, cy + hy, cz - tz + taperZ];

  pushQuad(part, b0, b1, t1, t0, [0, 0, 1]);
  pushQuad(part, b1, b2, t2, t1, [1, 0, 0]);
  pushQuad(part, b2, b3, t3, t2, [0, 0, -1]);
  pushQuad(part, b3, b0, t0, t3, [-1, 0, 0]);
  pushQuad(part, t0, t1, t2, t3, [0, 1, 0]);
  pushQuad(part, b3, b2, b1, b0, [0, -1, 0]);
}

function addCylinderZ(
  part: PartBuilder,
  cx: number,
  cy: number,
  cz: number,
  rFront: number,
  rBack: number,
  length: number,
  segments = 16
) {
  const z0 = cz - length * 0.5;
  const z1 = cz + length * 0.5;
  const base = Math.floor(part.positions.length / 3);

  for (let i = 0; i <= segments; i++) {
    const t = i / segments;
    const ang = t * Math.PI * 2;
    const ca = Math.cos(ang);
    const sa = Math.sin(ang);
    part.positions.push(cx + ca * rBack, cy + sa * rBack, z0);
    part.normals.push(ca, sa, 0);
    part.uvs.push(t, 0);

    part.positions.push(cx + ca * rFront, cy + sa * rFront, z1);
    part.normals.push(ca, sa, 0);
    part.uvs.push(t, 1);
  }

  for (let i = 0; i < segments; i++) {
    const i0 = base + i * 2;
    const i1 = i0 + 1;
    const i2 = i0 + 2;
    const i3 = i0 + 3;
    part.indices.push(i0, i2, i1, i1, i2, i3);
  }

  // Front & back caps
  const fCenter = Math.floor(part.positions.length / 3);
  part.positions.push(cx, cy, z1);
  part.normals.push(0, 0, 1);
  part.uvs.push(0.5, 0.5);
  for (let i = 0; i <= segments; i++) {
    const ang = (i / segments) * Math.PI * 2;
    part.positions.push(cx + Math.cos(ang) * rFront, cy + Math.sin(ang) * rFront, z1);
    part.normals.push(0, 0, 1);
    part.uvs.push(0.5 + Math.cos(ang) * 0.45, 0.5 + Math.sin(ang) * 0.45);
  }
  for (let i = 0; i < segments; i++) {
    part.indices.push(fCenter, fCenter + 1 + i, fCenter + 2 + i);
  }

  const bCenter = Math.floor(part.positions.length / 3);
  part.positions.push(cx, cy, z0);
  part.normals.push(0, 0, -1);
  part.uvs.push(0.5, 0.5);
  for (let i = 0; i <= segments; i++) {
    const ang = (i / segments) * Math.PI * 2;
    part.positions.push(cx + Math.cos(ang) * rBack, cy + Math.sin(ang) * rBack, z0);
    part.normals.push(0, 0, -1);
    part.uvs.push(0.5 + Math.cos(ang) * 0.45, 0.5 + Math.sin(ang) * 0.45);
  }
  for (let i = 0; i < segments; i++) {
    part.indices.push(bCenter, bCenter + 2 + i, bCenter + 1 + i);
  }
}

function addSweptWing(part: PartBuilder, side: 1 | -1) {
  const xIn = side * 0.62;
  const xOut = side * 2.05;
  const yLo = 1.05;
  const yHi = 1.24;
  const yTipLo = 0.86;
  const yTipHi = 0.96;

  const rFL: [number, number, number] = [xIn, yLo, 0.48];
  const rBL: [number, number, number] = [xIn, yLo, -0.72];
  const rFH: [number, number, number] = [xIn, yHi, 0.42];
  const rBH: [number, number, number] = [xIn, yHi, -0.68];

  const tFL: [number, number, number] = [xOut, yTipLo, -0.18];
  const tBL: [number, number, number] = [xOut, yTipLo, -0.96];
  const tFH: [number, number, number] = [xOut, yTipHi, -0.22];
  const tBH: [number, number, number] = [xOut, yTipHi, -0.92];

  if (side > 0) {
    pushQuad(part, rFH, tFH, tBH, rBH, [0, 1, 0]);
    pushQuad(part, rBL, tBL, tFL, rFL, [0, -1, 0]);
    pushQuad(part, rFL, tFL, tFH, rFH, [0, 0, 1]);
    pushQuad(part, tBL, rBL, rBH, tBH, [0, 0, -1]);
    pushQuad(part, tFL, tBL, tBH, tFH, [1, 0, 0]);
  } else {
    pushQuad(part, tFH, rFH, rBH, tBH, [0, 1, 0]);
    pushQuad(part, tBL, rBL, rFL, tFL, [0, -1, 0]);
    pushQuad(part, tFL, rFL, rFH, tFH, [0, 0, 1]);
    pushQuad(part, rBL, tBL, tBH, rBH, [0, 0, -1]);
    pushQuad(part, tBL, tFL, tFH, tBH, [-1, 0, 0]);
  }
}

function encodeGvmdBinary(parts: PartBuilder[]): ArrayBuffer {
  const headerLen = 16 + parts.length * 64;
  let dataLen = 0;
  for (const p of parts) {
    const vCount = Math.floor(p.positions.length / 3);
    dataLen += vCount * 32 + p.indices.length * 2;
    // Align each chunk to 16 bytes
    dataLen = Math.ceil(dataLen / 16) * 16;
  }

  const buffer = new ArrayBuffer(headerLen + dataLen);
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);

  for (let i = 0; i < 4; i++) bytes[i] = SAMPLE_GV_MAGIC.charCodeAt(i);
  view.setUint32(4, parts.length, true);

  let cursor = headerLen;
  parts.forEach((p, idx) => {
    const hOff = 16 + idx * 64;
    for (let i = 0; i < Math.min(23, p.name.length); i++) {
      bytes[hOff + i] = p.name.charCodeAt(i);
    }
    const vCount = Math.floor(p.positions.length / 3);
    const vOff = cursor;
    for (let i = 0; i < vCount; i++) {
      const vp = vOff + i * 32;
      view.setFloat32(vp, p.positions[i * 3], true);
      view.setFloat32(vp + 4, p.positions[i * 3 + 1], true);
      view.setFloat32(vp + 8, p.positions[i * 3 + 2], true);
      view.setFloat32(vp + 12, p.normals[i * 3], true);
      view.setFloat32(vp + 16, p.normals[i * 3 + 1], true);
      view.setFloat32(vp + 20, p.normals[i * 3 + 2], true);
      view.setFloat32(vp + 24, p.uvs[i * 2], true);
      view.setFloat32(vp + 28, p.uvs[i * 2 + 1], true);
    }
    cursor += vCount * 32;
    cursor = Math.ceil(cursor / 4) * 4;

    const iOff = cursor;
    for (let i = 0; i < p.indices.length; i++) {
      view.setUint16(iOff + i * 2, p.indices[i], true);
    }
    cursor += p.indices.length * 2;
    cursor = Math.ceil(cursor / 16) * 16;

    view.setUint32(hOff + 24, p.materialSlot, true);
    view.setUint32(hOff + 28, vOff, true);
    view.setUint32(hOff + 32, vCount, true);
    view.setUint32(hOff + 36, 32, true);
    view.setInt32(hOff + 40, 12, true); // normalOffset
    view.setInt32(hOff + 44, 24, true); // uvOffset
    view.setInt32(hOff + 48, iOff, true);
    view.setUint32(hOff + 52, p.indices.length, true);
    view.setUint32(hOff + 56, 0, true); // triangle list
  });

  return buffer;
}

function drawArmorTexture(size: number): Uint8Array {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#394657';
  ctx.fillRect(0, 0, size, size);

  // Subtle brushed metal bands
  for (let y = 0; y < size; y += 2) {
    const shade = 52 + Math.round(Math.sin(y * 0.21) * 7 + ((y * 17) % 9));
    ctx.fillStyle = `rgb(${shade}, ${shade + 12}, ${shade + 26})`;
    ctx.fillRect(0, y, size, 2);
  }
  // Panel seam lines
  ctx.strokeStyle = '#1b222c';
  ctx.lineWidth = 4;
  ctx.strokeRect(8, 8, size - 16, size - 16);
  ctx.beginPath();
  ctx.moveTo(0, size * 0.5);
  ctx.lineTo(size, size * 0.5);
  ctx.moveTo(size * 0.5, 0);
  ctx.lineTo(size * 0.5, size);
  ctx.stroke();

  // Accent stripe
  ctx.fillStyle = '#c85b2b';
  ctx.fillRect(10, size * 0.5 - 18, size - 20, 12);
  ctx.fillStyle = '#e5e9f0';
  ctx.fillRect(10, size * 0.5 + 8, size - 20, 6);

  // Rivets
  ctx.fillStyle = '#9aa8ba';
  for (let rx = 20; rx <= size - 20; rx += 32) {
    for (const ry of [18, size - 18]) {
      ctx.fillRect(rx - 2, ry - 2, 4, 4);
    }
  }
  const data = ctx.getImageData(0, 0, size, size).data;
  return new Uint8Array(data);
}

function drawWingHazardTexture(size: number): Uint8Array {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#252b34';
  ctx.fillRect(0, 0, size, size);

  // Diagonal warning band
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, size * 0.65, size, size * 0.25);
  ctx.clip();
  ctx.fillStyle = '#d98a1c';
  ctx.fillRect(0, size * 0.65, size, size * 0.25);
  ctx.fillStyle = '#181c23';
  for (let x = -size; x < size * 2; x += 28) {
    ctx.beginPath();
    ctx.moveTo(x, size * 0.65);
    ctx.lineTo(x + 14, size * 0.65);
    ctx.lineTo(x - 10, size * 0.9);
    ctx.lineTo(x - 24, size * 0.9);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();

  // Wing ribs
  ctx.strokeStyle = '#4e5b6e';
  ctx.lineWidth = 3;
  for (let x = 24; x < size; x += 32) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, size * 0.62);
    ctx.stroke();
  }
  ctx.fillStyle = '#5587c9';
  ctx.fillRect(16, 18, size - 32, 14);
  const data = ctx.getImageData(0, 0, size, size).data;
  return new Uint8Array(data);
}

function drawVisorTexture(size: number): Uint8Array {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const grad = ctx.createLinearGradient(0, 0, 0, size);
  grad.addColorStop(0, '#123d5e');
  grad.addColorStop(0.45, '#2b88d8');
  grad.addColorStop(0.55, '#86d1ff');
  grad.addColorStop(1, '#0e283d');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);

  ctx.strokeStyle = 'rgba(210, 240, 255, 0.35)';
  ctx.lineWidth = 2;
  for (let i = 16; i < size; i += 24) {
    ctx.beginPath();
    ctx.moveTo(0, i);
    ctx.lineTo(size, i);
    ctx.stroke();
  }
  const data = ctx.getImageData(0, 0, size, size).data;
  return new Uint8Array(data);
}

function encodeLinearTxrbBank(size: number, texturesRgba: Uint8Array[]): ArrayBuffer {
  const entryBytes = 16 + size * size * 4;
  const buffer = new ArrayBuffer(16 + texturesRgba.length * entryBytes);
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);

  // "TXRB" header
  bytes[0] = 0x54;
  bytes[1] = 0x58;
  bytes[2] = 0x52;
  bytes[3] = 0x42;
  view.setUint32(4, texturesRgba.length, true);

  texturesRgba.forEach((rgba, idx) => {
    const off = 16 + idx * entryBytes;
    view.setUint32(off, idx, true);
    view.setUint32(off + 4, size, true);
    bytes[off + 8] = 0x06; // A8R8G8B8 uncompressed (BGRA8888)
    bytes[off + 9] = 0x00;
    bytes[off + 10] = 0x00;
    bytes[off + 11] = 0x00;
    view.setUint32(off + 12, 0, true);

    const pxOff = off + 16;
    for (let i = 0; i < size * size; i++) {
      bytes[pxOff + i * 4] = rgba[i * 4 + 2];
      bytes[pxOff + i * 4 + 1] = rgba[i * 4 + 1];
      bytes[pxOff + i * 4 + 2] = rgba[i * 4];
      bytes[pxOff + i * 4 + 3] = rgba[i * 4 + 3];
    }
  });

  return buffer;
}

/**
 * Generate a paired multi-part Smilebit-style booster rig sample (.mdb + matching .txb)
 * that flows cleanly through the real model parser, TXRB decoder, and filename-stem linker.
 */
export function generatePairedGunValkyrieSample(): {
  model: { name: string; buffer: ArrayBuffer };
  textures: { name: string; buffer: ArrayBuffer };
} {
  // Slot 0: Primary fuselage chassis & dorsal spine
  const chassis = createPart('Chassis_Hull', 0);
  addBox(chassis, 0, 1.12, 0, 1.24, 0.72, 1.95, 0.84, -0.1);
  addBox(chassis, 0, 1.54, -0.22, 0.62, 0.24, 1.18, 0.78, -0.15);
  addBox(chassis, 0, 0.64, 0.12, 0.96, 0.34, 1.15, 0.92, 0.05);
  // Landing skids seated flush at y=0
  addBox(chassis, -0.44, 0.12, 0.0, 0.22, 0.24, 1.48, 0.85, 0);
  addBox(chassis, 0.44, 0.12, 0.0, 0.22, 0.24, 1.48, 0.85, 0);
  addBox(chassis, -0.44, 0.42, 0.05, 0.14, 0.42, 0.36, 0.9, 0);
  addBox(chassis, 0.44, 0.42, 0.05, 0.14, 0.42, 0.36, 0.9, 0);

  // Slot 1: Swept stabilizer wings & twin thruster pods
  const wings = createPart('Booster_Pods', 1);
  addSweptWing(wings, 1);
  addSweptWing(wings, -1);
  addCylinderZ(wings, -0.78, 1.08, -0.76, 0.26, 0.34, 0.96, 16);
  addCylinderZ(wings, 0.78, 1.08, -0.76, 0.26, 0.34, 0.96, 16);
  addBox(wings, -1.96, 1.18, -0.62, 0.08, 0.56, 0.62, 0.58, -0.12);
  addBox(wings, 1.96, 1.18, -0.62, 0.08, 0.56, 0.62, 0.58, -0.12);

  // Slot 2: Armored cockpit visor & glowing thruster cores
  const visor = createPart('Canopy_Optics', 2);
  addBox(visor, 0, 1.24, 0.98, 0.78, 0.38, 0.52, 0.72, -0.16);
  addCylinderZ(visor, -0.78, 1.08, -1.26, 0.21, 0.17, 0.12, 14);
  addCylinderZ(visor, 0.78, 1.08, -1.26, 0.21, 0.17, 0.12, 14);

  const texSize = 128;
  const txbBuffer = encodeLinearTxrbBank(texSize, [
    drawArmorTexture(texSize),
    drawWingHazardTexture(texSize),
    drawVisorTexture(texSize),
  ]);

  return {
    model: { name: 'gv_booster_rig.mdb', buffer: encodeGvmdBinary([chassis, wings, visor]) },
    textures: { name: 'gv_booster_rig.txb', buffer: txbBuffer },
  };
}

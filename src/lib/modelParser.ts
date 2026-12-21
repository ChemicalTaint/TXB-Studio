import {
  AxisOrientation,
  BuiltGeometryData,
  DetectedMeshCandidate,
  MeshProbeParams,
  ModelArchive,
  ModelDiagnostics,
  ModelFileKind,
  MotionClipInfo,
  ParsedSubMesh,
  SubMeshBounds,
} from '../types/models';
import { formatBytes, formatHexOffset } from './parsers';

export const SAMPLE_GV_MAGIC = 'GVMD'; // Synthesized paired binary sample magic (uses exact same parser pipeline)

export function getFileExtension(filename: string): string {
  const idx = filename.lastIndexOf('.');
  return idx >= 0 ? filename.slice(idx + 1).toLowerCase() : '';
}

export function isModelFilename(filename: string): boolean {
  const ext = getFileExtension(filename);
  return ext === 'mdb' || ext === 'mtb' || ext === 'obj';
}

export function getRawStem(filename: string): string {
  return filename.replace(/\.[^/.]+$/, '').toLowerCase();
}

export function normalizeAssetStem(filename: string): string {
  let stem = getRawStem(filename)
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
  // Strip common Smilebit/Xbox paired asset suffixes so model/material/texture variants link
  stem = stem.replace(/_(tex|txb|txrb|mdb|mtb|mdl|model|mesh|mat|geo|high|low|lod0|lod1)$/i, '');
  stem = stem.replace(/_+$/g, '');
  return stem || getRawStem(filename);
}

function readAscii(bytes: Uint8Array, offset: number, length: number): string {
  let s = '';
  for (let i = 0; i < length && offset + i < bytes.length; i++) {
    const c = bytes[offset + i];
    s += c >= 32 && c < 127 ? String.fromCharCode(c) : '.';
  }
  return s;
}

function computeEntropy(bytes: Uint8Array): number {
  const len = Math.min(bytes.length, 65536);
  if (len === 0) return 0;
  const counts = new Uint32Array(256);
  for (let i = 0; i < len; i++) counts[bytes[i]]++;
  let e = 0;
  for (let i = 0; i < 256; i++) {
    if (counts[i] === 0) continue;
    const p = counts[i] / len;
    e -= p * Math.log2(p);
  }
  return e;
}

function extractAsciiHints(bytes: Uint8Array, maxScan = 8192): string[] {
  const hints: string[] = [];
  const seen = new Set<string>();
  const limit = Math.min(bytes.length, maxScan);
  let start = -1;

  for (let i = 0; i <= limit; i++) {
    const c = i < limit ? bytes[i] : 0;
    const isWord =
      (c >= 48 && c <= 57) ||
      (c >= 65 && c <= 90) ||
      (c >= 97 && c <= 122) ||
      c === 95 ||
      c === 46;
    if (isWord && start === -1) {
      start = i;
    } else if (!isWord && start !== -1) {
      const len = i - start;
      if (len >= 4 && len <= 32) {
        const str = readAscii(bytes, start, len);
        if (/[a-zA-Z]{2,}/.test(str) && !seen.has(str)) {
          seen.add(str);
          hints.push(str);
          if (hints.length >= 16) return hints;
        }
      }
      start = -1;
    }
  }
  return hints;
}

function collectHeaderPointers(view: DataView, byteLength: number): number[] {
  const ptrs: number[] = [];
  const seen = new Set<number>();
  const limit = Math.min(byteLength - 4, 256);
  for (let off = 4; off <= limit; off += 4) {
    const v = view.getUint32(off, true);
    if (v >= 0x10 && v < byteLength && (v & 3) === 0 && !seen.has(v)) {
      seen.add(v);
      ptrs.push(v);
      if (ptrs.length >= 16) break;
    }
  }
  return ptrs;
}

function computeBounds(positions: Float32Array): SubMeshBounds | null {
  const count = Math.floor(positions.length / 3);
  if (count === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  for (let i = 0; i < count; i++) {
    const x = positions[i * 3];
    const y = positions[i * 3 + 1];
    const z = positions[i * 3 + 2];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  if (!Number.isFinite(minX)) return null;

  const sizeX = maxX - minX;
  const sizeY = maxY - minY;
  const sizeZ = maxZ - minZ;
  const centerX = (minX + maxX) * 0.5;
  const centerY = (minY + maxY) * 0.5;
  const centerZ = (minZ + maxZ) * 0.5;
  const radius = Math.sqrt(sizeX * sizeX + sizeY * sizeY + sizeZ * sizeZ) * 0.5;

  return {
    min: [minX, minY, minZ],
    max: [maxX, maxY, maxZ],
    center: [centerX, centerY, centerZ],
    size: [sizeX, sizeY, sizeZ],
    radius: Math.max(radius, 0.001),
  };
}

function applyAxisOrientation(
  x: number,
  y: number,
  z: number,
  orientation: AxisOrientation
): [number, number, number] {
  if (orientation === 'zup_neg') {
    return [x, z, -y];
  }
  if (orientation === 'zup_pos') {
    return [x, z, y];
  }
  return [x, y, z];
}

/**
 * Build renderable typed arrays from a raw ArrayBuffer using explicit probe parameters.
 * Handles both triangle lists and triangle strips with degenerate-restart skipping.
 */
export function buildSubMeshGeometryData(
  buffer: ArrayBuffer,
  probe: MeshProbeParams
): BuiltGeometryData {
  const byteLen = buffer.byteLength;
  const view = new DataView(buffer);
  const stride = Math.max(12, Math.floor(probe.vertexStride));
  const vStart = Math.max(0, Math.floor(probe.vertexOffset));
  const maxVerts = vStart < byteLen ? Math.floor((byteLen - vStart) / stride) : 0;
  const vertexCount = Math.max(0, Math.min(Math.floor(probe.vertexCount), maxVerts));

  let warning: string | undefined;
  if (vertexCount < probe.vertexCount) {
    warning = `Vertex buffer clipped to ${vertexCount.toLocaleString()} vertices (file size limit).`;
  }
  if (vertexCount < 3) {
    return {
      positions: new Float32Array(0),
      normals: null,
      uvs: null,
      indices: null,
      vertexCount: 0,
      triangleCount: 0,
      bounds: null,
      warning: 'Need at least 3 valid vertices at the selected offset and stride.',
    };
  }

  const le = probe.littleEndian;
  const scale = Number.isFinite(probe.scale) && probe.scale > 0 ? probe.scale : 1;
  const posOff = Math.max(0, Math.floor(probe.positionOffset));
  const hasNorm = probe.normalOffset !== null && probe.normalOffset >= 0 && probe.normalOffset + 12 <= stride;
  const hasUv = probe.uvOffset !== null && probe.uvOffset >= 0 && probe.uvOffset + 8 <= stride;

  const positions = new Float32Array(vertexCount * 3);
  const normals = hasNorm ? new Float32Array(vertexCount * 3) : null;
  const uvs = hasUv ? new Float32Array(vertexCount * 2) : null;

  let invalidFloatCount = 0;
  for (let i = 0; i < vertexCount; i++) {
    const base = vStart + i * stride;
    if (base + posOff + 12 > byteLen) {
      invalidFloatCount++;
      continue;
    }
    let px = view.getFloat32(base + posOff, le);
    let py = view.getFloat32(base + posOff + 4, le);
    let pz = view.getFloat32(base + posOff + 8, le);
    if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz) || Math.abs(px) > 1e6 || Math.abs(py) > 1e6 || Math.abs(pz) > 1e6) {
      px = 0;
      py = 0;
      pz = 0;
      invalidFloatCount++;
    }
    const [ox, oy, oz] = applyAxisOrientation(px * scale, py * scale, pz * scale, probe.axisOrientation);
    positions[i * 3] = ox;
    positions[i * 3 + 1] = oy;
    positions[i * 3 + 2] = oz;

    if (normals && probe.normalOffset !== null) {
      const noff = base + probe.normalOffset;
      let nx = view.getFloat32(noff, le);
      let ny = view.getFloat32(noff + 4, le);
      let nz = view.getFloat32(noff + 8, le);
      if (!Number.isFinite(nx) || !Number.isFinite(ny) || !Number.isFinite(nz)) {
        nx = 0;
        ny = 1;
        nz = 0;
      }
      const [onx, ony, onz] = applyAxisOrientation(nx, ny, nz, probe.axisOrientation);
      const nLen = Math.hypot(onx, ony, onz) || 1;
      normals[i * 3] = onx / nLen;
      normals[i * 3 + 1] = ony / nLen;
      normals[i * 3 + 2] = onz / nLen;
    }

    if (uvs && probe.uvOffset !== null) {
      const uoff = base + probe.uvOffset;
      let u = view.getFloat32(uoff, le);
      let v = view.getFloat32(uoff + 4, le);
      if (!Number.isFinite(u) || !Number.isFinite(v) || Math.abs(u) > 1e4 || Math.abs(v) > 1e4) {
        u = 0;
        v = 0;
      }
      uvs[i * 2] = u;
      uvs[i * 2 + 1] = v;
    }
  }

  let indices: Uint32Array | null = null;
  let oobIndices = 0;

  if (probe.indexOffset !== null && probe.indexCount >= 3) {
    const idxStride = probe.indexStride === 4 ? 4 : 2;
    const iStart = Math.max(0, Math.floor(probe.indexOffset));
    const maxIdx = iStart < byteLen ? Math.floor((byteLen - iStart) / idxStride) : 0;
    const readCount = Math.min(Math.floor(probe.indexCount), maxIdx);

    const rawIdx: number[] = [];
    for (let i = 0; i < readCount; i++) {
      const ptr = iStart + i * idxStride;
      const idx = idxStride === 4 ? view.getUint32(ptr, le) : view.getUint16(ptr, le);
      if (idx >= vertexCount) {
        oobIndices++;
        rawIdx.push(0);
      } else {
        rawIdx.push(idx);
      }
    }

    const triList: number[] = [];
    if (probe.topology === 'tristrip') {
      for (let i = 0; i + 2 < rawIdx.length; i++) {
        const a = rawIdx[i];
        const b = rawIdx[i + 1];
        const c = rawIdx[i + 2];
        if (a === b || b === c || a === c) continue;
        if ((i & 1) === 0) triList.push(a, b, c);
        else triList.push(b, a, c);
      }
    } else {
      for (let i = 0; i + 2 < rawIdx.length; i += 3) {
        const a = rawIdx[i];
        const b = rawIdx[i + 1];
        const c = rawIdx[i + 2];
        if (a === b || b === c || a === c) continue;
        triList.push(a, b, c);
      }
    }
    indices = new Uint32Array(triList);
  } else if (probe.topology === 'tristrip') {
    const triList: number[] = [];
    for (let i = 0; i + 2 < vertexCount; i++) {
      if ((i & 1) === 0) triList.push(i, i + 1, i + 2);
      else triList.push(i + 1, i, i + 2);
    }
    indices = new Uint32Array(triList);
  }

  const triangleCount = indices
    ? Math.floor(indices.length / 3)
    : Math.floor(vertexCount / 3);

  const bounds = computeBounds(positions);

  if (invalidFloatCount > vertexCount * 0.2) {
    warning = `${invalidFloatCount.toLocaleString()} invalid float values clamped — try adjusting vertex offset or stride.`;
  } else if (oobIndices > 0) {
    warning = `${oobIndices.toLocaleString()} out-of-range indices clamped — verify index offset and vertex count.`;
  } else if (triangleCount === 0) {
    warning = 'No non-degenerate triangles produced from the current index range.';
  }

  return {
    positions,
    normals,
    uvs,
    indices,
    vertexCount,
    triangleCount,
    bounds,
    warning,
  };
}

/**
 * Parse our structured paired demo MDB format ("GVMD") through the exact same
 * ModelArchive / MeshProbeParams pipeline used for real Xbox files.
 */
function parseStructuredGvmd(name: string, buffer: ArrayBuffer, isSample: boolean): ModelArchive | null {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  if (buffer.byteLength < 16) return null;
  if (readAscii(bytes, 0, 4) !== SAMPLE_GV_MAGIC) return null;

  const subCount = view.getUint32(4, true);
  if (subCount < 1 || subCount > 64) return null;
  const tableEnd = 16 + subCount * 64;
  if (tableEnd > buffer.byteLength) return null;

  const subMeshes: ParsedSubMesh[] = [];
  const materialSlotNames: string[] = [];

  for (let i = 0; i < subCount; i++) {
    const off = 16 + i * 64;
    const partNameRaw = readAscii(bytes, off, 24).replace(/\.+$/g, '').replace(/\0/g, '').trim();
    const partName = partNameRaw || `Part ${i + 1}`;
    const materialSlot = view.getUint32(off + 24, true);
    const vertexOffset = view.getUint32(off + 28, true);
    const vertexCount = view.getUint32(off + 32, true);
    const vertexStride = view.getUint32(off + 36, true);
    const normalOffsetRaw = view.getInt32(off + 40, true);
    const uvOffsetRaw = view.getInt32(off + 44, true);
    const indexOffsetRaw = view.getInt32(off + 48, true);
    const indexCount = view.getUint32(off + 52, true);
    const flags = view.getUint32(off + 56, true);

    const probe: MeshProbeParams = {
      vertexOffset,
      vertexCount,
      vertexStride: vertexStride || 32,
      positionOffset: 0,
      normalOffset: normalOffsetRaw >= 0 ? normalOffsetRaw : null,
      uvOffset: uvOffsetRaw >= 0 ? uvOffsetRaw : null,
      indexOffset: indexOffsetRaw >= 0 ? indexOffsetRaw : null,
      indexCount,
      indexStride: 2,
      topology: (flags & 1) !== 0 ? 'tristrip' : 'triangles',
      littleEndian: true,
      axisOrientation: 'yup',
      scale: 1,
    };

    const built = buildSubMeshGeometryData(buffer, probe);
    subMeshes.push({
      id: `${name}_sub_${i}_${Math.random().toString(36).slice(2, 7)}`,
      name: partName,
      materialSlot,
      probe: { ...probe },
      autoProbe: { ...probe },
      vertexCount: built.vertexCount,
      triangleCount: built.triangleCount,
      bounds: built.bounds,
      status: built.warning ? 'warning' : 'ok',
      statusNote: built.warning,
      isModified: false,
    });
    if (!materialSlotNames[materialSlot]) {
      materialSlotNames[materialSlot] = `Slot ${materialSlot} · ${partName}`;
    }
  }

  const totalTris = subMeshes.reduce((s, m) => s + m.triangleCount, 0);
  const magicAscii = readAscii(bytes, 0, 4);
  const magicHex = Array.from(bytes.subarray(0, 4))
    .map((b) => b.toString(16).toUpperCase().padStart(2, '0'))
    .join(' ');

  return {
    id: `mdl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    name,
    stem: getRawStem(name),
    normalizedStem: normalizeAssetStem(name),
    kind: 'mdb',
    byteLength: buffer.byteLength,
    buffer,
    subMeshes,
    materialSlotNames: materialSlotNames.map((n, i) => n || `Slot ${i}`),
    isSample,
    summary: `Paired Sample · ${subMeshes.length} parts · ${totalTris.toLocaleString()} tris`,
    diagnostics: {
      magicHex,
      magicAscii,
      entropy: computeEntropy(bytes),
      detectedPointers: collectHeaderPointers(view, buffer.byteLength),
      asciiHints: extractAsciiHints(bytes, 512),
      candidates: subMeshes.map((s) => ({
        label: `${s.name} (${s.vertexCount}v, ${s.probe.vertexStride}B stride)`,
        confidence: 1,
        probe: { ...s.probe },
      })),
      notes: ['Structured multi-part sample decoded via standard vertex/index buffer pipeline.'],
    },
  };
}

/**
 * Lightweight Wavefront OBJ parser (sanity-check format alongside MDB/MTB).
 */
function parseObjArchive(name: string, buffer: ArrayBuffer): ModelArchive {
  const text = new TextDecoder('utf-8', { fatal: false }).decode(buffer);
  const posList: [number, number, number][] = [];
  const normList: [number, number, number][] = [];
  const uvList: [number, number][] = [];

  interface GroupBucket {
    name: string;
    material: string;
    pos: number[];
    norm: number[];
    uv: number[];
  }
  const groups: GroupBucket[] = [];
  let current: GroupBucket = { name: 'Mesh 1', material: 'default', pos: [], norm: [], uv: [] };
  const matSlots = new Map<string, number>();

  const ensureCurrentInList = () => {
    if (current.pos.length > 0 && !groups.includes(current)) {
      groups.push(current);
    }
  };

  const resolveIndex = (idxStr: string, len: number): number => {
    const raw = parseInt(idxStr, 10);
    if (Number.isNaN(raw)) return -1;
    return raw < 0 ? len + raw : raw - 1;
  };

  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/\s+/);
    const cmd = parts[0];
    if (cmd === 'v' && parts.length >= 4) {
      posList.push([parseFloat(parts[1]) || 0, parseFloat(parts[2]) || 0, parseFloat(parts[3]) || 0]);
    } else if (cmd === 'vn' && parts.length >= 4) {
      normList.push([parseFloat(parts[1]) || 0, parseFloat(parts[2]) || 1, parseFloat(parts[3]) || 0]);
    } else if (cmd === 'vt' && parts.length >= 3) {
      uvList.push([parseFloat(parts[1]) || 0, parseFloat(parts[2]) || 0]);
    } else if ((cmd === 'o' || cmd === 'g') && parts.length >= 2) {
      ensureCurrentInList();
      current = {
        name: parts.slice(1).join(' '),
        material: current.material,
        pos: [],
        norm: [],
        uv: [],
      };
    } else if (cmd === 'usemtl' && parts.length >= 2) {
      const mat = parts.slice(1).join(' ');
      if (current.pos.length > 0) {
        ensureCurrentInList();
        current = { name: mat, material: mat, pos: [], norm: [], uv: [] };
      } else {
        current.material = mat;
      }
      if (!matSlots.has(mat)) matSlots.set(mat, matSlots.size);
    } else if (cmd === 'f' && parts.length >= 4) {
      const verts = parts.slice(1);
      for (let i = 1; i + 1 < verts.length; i++) {
        const tri = [verts[0], verts[i], verts[i + 1]];
        for (const tok of tri) {
          const [vi, ti, ni] = tok.split('/');
          const pi = resolveIndex(vi, posList.length);
          const p = pi >= 0 && pi < posList.length ? posList[pi] : [0, 0, 0];
          current.pos.push(p[0], p[1], p[2]);
          if (ti !== undefined && ti !== '') {
            const ui = resolveIndex(ti, uvList.length);
            const u = ui >= 0 && ui < uvList.length ? uvList[ui] : [0, 0];
            current.uv.push(u[0], u[1]);
          } else {
            current.uv.push(0, 0);
          }
          if (ni !== undefined && ni !== '') {
            const nIdx = resolveIndex(ni, normList.length);
            const n = nIdx >= 0 && nIdx < normList.length ? normList[nIdx] : [0, 1, 0];
            current.norm.push(n[0], n[1], n[2]);
          }
        }
      }
    }
  }
  ensureCurrentInList();
  if (matSlots.size === 0) matSlots.set('default', 0);

  const slotNames = Array.from(matSlots.keys());
  const subMeshes: ParsedSubMesh[] = groups.map((g, idx) => {
    const positions = new Float32Array(g.pos);
    const normals = g.norm.length === g.pos.length ? new Float32Array(g.norm) : null;
    const uvs = g.uv.length === Math.floor((g.pos.length / 3) * 2) ? new Float32Array(g.uv) : null;
    const vCount = Math.floor(positions.length / 3);
    const triCount = Math.floor(vCount / 3);
    const slot = matSlots.get(g.material) ?? 0;
    const dummyProbe: MeshProbeParams = {
      vertexOffset: 0,
      vertexCount: vCount,
      vertexStride: 32,
      positionOffset: 0,
      normalOffset: null,
      uvOffset: null,
      indexOffset: null,
      indexCount: 0,
      indexStride: 2,
      topology: 'triangles',
      littleEndian: true,
      axisOrientation: 'yup',
      scale: 1,
    };
    return {
      id: `${name}_obj_${idx}_${Math.random().toString(36).slice(2, 7)}`,
      name: g.name,
      materialSlot: slot,
      probe: dummyProbe,
      autoProbe: { ...dummyProbe },
      vertexCount: vCount,
      triangleCount: triCount,
      bounds: computeBounds(positions),
      status: vCount >= 3 ? 'ok' : 'warning',
      isModified: false,
      directGeometry: { positions, normals, uvs, indices: null },
    };
  });

  const totalTris = subMeshes.reduce((s, m) => s + m.triangleCount, 0);
  const bytes = new Uint8Array(buffer);
  return {
    id: `mdl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    name,
    stem: getRawStem(name),
    normalizedStem: normalizeAssetStem(name),
    kind: 'obj',
    byteLength: buffer.byteLength,
    buffer,
    subMeshes,
    materialSlotNames: slotNames,
    summary: `Wavefront OBJ · ${subMeshes.length} group${subMeshes.length === 1 ? '' : 's'} · ${totalTris.toLocaleString()} tris`,
    diagnostics: {
      magicHex: Array.from(bytes.subarray(0, 4))
        .map((b) => b.toString(16).toUpperCase().padStart(2, '0'))
        .join(' '),
      magicAscii: readAscii(bytes, 0, 4),
      entropy: computeEntropy(bytes),
      detectedPointers: [],
      asciiHints: slotNames.slice(0, 8),
      candidates: [],
      notes: ['Wavefront OBJ loaded directly.'],
    },
  };
}

function isPlausibleFloatPos(x: number, y: number, z: number): boolean {
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return false;
  const ax = Math.abs(x);
  const ay = Math.abs(y);
  const az = Math.abs(z);
  if (ax > 20000 || ay > 20000 || az > 20000) return false;
  if (ax > 0 && ax < 1e-6) return false;
  if (ay > 0 && ay < 1e-6) return false;
  if (az > 0 && az < 1e-6) return false;
  return true;
}

function scoreVertexStream(
  view: DataView,
  byteLen: number,
  offset: number,
  stride: number
): { count: number; score: number; normOff: number | null; uvOff: number | null } | null {
  const maxVerts = Math.min(2048, Math.floor((byteLen - offset) / stride));
  if (maxVerts < 16) return null;

  let valid = 0;
  let nonZero = 0;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;

  for (let i = 0; i < maxVerts; i++) {
    const p = offset + i * stride;
    const x = view.getFloat32(p, true);
    const y = view.getFloat32(p + 4, true);
    const z = view.getFloat32(p + 8, true);
    if (!isPlausibleFloatPos(x, y, z)) break;
    valid++;
    if (Math.abs(x) + Math.abs(y) + Math.abs(z) > 1e-4) nonZero++;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }

  if (valid < 24 || nonZero < valid * 0.65) return null;

  const spanX = maxX - minX;
  const spanY = maxY - minY;
  const spanZ = maxZ - minZ;
  const maxSpan = Math.max(spanX, spanY, spanZ);
  if (maxSpan < 0.01 || maxSpan > 10000) return null;

  // Detect optional normalized float3 normal at +12
  let normOff: number | null = null;
  if (stride >= 24) {
    let unitOk = 0;
    const checkN = Math.min(24, valid);
    for (let i = 0; i < checkN; i++) {
      const p = offset + i * stride + 12;
      const nx = view.getFloat32(p, true);
      const ny = view.getFloat32(p + 4, true);
      const nz = view.getFloat32(p + 8, true);
      const len = Math.hypot(nx, ny, nz);
      if (Number.isFinite(len) && len >= 0.8 && len <= 1.2) unitOk++;
    }
    if (unitOk >= checkN * 0.8) normOff = 12;
  }

  // Detect optional float2 UV attribute
  let uvOff: number | null = null;
  const uvCandidates = normOff !== null ? [24, 28, stride - 8] : [12, 16, 20, stride - 8];
  for (const cand of uvCandidates) {
    if (cand < 12 || cand + 8 > stride) continue;
    let uvOk = 0;
    let uvNonZero = 0;
    const checkU = Math.min(24, valid);
    for (let i = 0; i < checkU; i++) {
      const p = offset + i * stride + cand;
      const u = view.getFloat32(p, true);
      const v = view.getFloat32(p + 4, true);
      if (Number.isFinite(u) && Number.isFinite(v) && u >= -4 && u <= 4 && v >= -4 && v <= 4) {
        uvOk++;
        if (Math.abs(u) > 1e-4 || Math.abs(v) > 1e-4) uvNonZero++;
      }
    }
    if (uvOk >= checkU * 0.85 && uvNonZero >= checkU * 0.3) {
      uvOff = cand;
      break;
    }
  }

  // Bonus score when stride has both valid normals and valid UVs
  const attrBonus = (normOff !== null ? 2.0 : 0) + (uvOff !== null ? 1.5 : 0);
  const spreadScore = Math.min(3, (spanX > 0 ? 1 : 0) + (spanY > 0 ? 1 : 0) + (spanZ > 0 ? 1 : 0));
  const score = Math.log2(valid) + attrBonus + spreadScore * 0.6;
  return { count: valid, score, normOff, uvOff };
}

function scanIndexBufferNear(
  view: DataView,
  byteLen: number,
  searchStart: number,
  vertexCount: number
): { offset: number; count: number; topology: 'triangles' | 'tristrip' } | null {
  const maxSearch = Math.min(byteLen - 12, searchStart + 0x2000);
  let best: { offset: number; count: number; topology: 'triangles' | 'tristrip' } | null = null;

  for (let off = Math.ceil(searchStart / 4) * 4; off < maxSearch; off += 4) {
    let run = 0;
    const maxRead = Math.min(4096, Math.floor((byteLen - off) / 2));
    for (let i = 0; i < maxRead; i++) {
      const v = view.getUint16(off + i * 2, true);
      if (v >= vertexCount) break;
      run++;
    }
    if (run >= 12 && (!best || run > best.count)) {
      // Check triangle degenerate ratio to prefer strip vs list
      let listDeg = 0;
      let listTri = 0;
      for (let i = 0; i + 2 < Math.min(run, 120); i += 3) {
        const a = view.getUint16(off + i * 2, true);
        const b = view.getUint16(off + (i + 1) * 2, true);
        const c = view.getUint16(off + (i + 2) * 2, true);
        listTri++;
        if (a === b || b === c || a === c) listDeg++;
      }
      const topology: 'triangles' | 'tristrip' =
        listTri > 0 && listDeg > listTri * 0.25 ? 'tristrip' : 'triangles';
      best = { offset: off, count: run, topology };
      if (run >= vertexCount) break;
    }
  }
  return best;
}

/**
 * Heuristic scanner for proprietary Smilebit/GunValkyrie Xbox MDB and MTB containers.
 * Finds coherent float3 vertex streams + nearby uint16 index buffers, while always
 * returning an inspectable probe entry even when the header format is unknown.
 */
function scanSmilebitBinaryModel(
  name: string,
  kind: 'mdb' | 'mtb',
  buffer: ArrayBuffer
): ModelArchive {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const byteLen = buffer.byteLength;
  const magicAscii = readAscii(bytes, 0, Math.min(4, byteLen));
  const magicHex = Array.from(bytes.subarray(0, Math.min(4, byteLen)))
    .map((b) => b.toString(16).toUpperCase().padStart(2, '0'))
    .join(' ');
  const entropy = computeEntropy(bytes);
  const pointers = collectHeaderPointers(view, byteLen);
  const asciiHints = extractAsciiHints(bytes);

  const strides = [32, 36, 24, 28, 20, 40, 44, 48, 16, 12];
  const seedOffsets = new Set<number>();
  for (const p of pointers) {
    if (p + 12 * 16 < byteLen) seedOffsets.add(p);
  }
  // Sample aligned offsets in the first 64 KB (or stepped across larger files)
  const scanCap = Math.min(byteLen - 192, 0x10000);
  const step = byteLen > 0x20000 ? 0x40 : 0x10;
  for (let off = 0x10; off <= scanCap; off += step) {
    seedOffsets.add(off);
  }

  const candidates: DetectedMeshCandidate[] = [];
  const usedRanges: [number, number][] = [];

  const rawHits: { off: number; stride: number; count: number; score: number; normOff: number | null; uvOff: number | null }[] = [];
  for (const off of seedOffsets) {
    if (off + 192 > byteLen) continue;
    let bestForOff: { off: number; stride: number; count: number; score: number; normOff: number | null; uvOff: number | null } | null = null;
    for (const stride of strides) {
      const hit = scoreVertexStream(view, byteLen, off, stride);
      if (hit && (!bestForOff || hit.score > bestForOff.score)) {
        bestForOff = { off, stride, ...hit };
      }
    }
    if (bestForOff && bestForOff.score >= 6.0) {
      rawHits.push(bestForOff);
    }
  }

  rawHits.sort((a, b) => b.score - a.score);
  for (const hit of rawHits) {
    const start = hit.off;
    const end = hit.off + hit.count * hit.stride;
    if (usedRanges.some(([s, e]) => start < e && end > s)) continue;
    usedRanges.push([start, end]);

    const idxMatch = scanIndexBufferNear(view, byteLen, end, hit.count);
    const probe: MeshProbeParams = {
      vertexOffset: hit.off,
      vertexCount: hit.count,
      vertexStride: hit.stride,
      positionOffset: 0,
      normalOffset: hit.normOff,
      uvOffset: hit.uvOff,
      indexOffset: idxMatch ? idxMatch.offset : null,
      indexCount: idxMatch ? idxMatch.count : 0,
      indexStride: 2,
      topology: idxMatch ? idxMatch.topology : 'triangles',
      littleEndian: true,
      axisOrientation: 'yup',
      scale: 1,
    };

    candidates.push({
      label: `${formatHexOffset(hit.off)} · ${hit.count}v · ${hit.stride}B${hit.normOff !== null ? ' N' : ''}${hit.uvOff !== null ? ' UV' : ''}${idxMatch ? ` · ${idxMatch.count}i` : ''}`,
      confidence: Math.min(1, hit.score / 14),
      probe,
    });
    if (candidates.length >= 12) break;
  }

  const notes: string[] = [];
  if (entropy > 7.6) {
    notes.push('High byte entropy — this file may be compressed or packed.');
  }
  if (kind === 'mtb') {
    notes.push('MTB files often hold material/motion/hierarchy tables paired with a matching MDB mesh.');
  }

  const subMeshes: ParsedSubMesh[] = [];
  if (candidates.length > 0) {
    // Expose top detected candidates (up to 6) as inspectable sub-mesh entries
    const activeCandidates = candidates.slice(0, Math.min(6, candidates.length));
    activeCandidates.forEach((cand, i) => {
      const built = buildSubMeshGeometryData(buffer, cand.probe);
      subMeshes.push({
        id: `${name}_cand_${i}_${Math.random().toString(36).slice(2, 7)}`,
        name: `Candidate ${i + 1}`,
        materialSlot: i,
        probe: { ...cand.probe },
        autoProbe: { ...cand.probe },
        vertexCount: built.vertexCount,
        triangleCount: built.triangleCount,
        bounds: built.bounds,
        status: built.warning ? 'warning' : 'probe',
        statusNote: built.warning ?? 'Heuristic match — refine offset, stride, or topology in Probe if needed.',
        isModified: false,
      });
    });
    notes.push(`Found ${candidates.length} candidate float3 vertex region${candidates.length === 1 ? '' : 's'}. Use Probe to refine or Copy Model Hex to share exact headers.`);
  } else {
    // Always provide a single manual probe entry so the user can inspect offsets & copy header hex
    const fallbackStart = Math.min(0x40, Math.max(0, byteLen - 32));
    const fallbackCount = Math.min(256, Math.floor(Math.max(0, byteLen - fallbackStart) / 32));
    const fallbackProbe: MeshProbeParams = {
      vertexOffset: fallbackStart,
      vertexCount: fallbackCount,
      vertexStride: 32,
      positionOffset: 0,
      normalOffset: 12,
      uvOffset: 24,
      indexOffset: null,
      indexCount: 0,
      indexStride: 2,
      topology: 'triangles',
      littleEndian: true,
      axisOrientation: 'yup',
      scale: 1,
    };
    const built = buildSubMeshGeometryData(buffer, fallbackProbe);
    subMeshes.push({
      id: `${name}_probe_0_${Math.random().toString(36).slice(2, 7)}`,
      name: kind === 'mtb' ? 'MTB Data Probe' : 'Mesh Probe',
      materialSlot: 0,
      probe: fallbackProbe,
      autoProbe: { ...fallbackProbe },
      vertexCount: built.vertexCount,
      triangleCount: built.triangleCount,
      bounds: built.bounds,
      status: 'probe',
      statusNote:
        'No confident float3 vertex stream matched automatically. Adjust Probe offsets or click Copy Model Hex to inspect this container.',
      isModified: false,
    });
    notes.push('No confident automatic mesh stream found; opened in manual Probe mode.');
  }

  const slotNames = subMeshes.map((s, i) => `Slot ${i} · ${s.name}`);
  const summary =
    candidates.length > 0
      ? `${kind.toUpperCase()} · ${candidates.length} candidate${candidates.length === 1 ? '' : 's'} · ${formatBytes(byteLen)}`
      : `${kind.toUpperCase()} Probe · ${magicAscii || magicHex} · ${formatBytes(byteLen)}`;

  return {
    id: `mdl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    name,
    stem: getRawStem(name),
    normalizedStem: normalizeAssetStem(name),
    kind,
    byteLength: byteLen,
    buffer,
    subMeshes,
    materialSlotNames: slotNames,
    summary,
    diagnostics: {
      magicHex,
      magicAscii,
      entropy,
      detectedPointers: pointers,
      asciiHints,
      candidates,
      notes,
    },
  };
}

/**
 * Parse Smilebit Xbox MTNB ("Motion Bank") files verified on gn.mtb:
 *   0x00: "MTNB", u32 clipCount, u32 0, u32 0
 *   0x10 + i*0x20: u32 dataOffset, u32 tableOffset, u32 nodeCount, u32 keyCount,
 *                  u32 fps, u32 flags, u32 durationFrames, u32 extra
 */
function parseSmilebitMtnb(name: string, buffer: ArrayBuffer): ModelArchive | null {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  if (buffer.byteLength < 16) return null;
  if (readAscii(bytes, 0, 4) !== 'MTNB') return null;

  const clipCount = view.getUint32(4, true);
  if (clipCount < 1 || clipCount > 512) return null;

  const clips: MotionClipInfo[] = [];
  for (let i = 0; i < clipCount; i++) {
    const off = 0x10 + i * 0x20;
    if (off + 0x20 > buffer.byteLength) break;
    clips.push({
      index: i,
      dataOffset: view.getUint32(off, true),
      tableOffset: view.getUint32(off + 4, true),
      nodeCount: view.getUint32(off + 8, true),
      keyCount: view.getUint32(off + 12, true),
      fps: view.getUint32(off + 16, true),
      flags: view.getUint32(off + 20, true),
      durationFrames: view.getUint32(off + 24, true),
      // +0x1C contains sub-flags / clip ID
    });
  }

  const maxNodes = clips.reduce((m, c) => Math.max(m, c.nodeCount), 0);
  const magicHex = Array.from(bytes.subarray(0, 4))
    .map((b) => b.toString(16).toUpperCase().padStart(2, '0'))
    .join(' ');

  return {
    id: `mdl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    name,
    stem: getRawStem(name),
    normalizedStem: normalizeAssetStem(name),
    kind: 'mtb',
    byteLength: buffer.byteLength,
    buffer,
    subMeshes: [],
    materialSlotNames: [],
    motionClips: clips,
    summary: `MTNB Motion · ${clips.length} clip${clips.length === 1 ? '' : 's'} · ${maxNodes} nodes`,
    diagnostics: {
      magicHex,
      magicAscii: 'MTNB',
      entropy: computeEntropy(bytes),
      detectedPointers: collectHeaderPointers(view, buffer.byteLength),
      asciiHints: ['MTNB'],
      candidates: [],
      notes: [
        `Smilebit MTNB animation bank (${clips.length} motion clip${clips.length === 1 ? '' : 's'}, up to ${maxNodes} skeleton nodes).`,
        'Contains unit quaternion rotation keyframes and frame timestamps — switch to the companion .MDB model to inspect 3D geometry.',
      ],
    },
  };
}

interface GmdbVertexHit {
  offset: number;
  count: number;
  stride: number;
  normOff: number | null;
  uvOff: number | null;
  hasStrictNormals: boolean;
  score: number;
}

function isUnitNormalAt(view: DataView, byteLen: number, ptr: number): boolean {
  if (ptr + 12 > byteLen) return false;
  const nx = view.getFloat32(ptr, true);
  const ny = view.getFloat32(ptr + 4, true);
  const nz = view.getFloat32(ptr + 8, true);
  if (!Number.isFinite(nx) || !Number.isFinite(ny) || !Number.isFinite(nz)) return false;
  const len = Math.hypot(nx, ny, nz);
  return len >= 0.85 && len <= 1.15;
}

function measureGmdbVertexRun(
  view: DataView,
  byteLen: number,
  offset: number,
  stride: number
): GmdbVertexHit | null {
  const maxVerts = Math.min(8192, Math.floor((byteLen - offset) / stride));
  if (maxVerts < 6) return null;

  // Check if the first chunk has strict unit normals at +12 (Smilebit D3D FVF standard)
  let strictNormals = false;
  if (stride >= 24) {
    const check = Math.min(6, maxVerts);
    let unitCount = 0;
    for (let i = 0; i < check; i++) {
      if (isUnitNormalAt(view, byteLen, offset + i * stride + 12)) unitCount++;
    }
    strictNormals = unitCount >= Math.max(4, check - 1);
  }

  // Pick UV offset candidate to validate alongside positions/normals
  const uvCandidates = strictNormals
    ? [24, 28, stride - 8]
    : stride >= 20
    ? [stride - 8, 12]
    : [];
  let chosenUvOff: number | null = null;
  for (const cand of uvCandidates) {
    if (cand < 12 || cand + 8 > stride) continue;
    let uvOk = 0;
    let uvNonZero = 0;
    const checkU = Math.min(8, maxVerts);
    for (let i = 0; i < checkU; i++) {
      const p = offset + i * stride + cand;
      const u = view.getFloat32(p, true);
      const v = view.getFloat32(p + 4, true);
      if (Number.isFinite(u) && Number.isFinite(v) && u >= -16 && u <= 16 && v >= -16 && v <= 16) {
        uvOk++;
        if (Math.abs(u) > 1e-5 || Math.abs(v) > 1e-5) uvNonZero++;
      }
    }
    if (uvOk >= Math.max(4, checkU - 1) && uvNonZero >= 2) {
      chosenUvOff = cand;
      break;
    }
  }

  let valid = 0;
  let lastValid = 0;
  let nonZeroPos = 0;
  let normBadStreak = 0;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;

  for (let i = 0; i < maxVerts; i++) {
    const base = offset + i * stride;
    const x = view.getFloat32(base, true);
    const y = view.getFloat32(base + 4, true);
    const z = view.getFloat32(base + 8, true);
    if (!isPlausibleFloatPos(x, y, z)) break;

    if (strictNormals) {
      if (isUnitNormalAt(view, byteLen, base + 12)) {
        normBadStreak = 0;
      } else {
        // Allow a single degenerate zero normal at a seam, stop on 2+ bad normals
        const nx = view.getFloat32(base + 12, true);
        const ny = view.getFloat32(base + 16, true);
        const nz = view.getFloat32(base + 20, true);
        const isZeroNorm = nx === 0 && ny === 0 && nz === 0;
        if (!isZeroNorm || normBadStreak >= 1) break;
        normBadStreak++;
      }
    }

    if (chosenUvOff !== null) {
      const u = view.getFloat32(base + chosenUvOff, true);
      const v = view.getFloat32(base + chosenUvOff + 4, true);
      if (!Number.isFinite(u) || !Number.isFinite(v) || Math.abs(u) > 32 || Math.abs(v) > 32) {
        break;
      }
    }

    valid++;
    if (normBadStreak === 0) lastValid = valid;
    if (Math.abs(x) + Math.abs(y) + Math.abs(z) > 1e-4) nonZeroPos++;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }

  const count = strictNormals ? lastValid : valid;
  if (count < (strictNormals ? 6 : 16)) return null;
  if (nonZeroPos < count * 0.65) return null;

  const spanX = maxX - minX;
  const spanY = maxY - minY;
  const spanZ = maxZ - minZ;
  const maxSpan = Math.max(spanX, spanY, spanZ);
  if (maxSpan < 0.005 || maxSpan > 15000) return null;

  const spread = (spanX > 0 ? 1 : 0) + (spanY > 0 ? 1 : 0) + (spanZ > 0 ? 1 : 0);
  const attrScore = (strictNormals ? 6.0 : 0) + (chosenUvOff !== null ? 3.5 : 0);
  const strideBonus = stride === 32 ? 1.5 : stride === 36 || stride === 28 ? 0.5 : 0;
  const score = Math.log2(count) + attrScore + strideBonus + spread * 0.5;

  return {
    offset,
    count,
    stride,
    normOff: strictNormals ? 12 : null,
    uvOff: chosenUvOff,
    hasStrictNormals: strictNormals,
    score,
  };
}

function findGmdbIndexBuffer(
  view: DataView,
  byteLen: number,
  vbEnd: number,
  vertexCount: number
): { offset: number; count: number; topology: 'triangles' | 'tristrip'; coverage: number } | null {
  const startAligned = Math.ceil(vbEnd / 2) * 2;
  const maxSearch = Math.min(byteLen - 12, startAligned + 0x1000);
  let best: {
    offset: number;
    count: number;
    topology: 'triangles' | 'tristrip';
    coverage: number;
    score: number;
  } | null = null;

  for (let off = startAligned; off < maxSearch; off += 2) {
    // Only test close offsets at 2-byte alignment, then 4-byte after +0x80
    if (off > startAligned + 0x80 && (off & 3) !== 0) continue;
    const maxRead = Math.min(16384, Math.floor((byteLen - off) / 2));
    let run = 0;
    let zeroStreak = 0;
    const seen = new Set<number>();

    for (let i = 0; i < maxRead; i++) {
      const v = view.getUint16(off + i * 2, true);
      if (v >= vertexCount) break;
      if (v === 0) {
        zeroStreak++;
        if (zeroStreak >= 3 && run >= 6) {
          run -= zeroStreak - 1;
          break;
        }
      } else {
        zeroStreak = 0;
      }
      run++;
      seen.add(v);
    }

    if (run < 6) continue;
    // Check degenerate triangle ratio to distinguish list vs strip
    let listDeg = 0;
    let listTri = 0;
    const sampleLen = Math.min(run, 180);
    for (let i = 0; i + 2 < sampleLen; i += 3) {
      const a = view.getUint16(off + i * 2, true);
      const b = view.getUint16(off + (i + 1) * 2, true);
      const c = view.getUint16(off + (i + 2) * 2, true);
      listTri++;
      if (a === b || b === c || a === c) listDeg++;
    }
    const topology: 'triangles' | 'tristrip' =
      listTri > 0 && listDeg > listTri * 0.25 ? 'tristrip' : 'triangles';
    const trimmedCount = topology === 'triangles' ? Math.floor(run / 3) * 3 : run;
    if (trimmedCount < 3) continue;

    const coverage = seen.size / Math.max(1, vertexCount);
    const gapPenalty = (off - startAligned) * 0.002;
    const score = Math.log2(trimmedCount) + coverage * 4.0 - gapPenalty;
    if (!best || score > best.score) {
      best = { offset: off, count: trimmedCount, topology, coverage, score };
      // Immediate back-to-back VB+IB with high vertex coverage is an exact Smilebit GMDB match
      if (off - startAligned <= 0x20 && coverage >= 0.75 && trimmedCount >= vertexCount) {
        break;
      }
    }
  }

  return best
    ? { offset: best.offset, count: best.count, topology: best.topology, coverage: best.coverage }
    : null;
}

interface GmdbDrawHeader {
  headerOffset: number;
  selfPtr: number;
  vertexOffset: number;
  vertexCount: number;
  fvf: number;
  stride: number;
  ptr2: number;
  count2: number;
  texIdx: number;
  flags: number;
}

interface GmdbNode {
  index: number;
  offset: number;
  meshPtr: number;
  matPtr: number;
  val08: number;
  val0c: number;
  flags: number;
  trailer60: number;
  trailer64: number;
  trailer6c: number;
  parentIndex: number;
  pos: [number, number, number];
  rot: [number, number, number];
  scale: [number, number, number];
  worldMatrix: number[];
}

function makeIdentityMat4(): number[] {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

function multiplyMat4(a: number[], b: number[]): number[] {
  const out = new Array<number>(16).fill(0);
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      out[col * 4 + row] =
        a[0 * 4 + row] * b[col * 4 + 0] +
        a[1 * 4 + row] * b[col * 4 + 1] +
        a[2 * 4 + row] * b[col * 4 + 2] +
        a[3 * 4 + row] * b[col * 4 + 3];
    }
  }
  return out;
}

/**
 * Column-major TRS matrix matching Three.js Matrix4.fromArray().
 * Uses intrinsic XYZ -> Z*Y*X Euler composition (standard D3D/Smilebit node angles in radians).
 */
function composeTrsMat4(
  pos: [number, number, number],
  rot: [number, number, number],
  scale: [number, number, number]
): number[] {
  const [rx, ry, rz] = rot;
  const cx = Math.cos(rx), sx = Math.sin(rx);
  const cy = Math.cos(ry), sy = Math.sin(ry);
  const cz = Math.cos(rz), sz = Math.sin(rz);

  // R = Rz * Ry * Rx
  const r00 = cz * cy;
  const r01 = cz * sy * sx - sz * cx;
  const r02 = cz * sy * cx + sz * sx;

  const r10 = sz * cy;
  const r11 = sz * sy * sx + cz * cx;
  const r12 = sz * sy * cx - cz * sx;

  const r20 = -sy;
  const r21 = cy * sx;
  const r22 = cy * cx;

  const [scx, scy, scz] = scale;
  return [
    r00 * scx, r10 * scx, r20 * scx, 0,
    r01 * scy, r11 * scy, r21 * scy, 0,
    r02 * scz, r12 * scz, r22 * scz, 0,
    pos[0], pos[1], pos[2], 1,
  ];
}

function isValidScaleTriple(x: number, y: number, z: number): boolean {
  return (
    Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z) &&
    Math.abs(x) >= 0.01 && Math.abs(x) <= 100 &&
    Math.abs(y) >= 0.01 && Math.abs(y) <= 100 &&
    Math.abs(z) >= 0.01 && Math.abs(z) <= 100
  );
}

function isValidTrsFloat(v: number, limit: number): boolean {
  return Number.isFinite(v) && Math.abs(v) <= limit;
}

/**
 * Scan GMDB data section for exact 0x20-byte D3D8 FVF draw headers verified on gn.mdb:
 *   +0x00: u32 selfPtr (often == headerOffset)
 *   +0x04: u32 vertexCount
 *   +0x08: u32 fvf (0x0112 = XYZ | NORMAL | TEX1)
 *   +0x0C: u32 vertexStride (0x20 = 32B)
 *   +0x10: u32 ptr2
 *   +0x14: u32 count2
 *   +0x18: u32 texIdx / flags
 *   +0x1C: u32 flags
 * Immediately followed at headerOffset + 0x20 by the vertex buffer.
 */
function findGmdbDrawHeaders(
  view: DataView,
  startOff: number,
  endOff: number
): GmdbDrawHeader[] {
  const results: GmdbDrawHeader[] = [];
  const limit = Math.min(endOff - 0x40, 0x400000);
  for (let off = Math.ceil(startOff / 4) * 4; off <= limit; off += 4) {
    const fvf = view.getUint32(off + 0x08, true);
    const stride = view.getUint32(off + 0x0c, true);
    // Strict D3D8 FVF signature match (0x112 primary; allow common XYZ|NORMAL|TEX* variants)
    const isKnownFvf =
      fvf === 0x0112 ||
      fvf === 0x0152 ||
      fvf === 0x0212 ||
      fvf === 0x0252 ||
      fvf === 0x0012;
    if (!isKnownFvf) continue;
    if (stride < 24 || stride > 64 || (stride & 3) !== 0) continue;

    const vCount = view.getUint32(off + 0x04, true);
    if (vCount < 3 || vCount > 32768) continue;

    const selfPtr = view.getUint32(off, true);
    if (selfPtr < 0x20 || selfPtr >= endOff || (selfPtr & 3) !== 0) continue;

    const vOff = off + 0x20;
    if (vOff + vCount * stride > endOff) continue;

    // Validate first vertex position & unit normal at +12
    const x = view.getFloat32(vOff, true);
    const y = view.getFloat32(vOff + 4, true);
    const z = view.getFloat32(vOff + 8, true);
    if (!isPlausibleFloatPos(x, y, z)) continue;
    if (!isUnitNormalAt(view, endOff, vOff + 12)) continue;

    // For multi-vertex buffers also validate a second vertex normal
    if (vCount >= 3 && !isUnitNormalAt(view, endOff, vOff + stride + 12)) continue;

    results.push({
      headerOffset: off,
      selfPtr,
      vertexOffset: vOff,
      vertexCount: vCount,
      fvf,
      stride,
      ptr2: view.getUint32(off + 0x10, true),
      count2: view.getUint32(off + 0x14, true),
      texIdx: view.getUint32(off + 0x18, true),
      flags: view.getUint32(off + 0x1c, true),
    });

    // Skip past this vertex buffer
    off = Math.floor((vOff + vCount * stride) / 4) * 4 - 4;
  }
  return results;
}

/**
 * Attempt to decode the GMDB node table starting at rootOffset.
 * Verified on gn.mdb (stride 0x80 = 128B):
 *   +0x00: meshPtr  (points 0x20B before the 0x20B D3DFVF draw header)
 *   +0x04: matPtr   (points to D3DMATERIAL8 block)
 *   +0x08: nodeIndex / depth / flags (small integer — NOT a pointer!)
 *   +0x0C: sibling/flags (small integer)
 *   +0x14..+0x1F: bounding sphere (bx, by, bz, br)
 *   +0x20..+0x2B: local position (tx, ty, tz)
 *   +0x30..+0x3B: local rotation (rx, ry, rz)
 *   +0x40..+0x4B: local scale    (sx, sy, sz)
 *   +0x50: extra float (1.0)
 *   +0x60..+0x7F: 0x20B trailer / flags
 */
function detectGmdbNodeTable(
  view: DataView,
  byteLen: number,
  rootOffset: number,
  nodeCount: number,
  tailOffset: number
): { stride: number; nodes: GmdbNode[]; confidence: number } | null {
  if (nodeCount < 1 || nodeCount > 512) return null;
  const maxRegion = tailOffset > rootOffset && tailOffset <= byteLen ? tailOffset : byteLen;
  const candidateStrides = [0x80, 0x60, 0x70, 0x90, 0xa0];

  let best: { stride: number; nodes: GmdbNode[]; score: number; confidence: number } | null = null;

  for (const stride of candidateStrides) {
    // Allow final node to omit its trailing 0x20B block (e.g. 0x0020 + 17*0x80 + 0x60 = 0x0900)
    const minNeeded = rootOffset + (nodeCount - 1) * stride + 0x60;
    if (minNeeded > maxRegion) continue;
    let validScale = 0;
    let validPtr = 0;
    let unitScale = 0;
    let meshHeaderHits = 0;
    const nodes: GmdbNode[] = [];

    for (let i = 0; i < nodeCount; i++) {
      const off = rootOffset + i * stride;
      if (off + 0x54 > maxRegion) break;
      const meshPtr = view.getUint32(off, true);
      const matPtr = view.getUint32(off + 4, true);
      const val08 = view.getUint32(off + 8, true);
      const val0c = view.getUint32(off + 12, true);
      const flags = view.getUint32(off + 16, true);
      const trailer60 = off + 0x64 <= maxRegion ? view.getUint32(off + 0x60, true) : 0;
      const trailer64 = off + 0x68 <= maxRegion ? view.getUint32(off + 0x64, true) : 0;
      const trailer6c = off + 0x70 <= maxRegion ? view.getUint32(off + 0x6c, true) : 0;

      const tx = view.getFloat32(off + 0x20, true);
      const ty = view.getFloat32(off + 0x24, true);
      const tz = view.getFloat32(off + 0x28, true);
      const rx = view.getFloat32(off + 0x30, true);
      const ry = view.getFloat32(off + 0x34, true);
      const rz = view.getFloat32(off + 0x38, true);
      const sx = view.getFloat32(off + 0x40, true);
      const sy = view.getFloat32(off + 0x44, true);
      const sz = view.getFloat32(off + 0x48, true);

      const ptrOk =
        (meshPtr === 0 || (meshPtr >= 0x20 && meshPtr < maxRegion && (meshPtr & 3) === 0)) &&
        (matPtr === 0 || (matPtr >= 0x20 && matPtr < maxRegion && (matPtr & 3) === 0));
      if (ptrOk) validPtr++;

      // Strongest possible proof of exact stride: node.meshPtr + 0x20 points to a D3DFVF 0x0112 header
      if (meshPtr >= 0x20 && meshPtr + 0x30 <= maxRegion && (meshPtr & 3) === 0) {
        const maybeFvf = view.getUint32(meshPtr + 0x20 + 0x08, true);
        const maybeStride = view.getUint32(meshPtr + 0x20 + 0x0c, true);
        if (maybeFvf === 0x0112 && maybeStride === 0x20) meshHeaderHits++;
      }

      if (isValidScaleTriple(sx, sy, sz)) {
        validScale++;
        if (Math.abs(sx - 1) < 0.05 && Math.abs(sy - 1) < 0.05 && Math.abs(sz - 1) < 0.05) {
          unitScale++;
        }
      }

      nodes.push({
        index: i,
        offset: off,
        meshPtr,
        matPtr,
        val08,
        val0c,
        flags,
        trailer60,
        trailer64,
        trailer6c,
        parentIndex: -1,
        pos: [
          isValidTrsFloat(tx, 1000) ? tx : 0,
          isValidTrsFloat(ty, 1000) ? ty : 0,
          isValidTrsFloat(tz, 1000) ? tz : 0,
        ],
        rot: [
          isValidTrsFloat(rx, 20) ? rx : 0,
          isValidTrsFloat(ry, 20) ? ry : 0,
          isValidTrsFloat(rz, 20) ? rz : 0,
        ],
        scale: isValidScaleTriple(sx, sy, sz) ? [sx, sy, sz] : [1, 1, 1],
        worldMatrix: makeIdentityMat4(),
      });
    }

    if (nodes.length === 0) continue;
    const scaleFrac = validScale / nodes.length;
    const ptrFrac = validPtr / nodes.length;
    const unitFrac = unitScale / nodes.length;
    const fvfFrac = meshHeaderHits / nodes.length;
    if (scaleFrac < 0.5 || ptrFrac < 0.6) continue;

    const score = scaleFrac * 4 + ptrFrac * 3 + unitFrac * 2 + fvfFrac * 8;
    const confidence = Math.min(1, scaleFrac * 0.35 + ptrFrac * 0.3 + Math.min(0.35, fvfFrac * 0.55));
    if (!best || score > best.score) {
      best = { stride, nodes, score, confidence };
    }
  }

  if (!best) return null;

  // Depth-first Sega/Smilebit matrix stack:
  //   trailer60 (+0x60) != 0 => node has a child (PUSH / descend into next node)
  //   trailer64 (+0x64) != 0 => node has a sibling (keep current parent / return to it after child subtree)
  //   trailer60 == 0 && trailer64 == 0 => end of branch (POP back to ancestor)
  const stack: { world: number[]; idx: number }[] = [];
  let currentParent = { world: makeIdentityMat4(), idx: -1 };

  for (const n of best.nodes) {
    n.parentIndex = currentParent.idx;
    const local = composeTrsMat4(n.pos, n.rot, n.scale);
    n.worldMatrix = multiplyMat4(currentParent.world, local);

    const hasChild = n.trailer60 !== 0;
    const hasSibling = n.trailer64 !== 0;

    if (hasChild) {
      if (hasSibling) {
        stack.push(currentParent);
      }
      currentParent = { world: n.worldMatrix, idx: n.index };
    } else if (!hasSibling) {
      currentParent = stack.pop() ?? { world: makeIdentityMat4(), idx: -1 };
    }
  }

  return { stride: best.stride, nodes: best.nodes, confidence: best.confidence };
}

/**
 * Parse Smilebit Xbox GMDB model archives verified on gn.mdb:
 *   0x00: "GMDB", u32 rootOffset (0x20), u32 groupCount, u32 nodeCount, u32 tailOffset
 *   Nodes:TRS transforms + pointers to material (D3DMATERIAL8) and mesh draw blocks
 *   Draw headers (0x20B): selfPtr, vCount, fvf (0x0112), stride (0x20), ptr2, cnt2, ...
 *   Vertex buffers: 32B D3D FVF (float3 pos @ +0, unit float3 norm @ +12, float2 uv @ +24)
 *   Followed directly by uint16 triangle-list (or strip) index buffers.
 */
function parseSmilebitGmdb(name: string, buffer: ArrayBuffer): ModelArchive | null {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const byteLen = buffer.byteLength;
  if (byteLen < 0x20) return null;
  if (readAscii(bytes, 0, 4) !== 'GMDB') return null;

  const rootOffset = view.getUint32(0x04, true);
  const groupCount = view.getUint32(0x08, true);
  const nodeCount = view.getUint32(0x0c, true);
  const tailOffset = view.getUint32(0x10, true);
  const scanEnd =
    tailOffset > rootOffset && tailOffset <= byteLen ? tailOffset : byteLen;

  // 1. Try decoding the GMDB node hierarchy for exact transforms & meshPtr ownership
  const nodeTable = detectGmdbNodeTable(view, byteLen, rootOffset, nodeCount, tailOffset);

  // 2. Prefer exact D3D8 FVF draw headers (eliminates false positives & gives exact vOff/vCnt)
  const drawSearchStart = nodeTable
    ? rootOffset + nodeTable.stride * nodeCount
    : Math.max(0x20, rootOffset);
  const fvfHeaders = findGmdbDrawHeaders(view, drawSearchStart, scanEnd);

  interface RawMeshItem {
    vertexOffset: number;
    vertexCount: number;
    stride: number;
    normOff: number | null;
    uvOff: number | null;
    indexOffset: number | null;
    indexCount: number;
    topology: 'triangles' | 'tristrip';
    coverage: number;
    score: number;
    sourceHeaderOffset: number | null;
    worldMatrix?: number[];
    nodeIndex?: number;
  }

  const items: RawMeshItem[] = [];

  if (fvfHeaders.length >= 2) {
    // Filter out tiny root helper triangles (e.g. 0x0960 3-vertex pivot) only if real meshes exist
    const realHeaders = fvfHeaders.filter((h) => h.vertexCount >= 4);
    const activeHeaders = realHeaders.length > 0 ? realHeaders : fvfHeaders;

    for (let i = 0; i < activeHeaders.length; i++) {
      const h = activeHeaders[i];
      const vbEnd = h.vertexOffset + h.vertexCount * h.stride;
      const nextBound =
        i + 1 < activeHeaders.length
          ? Math.min(scanEnd, activeHeaders[i + 1].headerOffset)
          : scanEnd;

      // Exact GMDB index buffer pointer verified on gn.mdb: p2 + 0x20, count = c2
      let idxOffset: number | null = null;
      let idxCount = 0;
      let topology: 'triangles' | 'tristrip' = 'triangles';
      let coverage = 1;

      const exactIbOff = h.ptr2 >= 0x20 ? h.ptr2 + 0x20 : 0;
      if (
        exactIbOff >= vbEnd &&
        h.count2 >= 3 &&
        exactIbOff + h.count2 * 2 <= nextBound
      ) {
        idxOffset = exactIbOff;
        idxCount = h.count2;
        // Detect triangle strip vs list from degenerate ratio
        let listDeg = 0;
        let listTri = 0;
        const sampleLen = Math.min(idxCount, 180);
        for (let k = 0; k + 2 < sampleLen; k += 3) {
          const a = view.getUint16(exactIbOff + k * 2, true);
          const b = view.getUint16(exactIbOff + (k + 1) * 2, true);
          const c = view.getUint16(exactIbOff + (k + 2) * 2, true);
          listTri++;
          if (a === b || b === c || a === c) listDeg++;
        }
        topology = listTri > 0 && listDeg > listTri * 0.25 ? 'tristrip' : 'triangles';
      } else {
        const idx = findGmdbIndexBuffer(view, nextBound, vbEnd, h.vertexCount);
        if (idx) {
          idxOffset = idx.offset;
          idxCount = idx.count;
          topology = idx.topology;
          coverage = idx.coverage;
        }
      }

      // Match node owning this draw header (node.meshPtr == headerOffset - 0x20)
      let matchedNode: GmdbNode | undefined;
      if (nodeTable) {
        matchedNode = nodeTable.nodes.find(
          (n) => n.meshPtr > 0 && h.headerOffset >= n.meshPtr && h.headerOffset - n.meshPtr <= 0x80
        );
      }

      items.push({
        vertexOffset: h.vertexOffset,
        vertexCount: h.vertexCount,
        stride: h.stride,
        normOff: 12,
        uvOff: h.stride >= 32 ? 24 : null,
        indexOffset: idxOffset,
        indexCount: idxCount,
        topology,
        coverage,
        score: 16,
        sourceHeaderOffset: h.headerOffset,
        worldMatrix:
          matchedNode && nodeTable && nodeTable.confidence >= 0.6
            ? matchedNode.worldMatrix
            : undefined,
        nodeIndex: matchedNode?.index,
      });
    }
  } else {
    // Fallback unit-normal stream scan (still prevents shared IB overlap!)
    const strideOrder = [32, 36, 40, 28, 24, 44, 48];
    const rawHits: GmdbVertexHit[] = [];
    const maxScan = Math.min(scanEnd - 96, 0x400000);
    const startScan = Math.max(0x20, Math.min(rootOffset, maxScan));
    for (let off = Math.floor(startScan / 16) * 16; off <= maxScan; off += 16) {
      let bestHit: GmdbVertexHit | null = null;
      for (const stride of strideOrder) {
        const hit = measureGmdbVertexRun(view, scanEnd, off, stride);
        if (hit && (!bestHit || hit.score > bestHit.score)) {
          bestHit = hit;
        }
      }
      if (bestHit && (bestHit.hasStrictNormals || bestHit.score >= 10.0)) {
        rawHits.push(bestHit);
      }
    }

    rawHits.sort((a, b) => b.score - a.score);
    const usedVbRanges: [number, number][] = [];
    const chosenHits: GmdbVertexHit[] = [];
    for (const hit of rawHits) {
      const vbStart = hit.offset;
      const vbEnd = vbStart + hit.count * hit.stride;
      if (usedVbRanges.some(([s, e]) => vbStart < e && vbEnd > s)) continue;
      usedVbRanges.push([vbStart, vbEnd]);
      chosenHits.push(hit);
      if (chosenHits.length >= 64) break;
    }

    chosenHits.sort((a, b) => a.offset - b.offset);
    for (let i = 0; i < chosenHits.length; i++) {
      const hit = chosenHits[i];
      const vbEnd = hit.offset + hit.count * hit.stride;
      const nextBound =
        i + 1 < chosenHits.length ? Math.min(scanEnd, chosenHits[i + 1].offset) : scanEnd;
      const idx = findGmdbIndexBuffer(view, nextBound, vbEnd, hit.count);
      items.push({
        vertexOffset: hit.offset,
        vertexCount: hit.count,
        stride: hit.stride,
        normOff: hit.normOff,
        uvOff: hit.uvOff,
        indexOffset: idx ? idx.offset : null,
        indexCount: idx ? idx.count : 0,
        topology: idx ? idx.topology : 'triangles',
        coverage: idx ? idx.coverage : 0,
        score: hit.score,
        sourceHeaderOffset: null,
      });
    }
  }

  if (items.length === 0) {
    return null;
  }

  const subMeshes: ParsedSubMesh[] = [];
  const candidates: DetectedMeshCandidate[] = [];
  const slotNames: string[] = [];

  items.forEach((it, i) => {
    const probe: MeshProbeParams = {
      vertexOffset: it.vertexOffset,
      vertexCount: it.vertexCount,
      vertexStride: it.stride,
      positionOffset: 0,
      normalOffset: it.normOff,
      uvOffset: it.uvOff,
      indexOffset: it.indexOffset,
      indexCount: it.indexCount,
      indexStride: 2,
      topology: it.topology,
      littleEndian: true,
      axisOrientation: 'yup',
      scale: 1,
    };
    const built = buildSubMeshGeometryData(buffer, probe);
    const label = it.nodeIndex !== undefined ? `Node ${it.nodeIndex}` : `Mesh ${i + 1}`;
    subMeshes.push({
      id: `${name}_gmdb_${i}_${Math.random().toString(36).slice(2, 7)}`,
      name: label,
      materialSlot: i,
      probe: { ...probe },
      autoProbe: { ...probe },
      vertexCount: built.vertexCount,
      triangleCount: built.triangleCount,
      bounds: built.bounds,
      status: built.warning ? 'warning' : 'ok',
      statusNote:
        built.warning ??
        `GMDB ${it.stride}B FVF @ ${formatHexOffset(it.vertexOffset)}${it.sourceHeaderOffset !== null ? ` (hdr ${formatHexOffset(it.sourceHeaderOffset)})` : ''}${it.worldMatrix ? ' · node xform' : ''}`,
      isModified: false,
      worldMatrix: it.worldMatrix,
    });
    slotNames.push(`Slot ${i} · ${label}`);
    candidates.push({
      label: `${formatHexOffset(it.vertexOffset)} · ${it.vertexCount}v · ${it.stride}B${it.normOff !== null ? ' N' : ''}${it.uvOff !== null ? ' UV' : ''}${it.indexOffset !== null ? ` · ${it.indexCount}i (${Math.round(it.coverage * 100)}% cov)` : ''}`,
      confidence: Math.min(1, it.score / 16),
      probe: { ...probe },
    });
  });

  const totalTris = subMeshes.reduce((s, m) => s + m.triangleCount, 0);
  const transformedCount = items.filter((it) => it.worldMatrix).length;
  const magicHex = Array.from(bytes.subarray(0, 4))
    .map((b) => b.toString(16).toUpperCase().padStart(2, '0'))
    .join(' ');

  return {
    id: `mdl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    name,
    stem: getRawStem(name),
    normalizedStem: normalizeAssetStem(name),
    kind: 'mdb',
    byteLength: byteLen,
    buffer,
    subMeshes,
    materialSlotNames: slotNames,
    summary: `GMDB · ${subMeshes.length} mesh${subMeshes.length === 1 ? '' : 'es'} · ${totalTris.toLocaleString()} tris`,
    diagnostics: {
      magicHex,
      magicAscii: 'GMDB',
      entropy: computeEntropy(bytes),
      detectedPointers: collectHeaderPointers(view, byteLen),
      asciiHints: extractAsciiHints(bytes, Math.min(byteLen, 0x1000)),
      candidates,
      notes: [
        `Smilebit GMDB: root=${formatHexOffset(rootOffset)}, groups=${groupCount}, nodes=${nodeCount}, tail=${formatHexOffset(tailOffset)}${nodeTable ? ` (node stride ${formatHexOffset(nodeTable.stride)}, conf ${Math.round(nodeTable.confidence * 100)}%)` : ''}.`,
        `Extracted ${subMeshes.length} mesh${subMeshes.length === 1 ? '' : 'es'} (${totalTris.toLocaleString()} tris${fvfHeaders.length >= 2 ? ' via D3DFVF draw headers' : ''}${transformedCount > 0 ? `, ${transformedCount} node transforms applied` : ''}).`,
      ],
    },
  };
}

export async function parseModelArchive(
  name: string,
  buffer: ArrayBuffer,
  isSample = false
): Promise<ModelArchive> {
  const ext = getFileExtension(name);
  if (ext === 'obj') {
    return parseObjArchive(name, buffer);
  }
  const gvmd = parseStructuredGvmd(name, buffer, isSample);
  if (gvmd) return gvmd;
  const mtnb = parseSmilebitMtnb(name, buffer);
  if (mtnb) return mtnb;
  const gmdb = parseSmilebitGmdb(name, buffer);
  if (gmdb) return gmdb;
  const kind: ModelFileKind = ext === 'mtb' ? 'mtb' : 'mdb';
  return scanSmilebitBinaryModel(name, kind, buffer);
}

function dumpHexLines(bytes: Uint8Array, start: number, len: number, padDigits = 6): string[] {
  const lines: string[] = [];
  const end = Math.min(bytes.length, start + len);
  for (let r = start; r < end; r += 16) {
    const slice = bytes.subarray(r, Math.min(r + 16, end));
    const hex = Array.from(slice)
      .map((b) => b.toString(16).toUpperCase().padStart(2, '0'))
      .join(' ');
    const asc = Array.from(slice)
      .map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : '.'))
      .join('');
    lines.push(`${r.toString(16).toUpperCase().padStart(padDigits, '0')}: ${hex.padEnd(47, ' ')}  ${asc}`);
  }
  return lines;
}

/**
 * Format rich header + candidate + active vertex/index hex diagnostic for clipboard copy,
 * mirroring the TXRB Copy Header Hex workflow.
 */
export function formatModelDiagnosticHex(
  model: ModelArchive,
  activeSubMesh: ParsedSubMesh | null,
  companionName?: string | null,
  linkedArchiveNames: string[] = []
): string {
  const bytes = new Uint8Array(model.buffer);
  const lines: string[] = [];
  lines.push(`File: ${model.name} (${model.byteLength} bytes / ${formatHexOffset(model.byteLength)})`);
  lines.push(
    `Kind: ${model.kind.toUpperCase()} | Magic: "${model.diagnostics.magicAscii}" (${model.diagnostics.magicHex}) | Entropy: ${model.diagnostics.entropy.toFixed(2)}`
  );
  if (companionName) lines.push(`Companion: ${companionName}`);
  if (linkedArchiveNames.length > 0) {
    lines.push(`Linked TXB: ${linkedArchiveNames.join(', ')}`);
  }
  if (model.diagnostics.detectedPointers.length > 0) {
    lines.push(
      `Pointers: ${model.diagnostics.detectedPointers
        .slice(0, 12)
        .map((p) => formatHexOffset(p))
        .join(', ')}`
    );
  }
  if (model.diagnostics.asciiHints.length > 0) {
    lines.push(`ASCII: ${model.diagnostics.asciiHints.slice(0, 10).join(', ')}`);
  }
  lines.push('Header @ 0x0000:');
  lines.push(...dumpHexLines(bytes, 0, 128, 4));

  // For GMDB files, include decoded node table, raw node/material hex, and D3DFVF draw headers
  if (model.diagnostics.magicAscii === 'GMDB' && bytes.length >= 0x28) {
    const view = new DataView(model.buffer);
    const rootOff = view.getUint32(0x04, true);
    const groupCnt = view.getUint32(0x08, true);
    const nodeCnt = view.getUint32(0x0c, true);
    const tailOff = view.getUint32(0x10, true);
    const scanEnd = tailOff > rootOff && tailOff <= bytes.length ? tailOff : bytes.length;
    lines.push(
      `GMDB Header: root=${formatHexOffset(rootOff)}, groups=${groupCnt}, nodes=${nodeCnt}, tail=${formatHexOffset(tailOff)}`
    );
    const nt = detectGmdbNodeTable(view, bytes.length, rootOff, nodeCnt, tailOff);
    if (nt) {
      lines.push(`Node Table: stride=${formatHexOffset(nt.stride)}, conf=${Math.round(nt.confidence * 100)}%`);
      for (const n of nt.nodes) {
        const pre0 =
          n.meshPtr >= 0x20 && n.meshPtr + 0x08 <= bytes.length
            ? `m0=0x${view.getUint32(n.meshPtr, true).toString(16).toUpperCase()},m4=0x${view.getUint32(n.meshPtr + 4, true).toString(16).toUpperCase()}`
            : 'm=-';
        const wp = [n.worldMatrix[12], n.worldMatrix[13], n.worldMatrix[14]]
          .map((v) => v.toFixed(2))
          .join(',');
        lines.push(
          `  N${n.index}: p=${n.parentIndex} t60=${formatHexOffset(n.trailer60)} t64=${formatHexOffset(n.trailer64)} ${pre0} pos=(${n.pos.map((v) => v.toFixed(2)).join(',')}) w=(${wp})`
        );
      }
    } else if (rootOff + 0x80 <= bytes.length) {
      lines.push(`Post-Node0 Raw @ ${formatHexOffset(rootOff + 0x60)}:`);
      lines.push(...dumpHexLines(bytes, rootOff + 0x60, 128, 6));
    }
    const fvfH = findGmdbDrawHeaders(view, nt ? rootOff + nt.stride * nodeCnt : rootOff, scanEnd);
    if (fvfH.length > 0) {
      if (fvfH[1] && fvfH[1].ptr2 >= 0x20 && fvfH[1].ptr2 + 0x20 <= bytes.length) {
        lines.push(`Mesh1 IB Header @ ${formatHexOffset(fvfH[1].ptr2)}:`);
        lines.push(...dumpHexLines(bytes, fvfH[1].ptr2, 32, 6));
      }
      lines.push(`FVF Draw Headers (${fvfH.length}):`);
      for (const h of fvfH.slice(0, 18)) {
        lines.push(
          `  hdr=${formatHexOffset(h.headerOffset)} v=${h.vertexCount} p2=${formatHexOffset(h.ptr2)} c2=${h.count2} tex=${h.texIdx} flg=${h.flags}`
        );
      }
    }
    if (model.subMeshes.length > 0) {
      lines.push(`Detected Meshes (${model.subMeshes.length}):`);
      for (const sm of model.subMeshes.slice(0, 24)) {
        const sp = sm.probe;
        const vbEnd = sp.vertexOffset + sp.vertexCount * sp.vertexStride;
        const bStr = sm.bounds
          ? ` sz=(${sm.bounds.size.map((v) => v.toFixed(1)).join(',')}) c=(${sm.bounds.center.map((v) => v.toFixed(1)).join(',')})`
          : '';
        lines.push(
          `  ${sm.name}: v=${formatHexOffset(sp.vertexOffset)}..${formatHexOffset(vbEnd)} (${sp.vertexCount}v) i=${sp.indexOffset !== null ? formatHexOffset(sp.indexOffset) : 'none'} (${sm.triangleCount}t)${sm.worldMatrix ? ' [X]' : ''}${bStr}`
        );
      }
    }
  }

  if (activeSubMesh) {
    const p = activeSubMesh.probe;
    lines.push(
      `Selected: ${activeSubMesh.name} (${activeSubMesh.vertexCount}v, ${activeSubMesh.triangleCount}t, slot=${activeSubMesh.materialSlot})`
    );
    lines.push(
      `Probe: vOff=${formatHexOffset(p.vertexOffset)}, vCnt=${p.vertexCount}, stride=${p.vertexStride}, normOff=${p.normalOffset ?? 'none'}, uvOff=${p.uvOffset ?? 'none'}, iOff=${p.indexOffset !== null ? formatHexOffset(p.indexOffset) : 'none'}, iCnt=${p.indexCount}, topo=${p.topology}, endian=${p.littleEndian ? 'LE' : 'BE'}, axis=${p.axisOrientation}`
    );
    if (p.vertexOffset > 0x40 && p.vertexOffset < bytes.length) {
      lines.push(`Vertices @ ${formatHexOffset(p.vertexOffset)}:`);
      lines.push(...dumpHexLines(bytes, p.vertexOffset, 64, 6));
    }
    if (p.indexOffset !== null && p.indexOffset < bytes.length) {
      lines.push(`Indices @ ${formatHexOffset(p.indexOffset)}:`);
      lines.push(...dumpHexLines(bytes, p.indexOffset, 48, 6));
    }
  }

  return lines.join('\n');
}

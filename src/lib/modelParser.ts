import {
  AxisOrientation,
  BuiltGeometryData,
  DetectedMeshCandidate,
  MeshProbeParams,
  ModelArchive,
  ModelDiagnostics,
  ModelFileKind,
  MotionClipData,
  MotionClipInfo,
  MotionTrack,
  ParsedSubMesh,
  QuatOrder,
  SkeletonNodeInfo,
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
  return ext === 'mdb' || ext === 'mtb' || ext === 'mdp' || ext === 'obj';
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
      // Preserve strip-restart sentinel (0xFFFF / 0xFFFFFFFF) instead of snapping to vertex 0
      if (
        probe.topology === 'tristrip' &&
        ((idxStride === 2 && idx === 0xffff) || (idxStride === 4 && idx === 0xffffffff))
      ) {
        rawIdx.push(-1);
      } else if (idx >= vertexCount) {
        oobIndices++;
        rawIdx.push(probe.topology === 'tristrip' ? -1 : 0);
      } else {
        rawIdx.push(idx);
      }
    }

    const triList: number[] = [];
    if (probe.topology === 'tristrip') {
      let stripPos = 0;
      for (let i = 0; i + 2 < rawIdx.length; i++) {
        const a = rawIdx[i];
        const b = rawIdx[i + 1];
        const c = rawIdx[i + 2];
        if (a < 0 || b < 0 || c < 0) {
          stripPos = 0;
          continue;
        }
        if (a !== b && b !== c && a !== c) {
          if ((stripPos & 1) === 0) triList.push(a, b, c);
          else triList.push(b, a, c);
        }
        stripPos++;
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
  // Only reject true denormal/garbage values — allow near-zero coordinates (e.g. X=0 symmetry seams)
  if (ax > 0 && ax < 1e-20) return false;
  if (ay > 0 && ay < 1e-20) return false;
  if (az > 0 && az < 1e-20) return false;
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

function measureUnitQuatRatio(
  view: DataView,
  byteLen: number,
  startOff: number,
  count: number
): { ratio: number; meanAbs0: number; meanAbs3: number; validCount: number } {
  let valid = 0;
  let checked = 0;
  let sumAbs0 = 0;
  let sumAbs3 = 0;
  const maxCheck = Math.min(count, Math.floor((byteLen - startOff) / 16));
  for (let i = 0; i < maxCheck; i++) {
    const p = startOff + i * 16;
    if (p + 16 > byteLen) break;
    const a = view.getFloat32(p, true);
    const b = view.getFloat32(p + 4, true);
    const c = view.getFloat32(p + 8, true);
    const d = view.getFloat32(p + 12, true);
    checked++;
    if (
      !Number.isFinite(a) ||
      !Number.isFinite(b) ||
      !Number.isFinite(c) ||
      !Number.isFinite(d)
    ) {
      continue;
    }
    const len2 = a * a + b * b + c * c + d * d;
    if (len2 >= 0.84 && len2 <= 1.18) {
      valid++;
      sumAbs0 += Math.abs(a);
      sumAbs3 += Math.abs(d);
    }
  }
  return {
    ratio: checked > 0 ? valid / checked : 0,
    meanAbs0: valid > 0 ? sumAbs0 / valid : 0,
    meanAbs3: valid > 0 ? sumAbs3 / valid : 0,
    validCount: valid,
  };
}

function decodeMtnbClipData(
  view: DataView,
  byteLen: number,
  clip: MotionClipInfo,
  offsetBase: 0 | 16
): MotionClipData {
  const dataOff = clip.dataOffset + offsetBase;
  const tableOff = clip.tableOffset + offsetBase;
  const spanBytes = tableOff > dataOff && tableOff <= byteLen ? tableOff - dataOff : 0;
  const maxEntriesFromSpan = Math.floor(spanBytes / 16);
  const declaredCount = clip.durationFrames > 0 ? clip.durationFrames : maxEntriesFromSpan;
  const entryCount =
    maxEntriesFromSpan > 0
      ? Math.min(declaredCount, maxEntriesFromSpan)
      : Math.min(declaredCount, Math.floor(Math.max(0, byteLen - dataOff) / 16));

  if (dataOff >= byteLen || entryCount < 1) {
    return {
      resolvedDataOffset: dataOff,
      resolvedTableOffset: tableOff,
      offsetBase,
      detectedQuatOrder: 'wxyz',
      quatValidRatio: 0,
      layoutKind: 'raw_unverified',
      totalFrames: Math.max(1, clip.durationFrames || 1),
      tracks: [],
      note: 'Clip data offset is out of range or empty.',
    };
  }

  const stats = measureUnitQuatRatio(view, byteLen, dataOff, entryCount);
  const detectedQuatOrder: 'wxyz' | 'xyzw' =
    stats.meanAbs0 > stats.meanAbs3 + 0.12 ? 'wxyz' : 'xyzw';

  // Read uint16 timestamp/index table if inside file bounds
  const u16Count = Math.min(
    entryCount,
    tableOff < byteLen ? Math.floor((byteLen - tableOff) / 2) : 0
  );
  const rawTimes = new Uint16Array(u16Count);
  let maxTime = 0;
  let resets = 0;
  let hugeJumps = 0;
  for (let i = 0; i < u16Count; i++) {
    const t = view.getUint16(tableOff + i * 2, true);
    rawTimes[i] = t;
    if (t > maxTime) maxTime = t;
    if (i > 0) {
      if (t <= rawTimes[i - 1]) resets++;
      else if (t - rawTimes[i - 1] > 1000) hugeJumps++;
    }
  }

  // Case 1: High unit-quaternion ratio and clean uint16 timestamp runs split per node
  const hasUsableRuns =
    stats.ratio >= 0.45 &&
    u16Count === entryCount &&
    maxTime > 0 &&
    maxTime <= 2000 &&
    hugeJumps === 0 &&
    resets >= 0;

  if (hasUsableRuns) {
    const runs: { start: number; end: number }[] = [];
    let runStart = 0;
    for (let i = 1; i < u16Count; i++) {
      if (rawTimes[i] <= rawTimes[i - 1]) {
        runs.push({ start: runStart, end: i });
        runStart = i;
      }
    }
    runs.push({ start: runStart, end: u16Count });

    const tracks: MotionTrack[] = [];
    let clipMaxFrame = 1;
    const nodeLimit = Math.max(1, clip.nodeCount || runs.length);

    runs.forEach((run, rIdx) => {
      const len = run.end - run.start;
      if (len < 1) return;
      const times = new Float32Array(len);
      const rawQuats = new Float32Array(len * 4);
      let validInTrack = 0;

      for (let k = 0; k < len; k++) {
        const srcIdx = run.start + k;
        const t = rawTimes[srcIdx];
        times[k] = t;
        if (t > clipMaxFrame) clipMaxFrame = t;
        const p = dataOff + srcIdx * 16;
        const a = view.getFloat32(p, true);
        const b = view.getFloat32(p + 4, true);
        const c = view.getFloat32(p + 8, true);
        const d = view.getFloat32(p + 12, true);
        if (Number.isFinite(a) && Number.isFinite(b) && Number.isFinite(c) && Number.isFinite(d)) {
          const len2 = a * a + b * b + c * c + d * d;
          if (len2 >= 0.8 && len2 <= 1.25) {
            const inv = 1 / Math.sqrt(len2);
            rawQuats[k * 4] = a * inv;
            rawQuats[k * 4 + 1] = b * inv;
            rawQuats[k * 4 + 2] = c * inv;
            rawQuats[k * 4 + 3] = d * inv;
            validInTrack++;
            continue;
          }
        }
        // Fallback identity in detected order
        if (detectedQuatOrder === 'wxyz') {
          rawQuats[k * 4] = 1;
          rawQuats[k * 4 + 1] = 0;
          rawQuats[k * 4 + 2] = 0;
          rawQuats[k * 4 + 3] = 0;
        } else {
          rawQuats[k * 4] = 0;
          rawQuats[k * 4 + 1] = 0;
          rawQuats[k * 4 + 2] = 0;
          rawQuats[k * 4 + 3] = 1;
        }
      }

      if (validInTrack > 0) {
        tracks.push({
          nodeIndex: rIdx % nodeLimit,
          times,
          rawQuats,
        });
      }
    });

    if (tracks.length > 0) {
      return {
        resolvedDataOffset: dataOff,
        resolvedTableOffset: tableOff,
        offsetBase,
        detectedQuatOrder,
        quatValidRatio: stats.ratio,
        layoutKind: 'quat_runs',
        totalFrames: Math.max(1, clipMaxFrame),
        tracks,
        note: `Decoded ${tracks.length} track${tracks.length === 1 ? '' : 's'} (${entryCount} keys, ${Math.round(stats.ratio * 100)}% unit quats, ${detectedQuatOrder.toUpperCase()}).`,
      };
    }
  }

  // Case 2: Valid unit quaternions but table didn't split cleanly into timestamp runs
  if (stats.ratio >= 0.45 && entryCount >= Math.max(1, clip.nodeCount)) {
    const nodeCnt = Math.max(1, clip.nodeCount);
    const framesPerNode = Math.max(1, Math.floor(entryCount / nodeCnt));
    const tracks: MotionTrack[] = [];
    for (let n = 0; n < nodeCnt; n++) {
      const times = new Float32Array(framesPerNode);
      const rawQuats = new Float32Array(framesPerNode * 4);
      let validInTrack = 0;
      for (let f = 0; f < framesPerNode; f++) {
        times[f] = f;
        const p = dataOff + (n * framesPerNode + f) * 16;
        const a = view.getFloat32(p, true);
        const b = view.getFloat32(p + 4, true);
        const c = view.getFloat32(p + 8, true);
        const d = view.getFloat32(p + 12, true);
        const len2 = a * a + b * b + c * c + d * d;
        if (Number.isFinite(len2) && len2 >= 0.8 && len2 <= 1.25) {
          const inv = 1 / Math.sqrt(len2);
          rawQuats[f * 4] = a * inv;
          rawQuats[f * 4 + 1] = b * inv;
          rawQuats[f * 4 + 2] = c * inv;
          rawQuats[f * 4 + 3] = d * inv;
          validInTrack++;
        } else if (detectedQuatOrder === 'wxyz') {
          rawQuats[f * 4] = 1;
        } else {
          rawQuats[f * 4 + 3] = 1;
        }
      }
      if (validInTrack > 0) {
        tracks.push({ nodeIndex: n, times, rawQuats });
      }
    }
    return {
      resolvedDataOffset: dataOff,
      resolvedTableOffset: tableOff,
      offsetBase,
      detectedQuatOrder,
      quatValidRatio: stats.ratio,
      layoutKind: 'quat_flat',
      totalFrames: Math.max(1, framesPerNode - 1),
      tracks,
      note: `Flat quaternion stream (${Math.round(stats.ratio * 100)}% unit quats, ${framesPerNode} keys/node, ${detectedQuatOrder.toUpperCase()}). Copy MTB Hex to refine track mapping.`,
    };
  }

  return {
    resolvedDataOffset: dataOff,
    resolvedTableOffset: tableOff,
    offsetBase,
    detectedQuatOrder,
    quatValidRatio: stats.ratio,
    layoutKind: 'raw_unverified',
    totalFrames: Math.max(1, clip.durationFrames || 1),
    tracks: [],
    note: `Track layout not automatically matched (${Math.round(stats.ratio * 100)}% unit quats at ${formatHexOffset(dataOff)}). Click Copy MTB Hex to inspect exact track headers.`,
  };
}

/**
 * Sample a normalized quaternion (x, y, z, w) from a MotionTrack at a given frame time.
 * Writes directly into `outXYZW` to avoid per-frame allocations.
 */
export function sampleMotionTrackQuat(
  track: MotionTrack,
  frame: number,
  order: 'wxyz' | 'xyzw',
  outXYZW: [number, number, number, number]
): void {
  const times = track.times;
  const q = track.rawQuats;
  const n = times.length;
  if (n === 0) {
    outXYZW[0] = 0;
    outXYZW[1] = 0;
    outXYZW[2] = 0;
    outXYZW[3] = 1;
    return;
  }

  let i0 = 0;
  let i1 = 0;
  let alpha = 0;
  if (frame <= times[0] || n === 1) {
    i0 = 0;
    i1 = 0;
  } else if (frame >= times[n - 1]) {
    i0 = n - 1;
    i1 = n - 1;
  } else {
    let lo = 0;
    let hi = n - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (times[mid] <= frame) lo = mid;
      else hi = mid;
    }
    i0 = lo;
    i1 = hi;
    const span = times[i1] - times[i0];
    alpha = span > 1e-5 ? (frame - times[i0]) / span : 0;
  }

  const read = (idx: number, dst: [number, number, number, number]) => {
    const o = idx * 4;
    if (order === 'wxyz') {
      dst[0] = q[o + 1];
      dst[1] = q[o + 2];
      dst[2] = q[o + 3];
      dst[3] = q[o];
    } else {
      dst[0] = q[o];
      dst[1] = q[o + 1];
      dst[2] = q[o + 2];
      dst[3] = q[o + 3];
    }
  };

  if (i0 === i1 || alpha <= 0) {
    read(i0, outXYZW);
    return;
  }

  const a: [number, number, number, number] = [0, 0, 0, 1];
  const b: [number, number, number, number] = [0, 0, 0, 1];
  read(i0, a);
  read(i1, b);

  // Shortest-arc dot product flip + nlerp (fast, smooth for small frame deltas)
  let dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
  const sign = dot < 0 ? -1 : 1;
  if (dot < 0) dot = -dot;

  let x: number;
  let y: number;
  let z: number;
  let w: number;
  if (dot > 0.9995) {
    x = a[0] + (b[0] * sign - a[0]) * alpha;
    y = a[1] + (b[1] * sign - a[1]) * alpha;
    z = a[2] + (b[2] * sign - a[2]) * alpha;
    w = a[3] + (b[3] * sign - a[3]) * alpha;
  } else {
    const theta0 = Math.acos(Math.min(1, dot));
    const sinTheta0 = Math.sin(theta0);
    const theta = theta0 * alpha;
    const s0 = Math.sin(theta0 - theta) / sinTheta0;
    const s1 = (Math.sin(theta) / sinTheta0) * sign;
    x = a[0] * s0 + b[0] * s1;
    y = a[1] * s0 + b[1] * s1;
    z = a[2] * s0 + b[2] * s1;
    w = a[3] * s0 + b[3] * s1;
  }

  const inv = 1 / (Math.hypot(x, y, z, w) || 1);
  outXYZW[0] = x * inv;
  outXYZW[1] = y * inv;
  outXYZW[2] = z * inv;
  outXYZW[3] = w * inv;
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
      extra: view.getUint32(off + 28, true),
    });
  }

  // Auto-detect whether clip offsets are relative to 0x00 or 0x10 (past MTNB header)
  const testClips = clips.slice(0, Math.min(3, clips.length));
  let score0 = 0;
  let score16 = 0;
  for (const tc of testClips) {
    const r0 = measureUnitQuatRatio(view, buffer.byteLength, tc.dataOffset, Math.min(32, tc.durationFrames || 32));
    const r16 = measureUnitQuatRatio(view, buffer.byteLength, tc.dataOffset + 0x10, Math.min(32, tc.durationFrames || 32));
    score0 += r0.ratio;
    score16 += r16.ratio;
  }
  const offsetBase: 0 | 16 =
    score16 > score0 + 0.08 ||
    (clips.length > 0 && clips[0].dataOffset === clipCount * 0x20 && score16 >= score0)
      ? 16
      : 0;

  let decodedClipCount = 0;
  for (const clip of clips) {
    clip.decoded = decodeMtnbClipData(view, buffer.byteLength, clip, offsetBase);
    if (clip.decoded.tracks.length > 0) decodedClipCount++;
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
        `Smilebit MTNB animation bank (${clips.length} motion clip${clips.length === 1 ? '' : 's'}, up to ${maxNodes} skeleton nodes, offset base +${formatHexOffset(offsetBase)}).`,
        decodedClipCount > 0
          ? `Decoded keyframe tracks for ${decodedClipCount}/${clips.length} clip${clips.length === 1 ? '' : 's'}. Open the companion .MDB and switch to the Anim tab to play them on a loop.`
          : 'Open the companion .MDB model and use Copy MTB Hex inside the Anim tab to refine track layout.',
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
    let lastValidRun = 0;
    let zeroStreak = 0;
    let restartCount = 0;
    const seen = new Set<number>();

    for (let i = 0; i < maxRead; i++) {
      const v = view.getUint16(off + i * 2, true);
      if (v === 0xffff) {
        // Preserve Xbox D3D8 strip-restart sentinel instead of truncating the index buffer
        if (run === 0) break;
        restartCount++;
        zeroStreak = 0;
        run++;
        continue;
      }
      if (v >= vertexCount) break;
      if (v === 0) {
        zeroStreak++;
        if (zeroStreak >= 4 && run >= 6) {
          run -= zeroStreak - 1;
          break;
        }
      } else {
        zeroStreak = 0;
      }
      run++;
      lastValidRun = run;
      seen.add(v);
    }
    run = lastValidRun;

    if (run < 6) continue;
    // Detect triangle strip vs list:
    //  - explicit 0xFFFF strip-restart sentinel
    //  - non-multiple of 3 index count
    //  - adjacent duplicate stitch indices (e.g. ..., 15, 15, 16, 16, ...)
    //  - degenerate triangle ratio >= 20%
    let listDeg = 0;
    let listTri = 0;
    let adjDup = 0;
    const sampleLen = Math.min(run, 180);
    for (let i = 0; i + 2 < sampleLen; i += 3) {
      const a = view.getUint16(off + i * 2, true);
      const b = view.getUint16(off + (i + 1) * 2, true);
      const c = view.getUint16(off + (i + 2) * 2, true);
      listTri++;
      if (a === 0xffff || b === 0xffff || c === 0xffff || a === b || b === c || a === c) listDeg++;
    }
    for (let i = 1; i < sampleLen; i++) {
      const cur = view.getUint16(off + i * 2, true);
      const prv = view.getUint16(off + (i - 1) * 2, true);
      if (cur !== 0xffff && cur === prv) {
        adjDup++;
      }
    }
    const topology: 'triangles' | 'tristrip' =
      restartCount > 0 || run % 3 !== 0 || adjDup >= 1 || (listTri > 0 && listDeg > listTri * 0.2)
        ? 'tristrip'
        : 'triangles';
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

interface D3dFvfLayout {
  valid: boolean;
  normOff: number | null;
  diffuseOff: number | null;
  uvOff: number | null;
  expectedStride: number;
}

/**
 * Decode standard Direct3D 8 (original Xbox) FVF bitmask into exact byte offsets.
 * Supports rigid XYZ (0x0002) and skinned/blended XYZB1..XYZB5 (0x0006..0x000E),
 * optional LASTBETA_UBYTE4 (0x1000), NORMAL (0x0010), PSIZE (0x0020),
 * DIFFUSE (0x0040), SPECULAR (0x0080), and TEX1..TEX4 (0x0100..0x0400).
 *   0x0112 (32B): XYZ(0) + NORMAL(12) + TEX1(24)               [gn.mdb / ev_kelly_lev3.mdb]
 *   0x0152 (36B): XYZ(0) + NORMAL(12) + DIFFUSE(24) + TEX1(28) [ac2.mdb]
 *   0x0116..0x011E (36..52B): XYZB1..5 + NORMAL + TEX1         [skinned character limbs]
 */
function decodeD3dFvfLayout(fvf: number): D3dFvfLayout {
  const posMask = fvf & 0x000e;
  // Allow XYZ (0x0002) and XYZB1..XYZB5 (0x0006..0x000E); reject XYZRHW (0x0004) or unknown bits
  let blendFloats = 0;
  if (posMask === 0x0002) {
    blendFloats = 0;
  } else if (posMask === 0x0006) {
    blendFloats = 1;
  } else if (posMask === 0x0008) {
    blendFloats = 2;
  } else if (posMask === 0x000a) {
    blendFloats = 3;
  } else if (posMask === 0x000c) {
    blendFloats = 4;
  } else if (posMask === 0x000e) {
    blendFloats = 5;
  } else {
    return { valid: false, normOff: null, diffuseOff: null, uvOff: null, expectedStride: 0 };
  }
  if ((fvf & ~0x1ffe) !== 0) {
    return { valid: false, normOff: null, diffuseOff: null, uvOff: null, expectedStride: 0 };
  }
  let cursor = 12 + blendFloats * 4;
  let normOff: number | null = null;
  let diffuseOff: number | null = null;
  let uvOff: number | null = null;

  if (fvf & 0x0010) {
    normOff = cursor;
    cursor += 12;
  }
  if (fvf & 0x0020) {
    // D3DFVF_PSIZE
    cursor += 4;
  }
  if (fvf & 0x0040) {
    diffuseOff = cursor;
    cursor += 4;
  }
  if (fvf & 0x0080) {
    // D3DFVF_SPECULAR
    cursor += 4;
  }
  const texCount = (fvf >> 8) & 0x0f;
  if (texCount > 4) {
    return { valid: false, normOff: null, diffuseOff: null, uvOff: null, expectedStride: 0 };
  }
  if (texCount >= 1) {
    uvOff = cursor;
    cursor += texCount * 8;
  }
  return { valid: true, normOff, diffuseOff, uvOff, expectedStride: cursor };
}

/**
 * Scan GMDB/MDLB data section for exact 0x20-byte D3D8 FVF draw headers:
 *   +0x00: u32 selfPtr (often == headerOffset)
 *   +0x04: u32 vertexCount
 *   +0x08: u32 fvf (0x0112, 0x0152, XYZB1..5 skinned variants, etc.)
 *   +0x0C: u32 vertexStride (must match decoded FVF layout exactly)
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
    const layout = decodeD3dFvfLayout(fvf);
    if (!layout.valid || layout.expectedStride !== stride) continue;
    if (layout.normOff === null && layout.diffuseOff === null && layout.uvOff === null) continue;
    if (stride < 20 || stride > 80 || (stride & 3) !== 0) continue;

    const vCount = view.getUint32(off + 0x04, true);
    if (vCount < 3 || vCount > 32768) continue;

    const selfPtr = view.getUint32(off, true);
    if (selfPtr < 0x10 || selfPtr >= endOff || (selfPtr & 3) !== 0) continue;

    const vOff = off + 0x20;
    if (vOff + vCount * stride > endOff) continue;

    // Validate sample vertex positions & unit normals across first few vertices
    // (avoids dropping valid meshes whose vertex 0 happens to be a degenerate seam vertex)
    const sampleN = Math.min(vCount, 6);
    let posOk = 0;
    let normOk = 0;
    for (let s = 0; s < sampleN; s++) {
      const sv = vOff + s * stride;
      const x = view.getFloat32(sv, true);
      const y = view.getFloat32(sv + 4, true);
      const z = view.getFloat32(sv + 8, true);
      if (isPlausibleFloatPos(x, y, z)) posOk++;
      if (layout.normOff !== null && isUnitNormalAt(view, endOff, sv + layout.normOff)) normOk++;
    }
    const minNeeded = Math.min(2, sampleN);
    if (posOk < minNeeded) continue;
    if (layout.normOff !== null && normOk < minNeeded) continue;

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

      // Strongest possible proof of exact stride: node.meshPtr + 0x20 (GMDB) or + 0x10 (MDLB) points to a valid D3DFVF header
      if (meshPtr >= 0x20 && (meshPtr & 3) === 0) {
        const preOffsets = [0x20, 0x10];
        for (const pre of preOffsets) {
          if (meshPtr + pre + 0x10 <= maxRegion) {
            const maybeFvf = view.getUint32(meshPtr + pre + 0x08, true);
            const maybeStride = view.getUint32(meshPtr + pre + 0x0c, true);
            const fvfLayout = decodeD3dFvfLayout(maybeFvf);
            if (fvfLayout.valid && fvfLayout.expectedStride === maybeStride) {
              meshHeaderHits++;
              break;
            }
          }
        }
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
 * Distinguish D3DPT_TRIANGLESTRIP (GunValkyrie / PDO GMDB/MDLB) from
 * D3DPT_TRIANGLELIST (Jet Set Radio Future MDLB, verified on Akumu.dat: 0,1,2 1,3,2 4,5,6 5,7,6).
 */
function detectGmdbIndexTopology(
  view: DataView,
  ibOff: number,
  count: number
): 'triangles' | 'tristrip' {
  if (count < 6) return 'triangles';
  const sample = Math.min(count, 600);
  let restartCount = 0;
  let interiorStitchPairs = 0; // a === b INSIDE a 3-index aligned triple (k % 3 !== 2)
  let boundaryRepeats = 0; // a === b across triangle boundary (k % 3 === 2), common in (0,1,2)(2,1,3) lists
  let bounceTriplets = 0; // idx[k] === idx[k+2]
  let seqSteps = 0;
  let adjacentPairs = 0;

  for (let i = 0; i < sample; i++) {
    const a = view.getUint16(ibOff + i * 2, true);
    if (a === 0xffff) {
      restartCount++;
      continue;
    }
    if (i + 1 < sample) {
      const b = view.getUint16(ibOff + (i + 1) * 2, true);
      if (b !== 0xffff) {
        adjacentPairs++;
        if (a === b) {
          if (i % 3 === 2) boundaryRepeats++;
          else interiorStitchPairs++;
        } else if (Math.abs(a - b) === 1) {
          seqSteps++;
        }
      }
    }
    if (i + 2 < sample) {
      const b = view.getUint16(ibOff + (i + 1) * 2, true);
      const c = view.getUint16(ibOff + (i + 2) * 2, true);
      if (b !== 0xffff && c !== 0xffff && a === c && a !== b) {
        bounceTriplets++;
      }
    }
  }

  // Strip restart sentinels or non-multiple-of-3 count strongly indicate a triangle strip
  if (restartCount > 0 || count % 3 !== 0) return 'tristrip';

  // Check aligned triples for triangle-list validity (0% degenerate triangles)
  const triples = Math.floor(sample / 3);
  let badTriples = 0;
  for (let t = 0; t < triples; t++) {
    const a = view.getUint16(ibOff + t * 6, true);
    const b = view.getUint16(ibOff + t * 6 + 2, true);
    const c = view.getUint16(ibOff + t * 6 + 4, true);
    if (a === b || b === c || a === c) badTriples++;
  }
  const badTripleFrac = triples > 0 ? badTriples / triples : 1;

  // Check triangle-list quad patterns:
  //   Pattern A (Akumu cubes): (a, b, c) (b, d, c) => i1 === i3 && i2 === i5
  //   Pattern B (Akumu body):  (a, b, c) (c, b, d) => i2 === i3 && i1 === i4
  const quads = Math.floor(sample / 6);
  let quadMatches = 0;
  for (let q = 0; q < quads; q++) {
    const i0 = view.getUint16(ibOff + q * 12, true);
    const i1 = view.getUint16(ibOff + q * 12 + 2, true);
    const i2 = view.getUint16(ibOff + q * 12 + 4, true);
    const i3 = view.getUint16(ibOff + q * 12 + 6, true);
    const i4 = view.getUint16(ibOff + q * 12 + 8, true);
    const i5 = view.getUint16(ibOff + q * 12 + 10, true);
    const validFirst = i0 !== i1 && i1 !== i2 && i0 !== i2;
    const validSecond = i3 !== i4 && i4 !== i5 && i3 !== i5;
    if (
      validFirst &&
      validSecond &&
      ((i1 === i3 && i2 === i5) || (i2 === i3 && i1 === i4))
    ) {
      quadMatches++;
    }
  }
  const quadFrac = quads > 0 ? quadMatches / quads : 0;
  const seqFrac = adjacentPairs > 0 ? seqSteps / adjacentPairs : 0;
  const interiorStitchFrac = adjacentPairs > 0 ? interiorStitchPairs / adjacentPairs : 0;
  const bounceFrac = sample > 2 ? bounceTriplets / (sample - 2) : 0;

  if (badTripleFrac === 0 && interiorStitchPairs === 0) {
    if (quadFrac >= 0.3 || boundaryRepeats > 0) return 'triangles';
    if (seqFrac < 0.5 || bounceFrac >= 0.08) return 'triangles';
  }
  if (interiorStitchFrac >= 0.01 || badTripleFrac >= 0.02 || seqFrac >= 0.55) {
    return 'tristrip';
  }
  return badTripleFrac === 0 ? 'triangles' : 'tristrip';
}

/**
 * Parse Smilebit Xbox GMDB and MDLB model archives:
 *   GMDB: 0x00 "GMDB", u32 rootOffset (0x20), u32 groupCount, u32 nodeCount, u32 tailOffset
 *   MDLB: 0x00 "MDLB", u32 nodeCount,         u32 groupCount, u32 flags,     (rootOffset = 0x10)
 * Both share the 0x80-byte node struct (meshPtr, matPtr, bounding sphere, TRS, t60/t64 stack),
 * 0x20-byte D3D8 FVF draw headers, and uint16 D3DPT_TRIANGLESTRIP or D3DPT_TRIANGLELIST index buffers.
 */
function parseSmilebitGmdb(name: string, buffer: ArrayBuffer): ModelArchive | null {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const byteLen = buffer.byteLength;
  if (byteLen < 0x20) return null;
  const magic = readAscii(bytes, 0, 4);
  if (magic !== 'GMDB' && magic !== 'MDLB') return null;

  const isMdlb = magic === 'MDLB';
  const rootOffset = isMdlb ? 0x10 : view.getUint32(0x04, true);
  const groupCount = isMdlb ? view.getUint32(0x08, true) : view.getUint32(0x08, true);
  const nodeCount = isMdlb ? view.getUint32(0x04, true) : view.getUint32(0x0c, true);
  const tailOffset = isMdlb ? byteLen : view.getUint32(0x10, true);
  const scanEnd =
    tailOffset > rootOffset && tailOffset <= byteLen ? tailOffset : byteLen;

  // 1. Try decoding the node hierarchy for exact transforms & meshPtr ownership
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

      // Exact GMDB index buffer pointer verified on gn.mdb: p2 + 0x20 (GMDB) or + 0x10 (MDLB), count = c2
      let idxOffset: number | null = null;
      let idxCount = 0;
      let topology: 'triangles' | 'tristrip' = 'triangles';
      let coverage = 1;

      const fvfLayout = decodeD3dFvfLayout(h.fvf);
      // GMDB uses a 0x20-byte preamble before the IB (ptr2 + 0x20); MDLB uses a 0x10-byte preamble (ptr2 + 0x10)
      const ibPre = isMdlb ? 0x10 : 0x20;
      const exactIbOff = h.ptr2 >= ibPre ? h.ptr2 + ibPre : 0;
      if (
        exactIbOff >= vbEnd &&
        h.count2 >= 3 &&
        exactIbOff + h.count2 * 2 <= nextBound
      ) {
        idxOffset = exactIbOff;
        idxCount = h.count2;
        topology = detectGmdbIndexTopology(view, exactIbOff, h.count2);
      } else {
        const idx = findGmdbIndexBuffer(view, nextBound, vbEnd, h.vertexCount);
        if (idx) {
          idxOffset = idx.offset;
          idxCount = idx.count;
          topology = idx.topology;
          coverage = idx.coverage;
        }
      }

      // Match node owning this draw header (prefer exact meshPtr + preamble offset, else closest <= 0x80)
      let matchedNode: GmdbNode | undefined;
      if (nodeTable) {
        const expectedDiff = isMdlb ? 0x10 : 0x20;
        matchedNode =
          nodeTable.nodes.find((n) => n.meshPtr > 0 && h.headerOffset - n.meshPtr === expectedDiff) ??
          nodeTable.nodes
            .filter(
              (n) => n.meshPtr > 0 && h.headerOffset >= n.meshPtr && h.headerOffset - n.meshPtr <= 0x80
            )
            .sort((a, b) => (h.headerOffset - a.meshPtr) - (h.headerOffset - b.meshPtr))[0];
      }

      items.push({
        vertexOffset: h.vertexOffset,
        vertexCount: h.vertexCount,
        stride: h.stride,
        normOff: fvfLayout.valid ? fvfLayout.normOff : 12,
        uvOff: fvfLayout.valid ? fvfLayout.uvOff : h.stride >= 32 ? 24 : null,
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

  const rawSubMeshes: ParsedSubMesh[] = [];
  const rawCandidates: DetectedMeshCandidate[] = [];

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
    rawSubMeshes.push({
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
        `${magic} ${it.stride}B FVF @ ${formatHexOffset(it.vertexOffset)}${it.sourceHeaderOffset !== null ? ` (hdr ${formatHexOffset(it.sourceHeaderOffset)})` : ''}${it.topology === 'triangles' ? ' · list' : ' · strip'}${it.worldMatrix ? ' · node xform' : ''}`,
      isModified: false,
      nodeIndex: it.nodeIndex,
      worldMatrix: it.worldMatrix,
    });
    rawCandidates.push({
      label: `${formatHexOffset(it.vertexOffset)} · ${it.vertexCount}v · ${it.stride}B${it.normOff !== null ? ' N' : ''}${it.uvOff !== null ? ' UV' : ''}${it.indexOffset !== null ? ` · ${it.indexCount}i (${it.topology === 'triangles' ? 'L' : 'S'}, ${Math.round(it.coverage * 100)}% cov)` : ''}`,
      confidence: Math.min(1, it.score / 16),
      probe: { ...probe },
    });
  });

  // Detect JSRF-style pre-transformed world-space MDLB models (verified on Akumu.dat):
  // node.pos stores absolute bind-pose coordinates AND mesh vertices already sit at node.pos,
  // so accumulating parent matrices double-translates limbs (e.g. wrist Y=86.6 instead of 8.6).
  let isPreTransformedWorld = false;
  if (nodeTable && nodeTable.confidence >= 0.6) {
    let matchesNodePos = 0;
    let closerToAccumWorld = 0;
    let compared = 0;
    for (let i = 0; i < rawSubMeshes.length; i++) {
      const sm = rawSubMeshes[i];
      if (sm.nodeIndex === undefined || !sm.bounds) continue;
      const node = nodeTable.nodes.find((n) => n.index === sm.nodeIndex);
      if (!node) continue;
      const posLen = Math.hypot(node.pos[0], node.pos[1], node.pos[2]);
      if (posLen < 1.0) continue;
      compared++;
      const c = sm.bounds.center;
      const dPos = Math.hypot(c[0] - node.pos[0], c[1] - node.pos[1], c[2] - node.pos[2]);
      const dWorld = Math.hypot(
        c[0] - node.worldMatrix[12],
        c[1] - node.worldMatrix[13],
        c[2] - node.worldMatrix[14]
      );
      if (dPos < 1.5) matchesNodePos++;
      if (dWorld + 0.5 < dPos) closerToAccumWorld++;
    }
    if (compared >= 3 && matchesNodePos >= 3 && matchesNodePos / compared >= 0.6 && closerToAccumWorld < matchesNodePos) {
      isPreTransformedWorld = true;
    }
  }

  let subMeshes: ParsedSubMesh[] = [];
  let candidates: DetectedMeshCandidate[] = [];
  let skippedHelpers = 0;
  let transformedCount = 0;

  const isUnitBoneHelper = (sm: ParsedSubMesh): boolean => {
    if (sm.vertexCount !== 24 || sm.probe.indexCount !== 36 || !sm.bounds) return false;
    const [sx, sy, sz] = sm.bounds.size;
    return (
      sx >= 0.85 && sx <= 1.25 &&
      sy >= 0.85 && sy <= 1.25 &&
      sz >= 0.85 && sz <= 1.25
    );
  };
  const helperCount = isPreTransformedWorld ? rawSubMeshes.filter(isUnitBoneHelper).length : 0;
  const hasLargeMesh = rawSubMeshes.some((sm) => sm.vertexCount >= 80);
  const filterHelpers = isPreTransformedWorld && helperCount >= 3 && hasLargeMesh;

  const slotNames: string[] = [];
  for (let i = 0; i < rawSubMeshes.length; i++) {
    const sm = rawSubMeshes[i];
    if (filterHelpers && isUnitBoneHelper(sm)) {
      skippedHelpers++;
      continue;
    }
    const nextSlot = subMeshes.length;
    if (isPreTransformedWorld) {
      sm.worldMatrix = undefined;
      sm.nodeIndex = undefined;
      if (sm.statusNote) {
        sm.statusNote = sm.statusNote.replace(' · node xform', ' · world-space');
      }
    } else if (sm.worldMatrix) {
      transformedCount++;
    }
    sm.materialSlot = nextSlot;
    subMeshes.push(sm);
    candidates.push(rawCandidates[i]);
    slotNames.push(`Slot ${nextSlot} · ${sm.name}`);
  }

  if (subMeshes.length === 0) {
    subMeshes = rawSubMeshes;
    candidates = rawCandidates;
    rawSubMeshes.forEach((sm, idx) => slotNames.push(`Slot ${idx} · ${sm.name}`));
  }

  const skeletonNodes: SkeletonNodeInfo[] | undefined =
    !isPreTransformedWorld && nodeTable && nodeTable.confidence >= 0.6
      ? nodeTable.nodes.map((n) => ({
          index: n.index,
          parentIndex: n.parentIndex,
          pos: n.pos,
          rot: n.rot,
          scale: n.scale,
          worldMatrix: n.worldMatrix,
        }))
      : undefined;

  const totalTris = subMeshes.reduce((s, m) => s + m.triangleCount, 0);
  const listCount = subMeshes.filter((m) => m.probe.topology === 'triangles').length;
  const magicHex = Array.from(bytes.subarray(0, 4))
    .map((b) => b.toString(16).toUpperCase().padStart(2, '0'))
    .join(' ');

  const notes = [
    `Smilebit ${magic}: root=${formatHexOffset(rootOffset)}, groups=${groupCount}, nodes=${nodeCount}, tail=${formatHexOffset(tailOffset)}${nodeTable ? ` (node stride ${formatHexOffset(nodeTable.stride)}, conf ${Math.round(nodeTable.confidence * 100)}%)` : ''}.`,
    `Extracted ${subMeshes.length} mesh${subMeshes.length === 1 ? '' : 'es'} (${totalTris.toLocaleString()} tris${fvfHeaders.length >= 2 ? ' via D3DFVF draw headers' : ' via unit-normal stream scan'}${listCount === subMeshes.length ? ', triangle list' : listCount > 0 ? `, ${listCount} list / ${subMeshes.length - listCount} strip` : ', triangle strip'}${transformedCount > 0 ? `, ${transformedCount} node transforms applied` : ''}).`,
  ];
  if (isPreTransformedWorld) {
    notes.push(
      `World-space MDLB detected: vertices already sit at bind-pose coordinates (stacked node transforms bypassed${skippedHelpers > 0 ? `, ${skippedHelpers} unit-box bone helpers hidden` : ''}).`
    );
  }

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
    skeletonNodes,
    summary: `${magic} · ${subMeshes.length} mesh${subMeshes.length === 1 ? '' : 'es'} · ${totalTris.toLocaleString()} tris`,
    diagnostics: {
      magicHex,
      magicAscii: magic,
      entropy: computeEntropy(bytes),
      detectedPointers: collectHeaderPointers(view, byteLen),
      asciiHints: extractAsciiHints(bytes, Math.min(byteLen, 0x1000)),
      candidates,
      notes,
    },
  };
}

function isValidEmbeddedModelHeader(
  bytes: Uint8Array,
  view: DataView,
  off: number,
  byteLen: number
): 'MDLB' | 'GMDB' | null {
  if (off + 0x40 > byteLen) return null;
  const b0 = bytes[off];
  const b1 = bytes[off + 1];
  const b2 = bytes[off + 2];
  const b3 = bytes[off + 3];

  // "MDLB" (4D 44 4C 42)
  if (b0 === 0x4d && b1 === 0x44 && b2 === 0x4c && b3 === 0x42) {
    const nodeCount = view.getUint32(off + 0x04, true);
    const groupCount = view.getUint32(off + 0x08, true);
    const flags = view.getUint32(off + 0x0c, true);
    if (nodeCount < 1 || nodeCount > 512 || groupCount > 64 || flags > 0x10000) return null;
    if (off + 0x10 + 0x4c > byteLen) return null;
    const sx = view.getFloat32(off + 0x10 + 0x40, true);
    const sy = view.getFloat32(off + 0x10 + 0x44, true);
    const sz = view.getFloat32(off + 0x10 + 0x48, true);
    if (!isValidScaleTriple(sx, sy, sz)) return null;
    return 'MDLB';
  }

  // "GMDB" (47 4D 44 42)
  if (b0 === 0x47 && b1 === 0x4d && b2 === 0x44 && b3 === 0x42) {
    const rootOff = view.getUint32(off + 0x04, true);
    const groupCount = view.getUint32(off + 0x08, true);
    const nodeCount = view.getUint32(off + 0x0c, true);
    const tailOff = view.getUint32(off + 0x10, true);
    if (rootOff !== 0x20 || groupCount > 64 || nodeCount < 1 || nodeCount > 512) return null;
    if (tailOff <= 0x20 || off + tailOff > byteLen) return null;
    return 'GMDB';
  }

  return null;
}

/**
 * Unpack Smilebit Xbox MDBP ("MDB Package", .mdp) archives verified on dragon_fighter.mdp:
 *   0x00: "MDBP", u32 count, u32 zero, u32 zero
 *   0x10: u32 firstEntrySize, u32 flags (0x100), ...
 *   0x20: embedded "MDLB" (or "GMDB") sub-model(s)
 */
function parseSmilebitMdbp(name: string, buffer: ArrayBuffer): ModelArchive[] | null {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const byteLen = buffer.byteLength;
  if (byteLen < 0x60) return null;
  if (readAscii(bytes, 0, 4) !== 'MDBP') return null;

  const declaredCount = view.getUint32(0x04, true);
  const entries: { start: number; end: number; magic: 'MDLB' | 'GMDB' }[] = [];

  // 1. Try chained 0x20-byte header walk starting at 0x0000 (sub-model @ off+0x20, size @ off+0x10)
  let walkOff = 0;
  let guard = 0;
  while (walkOff + 0x40 <= byteLen && guard < 128) {
    guard++;
    const subStart = walkOff + 0x20;
    const subMagic = isValidEmbeddedModelHeader(bytes, view, subStart, byteLen);
    if (!subMagic) break;
    const entrySize = view.getUint32(walkOff + 0x10, true);
    if (entrySize >= 0x40 && subStart + entrySize <= byteLen) {
      entries.push({ start: subStart, end: subStart + entrySize, magic: subMagic });
      const nextWalk = Math.ceil((subStart + entrySize) / 0x10) * 0x10;
      if (nextWalk <= walkOff) break;
      walkOff = nextWalk;
    } else {
      break;
    }
  }

  // 2. Fallback: scan 0x10-aligned offsets for all valid embedded MDLB/GMDB headers
  if (entries.length === 0 || (declaredCount > 0 && declaredCount <= 64 && entries.length < declaredCount)) {
    const found: { start: number; magic: 'MDLB' | 'GMDB' }[] = [];
    const scanStart = entries.length > 0 ? entries[entries.length - 1].end : 0x20;
    const kept = [...entries];
    for (let off = Math.ceil(scanStart / 0x10) * 0x10; off + 0x40 <= byteLen; off += 0x10) {
      const m = isValidEmbeddedModelHeader(bytes, view, off, byteLen);
      if (!m) continue;
      // Avoid duplicate match within the same header region
      if (found.length > 0 && off - found[found.length - 1].start < 0x80) continue;
      found.push({ start: off, magic: m });
      if (kept.length + found.length >= 64) break;
    }
    if (found.length > 0) {
      for (let i = 0; i < found.length; i++) {
        const start = found[i].start;
        const end = i + 1 < found.length ? found[i + 1].start : byteLen;
        kept.push({ start, end, magic: found[i].magic });
      }
      entries.length = 0;
      entries.push(...kept);
    }
  }

  if (entries.length === 0) return null;

  const baseStem = getRawStem(name);
  const baseNormStem = normalizeAssetStem(name);
  const parsed: ModelArchive[] = [];

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const slice = buffer.slice(e.start, e.end);
    const label = entries.length > 1 ? `${name} [${i + 1}/${entries.length}]` : name;
    const sub = parseSmilebitGmdb(label, slice);
    if (!sub) continue;
    sub.stem = baseStem;
    sub.normalizedStem = baseNormStem;
    sub.summary = `${e.magic} (${i + 1}/${entries.length}) · ${sub.subMeshes.length} mesh${sub.subMeshes.length === 1 ? '' : 'es'} · ${sub.subMeshes.reduce((s, m) => s + m.triangleCount, 0).toLocaleString()} tris`;
    sub.diagnostics.notes.unshift(
      `Smilebit MDBP package: ${name} (declared=${declaredCount}, part ${i + 1}/${entries.length} @ ${formatHexOffset(e.start)}..${formatHexOffset(e.end)}, ${e.end - e.start} bytes).`
    );
    parsed.push(sub);
  }

  return parsed.length > 0 ? parsed : null;
}

export function isMultNormBuffer(buffer: ArrayBuffer): boolean {
  if (buffer.byteLength < 0x30) return false;
  const b = new Uint8Array(buffer, 0, 4);
  return (
    (b[0] === 0x4d && b[1] === 0x55 && b[2] === 0x4c && b[3] === 0x54) || // "MULT"
    (b[0] === 0x4e && b[1] === 0x4f && b[2] === 0x52 && b[3] === 0x4d) // "NORM"
  );
}

/**
 * Recursively walk Smilebit JSRF MULT/NORM linked 0x10-byte descriptor chains
 * (verified on Akumu.dat: [0] NORM textures, [1] NORM containing 16 MDLB models)
 * and unpack all embedded MDLB/GMDB sub-models.
 */
export function extractMultNormModels(name: string, buffer: ArrayBuffer): ModelArchive[] | null {
  if (!isMultNormBuffer(buffer)) return null;
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const byteLen = buffer.byteLength;

  const entries: { start: number; end: number; magic: 'MDLB' | 'GMDB' }[] = [];
  const visited = new Set<number>();

  const walk = (baseOff: number, limitEnd: number, depth: number) => {
    if (depth > 4 || baseOff + 0x20 > limitEnd || visited.has(baseOff)) return;
    visited.add(baseOff);

    const m0 = bytes[baseOff];
    const m1 = bytes[baseOff + 1];
    const m2 = bytes[baseOff + 2];
    const m3 = bytes[baseOff + 3];
    const isMult = m0 === 0x4d && m1 === 0x55 && m2 === 0x4c && m3 === 0x54;
    const isNorm = m0 === 0x4e && m1 === 0x4f && m2 === 0x52 && m3 === 0x4d;
    if (!isMult && !isNorm) return;

    const count = view.getUint32(baseOff + 0x04, true);
    if (count === 0 || count > 2048) return;

    let descOff = baseOff + 0x10;
    for (let i = 0; i < count && descOff + 0x10 <= limitEnd; i++) {
      const dataRel = view.getUint32(descOff, true);
      const nextRel = view.getUint32(descOff + 4, true);
      const dataSize = view.getUint32(descOff + 8, true);

      const start = baseOff + dataRel;
      const end = Math.min(limitEnd, start + dataSize);

      if (dataRel >= 0x10 && dataSize >= 0x10 && start + 0x10 <= limitEnd && end > start) {
        const cm0 = bytes[start];
        const cm1 = bytes[start + 1];
        const cm2 = bytes[start + 2];
        const cm3 = bytes[start + 3];
        const childIsContainer =
          (cm0 === 0x4d && cm1 === 0x55 && cm2 === 0x4c && cm3 === 0x54) ||
          (cm0 === 0x4e && cm1 === 0x4f && cm2 === 0x52 && cm3 === 0x4d);

        if (childIsContainer) {
          walk(start, end, depth + 1);
        } else if (end - start >= 0x40) {
          const isMdlb = cm0 === 0x4d && cm1 === 0x44 && cm2 === 0x4c && cm3 === 0x42;
          const isGmdb = cm0 === 0x47 && cm1 === 0x4d && cm2 === 0x44 && cm3 === 0x42;
          if (isMdlb || isGmdb) {
            const validMagic = isValidEmbeddedModelHeader(bytes, view, start, end);
            if (validMagic) {
              entries.push({ start, end, magic: validMagic });
            } else if (isMdlb) {
              const nodeCount = view.getUint32(start + 0x04, true);
              const groupCount = view.getUint32(start + 0x08, true);
              const flags = view.getUint32(start + 0x0c, true);
              if (nodeCount >= 1 && nodeCount <= 512 && groupCount <= 64 && flags <= 0x10000) {
                entries.push({ start, end, magic: 'MDLB' });
              }
            }
          }
        }
      }

      if (i + 1 >= count || nextRel === 0) break;
      const nextDesc = baseOff + nextRel;
      if (nextDesc <= descOff || nextDesc + 0x10 > limitEnd) break;
      descOff = nextDesc;
    }
  };

  walk(0, byteLen, 0);
  if (entries.length === 0) return null;

  const baseStem = getRawStem(name);
  const baseNormStem = normalizeAssetStem(name);
  const parsed: ModelArchive[] = [];

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const slice = buffer.slice(e.start, e.end);
    const label = entries.length > 1 ? `${name} [${i + 1}/${entries.length}]` : name;
    const sub = parseSmilebitGmdb(label, slice);
    if (!sub) continue;
    sub.stem = baseStem;
    sub.normalizedStem = baseNormStem;
    const triTotal = sub.subMeshes.reduce((s, m) => s + m.triangleCount, 0);
    sub.summary = `${e.magic} (${i + 1}/${entries.length}) · ${sub.subMeshes.length} mesh${sub.subMeshes.length === 1 ? '' : 'es'} · ${triTotal.toLocaleString()} tris`;
    sub.diagnostics.notes.unshift(
      `JSRF MULT/NORM bundle: ${name} (part ${i + 1}/${entries.length} @ ${formatHexOffset(e.start)}..${formatHexOffset(e.end)}, ${e.end - e.start} bytes).`
    );
    parsed.push(sub);
  }

  return parsed.length > 0 ? parsed : null;
}

export async function parseModelArchives(
  name: string,
  buffer: ArrayBuffer,
  isSample = false
): Promise<ModelArchive[]> {
  const mdbp = parseSmilebitMdbp(name, buffer);
  if (mdbp) return mdbp;
  const multModels = extractMultNormModels(name, buffer);
  if (multModels) return multModels;
  return [await parseModelArchive(name, buffer, isSample)];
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
  const mdbp = parseSmilebitMdbp(name, buffer);
  if (mdbp) return mdbp[0];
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

  // For GMDB and MDLB files, include decoded node table, raw node/material hex, and D3DFVF draw headers
  if (
    (model.diagnostics.magicAscii === 'GMDB' || model.diagnostics.magicAscii === 'MDLB') &&
    bytes.length >= 0x28
  ) {
    const view = new DataView(model.buffer);
    const isMdlb = model.diagnostics.magicAscii === 'MDLB';
    const rootOff = isMdlb ? 0x10 : view.getUint32(0x04, true);
    const groupCnt = view.getUint32(0x08, true);
    const nodeCnt = isMdlb ? view.getUint32(0x04, true) : view.getUint32(0x0c, true);
    const tailOff = isMdlb ? bytes.length : view.getUint32(0x10, true);
    const scanEnd = tailOff > rootOff && tailOff <= bytes.length ? tailOff : bytes.length;
    lines.push(
      `${model.diagnostics.magicAscii} Header: root=${formatHexOffset(rootOff)}, groups=${groupCnt}, nodes=${nodeCnt}, tail=${formatHexOffset(tailOff)}`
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
          `  hdr=${formatHexOffset(h.headerOffset)} v=${h.vertexCount} fvf=0x${h.fvf.toString(16).toUpperCase().padStart(4, '0')} str=${h.stride} p2=${formatHexOffset(h.ptr2)} c2=${h.count2} tex=${h.texIdx} flg=${h.flags}`
        );
      }
    }
    if (model.subMeshes.length > 0) {
      lines.push(`Detected Meshes (${model.subMeshes.length}):`);
      let totalAccounted = 0;
      const usedSpans: { start: number; end: number; label: string }[] = [];
      for (const sm of model.subMeshes) {
        const sp = sm.probe;
        const vbEnd = sp.vertexOffset + sp.vertexCount * sp.vertexStride;
        const ibEnd =
          sp.indexOffset !== null ? sp.indexOffset + sp.indexCount * sp.indexStride : vbEnd;
        const end = Math.max(vbEnd, ibEnd);
        totalAccounted += Math.max(0, vbEnd - sp.vertexOffset) + (sp.indexOffset !== null ? sp.indexCount * sp.indexStride : 0);
        usedSpans.push({ start: Math.max(0, sp.vertexOffset - 0x20), end, label: sm.name });
        const bStr = sm.bounds
          ? ` sz=(${sm.bounds.size.map((v) => v.toFixed(1)).join(',')}) c=(${sm.bounds.center.map((v) => v.toFixed(1)).join(',')})`
          : '';
        const flagNote = sm.triangleCount === 0 ? ' [0T]' : sm.status === 'warning' ? ' [WARN]' : '';
        lines.push(
          `  ${sm.name}: v=${formatHexOffset(sp.vertexOffset)}..${formatHexOffset(vbEnd)} (${sp.vertexCount}v/${sp.vertexStride}B) i=${sp.indexOffset !== null ? formatHexOffset(sp.indexOffset) : 'none'}(${sp.indexCount}i/${sp.topology === 'tristrip' ? 'S' : 'L'}=${sm.triangleCount}t)${sm.worldMatrix ? ' [X]' : ''}${flagNote}${bStr}`
        );
      }

      // Report largest unaccounted byte gaps inside the geometry section (helps spot skipped draw blocks)
      const dataStart = nt ? rootOff + nt.stride * nodeCnt : rootOff;
      usedSpans.sort((a, b) => a.start - b.start);
      const gaps: { start: number; end: number; size: number }[] = [];
      let cursor = dataStart;
      for (const sp of usedSpans) {
        if (sp.start > cursor + 0x40) {
          gaps.push({ start: cursor, end: sp.start, size: sp.start - cursor });
        }
        if (sp.end > cursor) cursor = sp.end;
      }
      if (scanEnd > cursor + 0x40) {
        gaps.push({ start: cursor, end: scanEnd, size: scanEnd - cursor });
      }
      const bigGaps = gaps.sort((a, b) => b.size - a.size).slice(0, 6);
      lines.push(
        `Accounted VB+IB: ${totalAccounted}B / ${bytes.length}B (${Math.round((totalAccounted / Math.max(1, bytes.length)) * 100)}%) | Gaps >=64B: ${gaps.length}`
      );
      for (const g of bigGaps) {
        lines.push(`  GAP ${formatHexOffset(g.start)}..${formatHexOffset(g.end)} (${g.size}B)`);
        if (g.size >= 0x80) {
          lines.push(...dumpHexLines(bytes, g.start, Math.min(64, g.size), 6));
        }
      }
    }
    if (nt) {
      const matchedNodes = new Set(model.subMeshes.map((s) => s.nodeIndex).filter((v) => v !== undefined));
      const unmatched = nt.nodes.filter((n) => n.meshPtr > 0 && !matchedNodes.has(n.index));
      if (unmatched.length > 0) {
        lines.push(`Unmatched Nodes w/ meshPtr (${unmatched.length}):`);
        for (const n of unmatched.slice(0, 10)) {
          lines.push(`  N${n.index}: meshPtr=${formatHexOffset(n.meshPtr)} matPtr=${formatHexOffset(n.matPtr)}`);
          if (n.meshPtr + 0x40 <= bytes.length) {
            lines.push(...dumpHexLines(bytes, n.meshPtr, 64, 6));
          }
        }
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

/**
 * Format MTNB header, clip table, and sample track bytes for clipboard diagnostics.
 */
export function formatMtbDiagnosticHex(
  mtb: ModelArchive,
  activeClipIndex = 0,
  quatOrderOverride: QuatOrder = 'auto'
): string {
  const bytes = new Uint8Array(mtb.buffer);
  const view = new DataView(mtb.buffer);
  const lines: string[] = [];
  lines.push(`MTB File: ${mtb.name} (${mtb.byteLength} bytes / ${formatHexOffset(mtb.byteLength)})`);
  lines.push(
    `Magic: "${mtb.diagnostics.magicAscii}" (${mtb.diagnostics.magicHex}) | Clips: ${mtb.motionClips?.length ?? 0} | QuatOverride: ${quatOrderOverride}`
  );
  lines.push('Header @ 0x0000:');
  lines.push(...dumpHexLines(bytes, 0, Math.min(bytes.length, 0x160), 4));

  const clips = mtb.motionClips ?? [];
  if (clips.length > 0) {
    lines.push(`Clip Table (${clips.length}):`);
    for (const c of clips) {
      const dec = c.decoded;
      lines.push(
        `  #${String(c.index).padStart(2, '0')}: dOff=${formatHexOffset(c.dataOffset)} tOff=${formatHexOffset(c.tableOffset)} nodes=${c.nodeCount} k=${c.keyCount} fps=${c.fps} flg=${c.flags} dur=${c.durationFrames} ext=${c.extra !== undefined ? formatHexOffset(c.extra) : '-'} | ${dec ? `${dec.layoutKind} base=+${formatHexOffset(dec.offsetBase)} qOk=${Math.round(dec.quatValidRatio * 100)}% ord=${dec.detectedQuatOrder} tracks=${dec.tracks.length} frames=${dec.totalFrames}` : 'none'}`
      );
    }

    const sel = clips.find((c) => c.index === activeClipIndex) ?? clips[0];
    const dOff = sel.decoded?.resolvedDataOffset ?? sel.dataOffset;
    const tOff = sel.decoded?.resolvedTableOffset ?? sel.tableOffset;

    if (dOff < bytes.length) {
      lines.push(`Clip #${sel.index} Data @ ${formatHexOffset(dOff)}:`);
      lines.push(...dumpHexLines(bytes, dOff, 96, 6));
    }
    if (tOff < bytes.length) {
      lines.push(`Clip #${sel.index} Table @ ${formatHexOffset(tOff)}:`);
      lines.push(...dumpHexLines(bytes, tOff, 96, 6));
      const sampleCount = Math.min(32, Math.floor((bytes.length - tOff) / 2));
      const vals: number[] = [];
      for (let i = 0; i < sampleCount; i++) vals.push(view.getUint16(tOff + i * 2, true));
      lines.push(`Clip #${sel.index} Table uint16[0..${sampleCount - 1}]: ${vals.join(', ')}`);
    }
  }
  return lines.join('\n');
}

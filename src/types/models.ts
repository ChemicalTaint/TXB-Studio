export type ModelFileKind = 'mdb' | 'mtb' | 'obj';

export type MeshTopology = 'triangles' | 'tristrip';

export type AxisOrientation = 'yup' | 'zup_neg' | 'zup_pos';

export type ViewerShadingMode = 'textured' | 'clay' | 'wireframe';

export interface MeshProbeParams {
  vertexOffset: number;
  vertexCount: number;
  vertexStride: number;
  positionOffset: number;
  normalOffset: number | null;
  uvOffset: number | null;
  indexOffset: number | null;
  indexCount: number;
  indexStride: 2 | 4;
  topology: MeshTopology;
  littleEndian: boolean;
  axisOrientation: AxisOrientation;
  scale: number;
}

export interface SubMeshBounds {
  min: [number, number, number];
  max: [number, number, number];
  center: [number, number, number];
  size: [number, number, number];
  radius: number;
}

export interface ParsedSubMesh {
  id: string;
  name: string;
  materialSlot: number;
  probe: MeshProbeParams;
  autoProbe: MeshProbeParams;
  vertexCount: number;
  triangleCount: number;
  bounds: SubMeshBounds | null;
  status: 'ok' | 'warning' | 'probe';
  statusNote?: string;
  isModified: boolean;
  /** Optional container node index this sub-mesh attaches to for hierarchical animation */
  nodeIndex?: number;
  /** Optional 16-float column-major world transform from container node hierarchy */
  worldMatrix?: number[];
  /** Optional direct buffers populated by OBJ parser or procedural sample */
  directGeometry?: {
    positions: Float32Array;
    normals: Float32Array | null;
    uvs: Float32Array | null;
    indices: Uint32Array | null;
  };
}

export interface DetectedMeshCandidate {
  label: string;
  confidence: number;
  probe: MeshProbeParams;
}

export interface ModelDiagnostics {
  magicHex: string;
  magicAscii: string;
  entropy: number;
  detectedPointers: number[];
  asciiHints: string[];
  candidates: DetectedMeshCandidate[];
  notes: string[];
}

export type QuatOrder = 'auto' | 'wxyz' | 'xyzw';

export interface SkeletonNodeInfo {
  index: number;
  parentIndex: number;
  pos: [number, number, number];
  rot: [number, number, number];
  scale: [number, number, number];
  worldMatrix: number[];
}

export interface MotionTrack {
  /** Target skeleton node index (0..nodeCount-1) */
  nodeIndex: number;
  /** Keyframe timestamps in frame units (ascending) */
  times: Float32Array;
  /** Raw 4-float quaternions packed consecutively (length = times.length * 4) */
  rawQuats: Float32Array;
  /** Optional 3-float positions packed consecutively (length = times.length * 3) */
  positions?: Float32Array;
}

export interface MotionClipData {
  /** Where the clip's key data actually starts (file byte offset) */
  resolvedDataOffset: number;
  /** Where the clip's timestamp/index table actually starts (file byte offset) */
  resolvedTableOffset: number;
  /** Offset basis detected (0 = file-relative, 16 = relative to 0x10 header end) */
  offsetBase: 0 | 16;
  /** Auto-detected quaternion component order */
  detectedQuatOrder: 'wxyz' | 'xyzw';
  /** Fraction (0..1) of 16-byte entries matching unit quaternion length */
  quatValidRatio: number;
  /** Detected layout mode */
  layoutKind: 'quat_runs' | 'quat_flat' | 'raw_unverified';
  /** Total frame span used for playback looping */
  totalFrames: number;
  /** Decoded per-node animation tracks */
  tracks: MotionTrack[];
  /** Human-readable decoding note */
  note: string;
}

export interface MotionClipInfo {
  index: number;
  dataOffset: number;
  tableOffset: number;
  nodeCount: number;
  keyCount: number;
  fps: number;
  durationFrames: number;
  flags: number;
  extra?: number;
  decoded?: MotionClipData;
}

export interface ModelArchive {
  id: string;
  name: string;
  stem: string;
  normalizedStem: string;
  kind: ModelFileKind;
  byteLength: number;
  buffer: ArrayBuffer;
  subMeshes: ParsedSubMesh[];
  materialSlotNames: string[];
  skeletonNodes?: SkeletonNodeInfo[];
  motionClips?: MotionClipInfo[];
  isSample?: boolean;
  summary: string;
  diagnostics: ModelDiagnostics;
}

export interface ViewerSettings {
  shadingMode: ViewerShadingMode;
  wireframeOverlay: boolean;
  texturesEnabled: boolean;
  flipUvY: boolean;
  doubleSided: boolean;
  alphaCutout: boolean;
  modelAxis: AxisOrientation;
  showGrid: boolean;
  showAxes: boolean;
  dockCollapsed: boolean;
  drawerOpen: boolean;
}

export interface BuiltGeometryData {
  positions: Float32Array;
  normals: Float32Array | null;
  uvs: Float32Array | null;
  indices: Uint32Array | null;
  vertexCount: number;
  triangleCount: number;
  bounds: SubMeshBounds | null;
  warning?: string;
}

export interface PairedLinkInfo {
  modelId: string;
  matchedArchiveIds: string[];
  matchKind: 'exact' | 'normalized' | 'prefix' | 'none';
  companionModelId: string | null;
  companionName: string | null;
}

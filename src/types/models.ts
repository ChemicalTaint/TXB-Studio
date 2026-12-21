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

export interface MotionClipInfo {
  index: number;
  dataOffset: number;
  tableOffset: number;
  nodeCount: number;
  keyCount: number;
  fps: number;
  durationFrames: number;
  flags: number;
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

import React, { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import {
  ModelArchive,
  MotionClipInfo,
  QuatOrder,
  ViewerSettings,
} from '../types/models';
import { TextureEntry } from '../types/txb';
import { buildSubMeshGeometryData, sampleMotionTrackQuat } from '../lib/modelParser';

interface ModelViewport3DProps {
  model: ModelArchive;
  slotMap: Record<number, string | null>;
  texturesById: Map<string, TextureEntry>;
  settings: ViewerSettings;
  activeSubMeshId: string | null;
  hiddenSubMeshIds?: Set<string>;
  frameSignal: number;
  onSelectSubMesh: (id: string) => void;
  activeClip?: MotionClipInfo | null;
  isPlaying?: boolean;
  loop?: boolean;
  playbackSpeed?: number;
  quatOrder?: QuatOrder;
  seekRequest?: { frame: number; token: number } | null;
  onFrameChange?: (frame: number) => void;
  onPlaybackEnded?: () => void;
}

const _camTargetGoal = new THREE.Vector3();
const _camPosGoal = new THREE.Vector3();
const _box = new THREE.Box3();
const _size = new THREE.Vector3();
const _center = new THREE.Vector3();
const _raycaster = new THREE.Raycaster();
const _pointer = new THREE.Vector2();
const _animQuat = new THREE.Quaternion();
const _bindEuler = new THREE.Euler();
const _sampleXYZW: [number, number, number, number] = [0, 0, 0, 1];

function detectSoftwareWebGL(): boolean {
  try {
    const gl = document.createElement('canvas').getContext('webgl2');
    if (!gl) return true;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER;
    const gpu = String(gl.getParameter(param));
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
  } catch {
    return true;
  }
}

function createContactShadowTexture(): THREE.CanvasTexture {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const grad = ctx.createRadialGradient(size / 2, size / 2, size * 0.06, size / 2, size / 2, size * 0.48);
  grad.addColorStop(0, 'rgba(0, 0, 0, 0.55)');
  grad.addColorStop(0.55, 'rgba(0, 0, 0, 0.22)');
  grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  return tex;
}

function createCanvasTextureFromImageData(
  imageData: ImageData,
  flipY: boolean,
  maxAnisotropy: number
): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = imageData.width;
  canvas.height = imageData.height;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.putImageData(imageData, 0, 0);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.flipY = flipY;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = maxAnisotropy;
  tex.needsUpdate = true;
  return tex;
}

export const ModelViewport3D: React.FC<ModelViewport3DProps> = ({
  model,
  slotMap,
  texturesById,
  settings,
  activeSubMeshId,
  hiddenSubMeshIds,
  frameSignal,
  onSelectSubMesh,
  activeClip = null,
  isPlaying = false,
  loop = true,
  playbackSpeed = 1,
  quatOrder = 'auto',
  seekRequest = null,
  onFrameChange,
  onPlaybackEnded,
}) => {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const [contextLost, setContextLost] = useState(false);

  const onSelectRef = useRef(onSelectSubMesh);
  onSelectRef.current = onSelectSubMesh;

  const animRef = useRef<{
    clip: MotionClipInfo | null;
    isPlaying: boolean;
    loop: boolean;
    speed: number;
    quatOrder: QuatOrder;
    frame: number;
    lastTickMs: number;
    lastEmitMs: number;
    onFrameChange?: (frame: number) => void;
    onPlaybackEnded?: () => void;
  }>({
    clip: activeClip,
    isPlaying,
    loop,
    speed: playbackSpeed,
    quatOrder,
    frame: 0,
    lastTickMs: performance.now(),
    lastEmitMs: 0,
    onFrameChange,
    onPlaybackEnded,
  });
  animRef.current.clip = activeClip;
  animRef.current.isPlaying = isPlaying;
  animRef.current.loop = loop;
  animRef.current.speed = playbackSpeed;
  animRef.current.quatOrder = quatOrder;
  animRef.current.onFrameChange = onFrameChange;
  animRef.current.onPlaybackEnded = onPlaybackEnded;

  const sceneRef = useRef<{
    renderer: THREE.WebGLRenderer;
    scene: THREE.Scene;
    camera: THREE.PerspectiveCamera;
    controls: OrbitControls;
    modelRoot: THREE.Group;
    gridHelper: THREE.GridHelper;
    axesHelper: THREE.AxesHelper;
    shadowDisc: THREE.Mesh;
    isSoftwareGl: boolean;
    maxAniso: number;
    requestRender: () => void;
    frameCurrentModel: (instant?: boolean) => void;
    applyAnimationPose: (frame: number | null) => void;
    disposeModelGroup: () => void;
    nodeGroups: Map<
      number,
      {
        group: THREE.Group;
        bindPos: THREE.Vector3;
        bindQuat: THREE.Quaternion;
        bindScale: THREE.Vector3;
      }
    >;
    meshEntries: {
      subMeshId: string;
      materialSlot: number;
      mesh: THREE.Mesh;
      wireOverlay: THREE.LineSegments | null;
      material: THREE.MeshStandardMaterial;
    }[];
    activeTextures: THREE.CanvasTexture[];
  } | null>(null);

  // One-time Three.js scene initialization
  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    const isSoftwareGl = detectSoftwareWebGL();
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({
        antialias: !isSoftwareGl,
        powerPreference: 'high-performance',
      });
    } catch {
      setContextLost(true);
      return;
    }
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.08;
    renderer.setPixelRatio(isSoftwareGl ? 1 : Math.min(window.devicePixelRatio, 2));
    renderer.shadowMap.enabled = !isSoftwareGl;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.domElement.style.display = 'block';
    renderer.domElement.style.width = '100%';
    renderer.domElement.style.height = '100%';
    container.appendChild(renderer.domElement);

    const maxAniso = renderer.capabilities.getMaxAnisotropy();

    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#0E1116');
    // Linear fog stays crystal clear across inspection/zoom distances while gently fading far grid edges
    scene.fog = new THREE.Fog('#0E1116', 45, 280);

    // Studio PMREM reflection map for metallic/glossy surfaces
    const pmrem = new THREE.PMREMGenerator(renderer);
    const envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    scene.environment = envTex;
    pmrem.dispose();

    const initW = Math.max(1, container.clientWidth);
    const initH = Math.max(1, container.clientHeight);
    renderer.setSize(initW, initH, false);

    const camera = new THREE.PerspectiveCamera(42, initW / initH, 0.05, 500);
    camera.position.set(4.5, 3.0, 5.2);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = !isSoftwareGl;
    controls.dampingFactor = 0.08;
    controls.minDistance = 0.25;
    controls.maxDistance = 160;
    controls.maxPolarAngle = Math.PI * 0.96;
    controls.target.set(0, 1, 0);

    // 3-point warm/cool studio rig
    const hemi = new THREE.HemisphereLight('#c4d9f8', '#1e222a', 0.72);
    scene.add(hemi);

    const keyLight = new THREE.DirectionalLight('#fff2dd', 1.65);
    keyLight.position.set(6, 10, 7);
    keyLight.castShadow = !isSoftwareGl;
    keyLight.shadow.mapSize.set(1024, 1024);
    keyLight.shadow.camera.near = 1;
    keyLight.shadow.camera.far = 36;
    keyLight.shadow.camera.left = -6;
    keyLight.shadow.camera.right = 6;
    keyLight.shadow.camera.top = 6;
    keyLight.shadow.camera.bottom = -6;
    keyLight.shadow.bias = -0.0005;
    keyLight.shadow.normalBias = 0.02;
    scene.add(keyLight);

    const rimLight = new THREE.DirectionalLight('#7aa8f5', 0.75);
    rimLight.position.set(-7, 5, -6);
    scene.add(rimLight);

    // Calibration floor grid, subtle axes, and radial contact shadow disc
    const gridHelper = new THREE.GridHelper(16, 16, '#364152', '#1b212b');
    gridHelper.position.y = 0;
    if (Array.isArray(gridHelper.material)) {
      gridHelper.material.forEach((m) => {
        m.transparent = true;
        m.opacity = 0.65;
      });
    } else {
      gridHelper.material.transparent = true;
      gridHelper.material.opacity = 0.65;
    }
    scene.add(gridHelper);

    const axesHelper = new THREE.AxesHelper(2.2);
    axesHelper.position.y = 0.008;
    scene.add(axesHelper);

    const shadowTex = createContactShadowTexture();
    const shadowMat = new THREE.MeshBasicMaterial({
      map: shadowTex,
      transparent: true,
      depthWrite: false,
      opacity: 0.7,
    });
    const shadowDisc = new THREE.Mesh(new THREE.PlaneGeometry(5, 5), shadowMat);
    shadowDisc.rotation.x = -Math.PI / 2;
    shadowDisc.position.y = -0.005;
    scene.add(shadowDisc);

    const modelRoot = new THREE.Group();
    scene.add(modelRoot);

    // On-demand render scheduler with software-WebGL afterDraw pacing
    let frameId = 0;
    let renderBusy = false;
    let renderDirty = false;
    let isDisposed = false;
    let transitionActive = false;
    let lastTransitionMs = performance.now();

    function afterDraw(cb: () => void) {
      if (isDisposed) return;
      const gl = renderer.getContext() as WebGL2RenderingContext;
      if (!gl || typeof gl.fenceSync !== 'function') {
        frameId = window.setTimeout(cb, 80);
        return;
      }
      const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
      const poll = () => {
        if (isDisposed) {
          if (sync) gl.deleteSync(sync);
          return;
        }
        const state = sync && gl.getSyncParameter(sync, gl.SYNC_STATUS);
        if (state === gl.UNSIGNALED) {
          frameId = window.setTimeout(poll, 5);
        } else {
          if (sync) gl.deleteSync(sync);
          frameId = window.setTimeout(cb, 80);
        }
      };
      frameId = window.setTimeout(poll, 5);
    }

    function applyAnimationPose(frame: number | null) {
      const nodes = stateObj.nodeGroups;
      if (nodes.size === 0) return;

      // Always restore bind pose first so un-tracked nodes never retain stale rotations
      nodes.forEach((entry) => {
        entry.group.position.copy(entry.bindPos);
        entry.group.quaternion.copy(entry.bindQuat);
        entry.group.scale.copy(entry.bindScale);
      });

      const clip = animRef.current.clip;
      const decoded = clip?.decoded;
      if (frame === null || !decoded || decoded.tracks.length === 0) {
        return;
      }

      const order =
        animRef.current.quatOrder === 'auto'
          ? decoded.detectedQuatOrder
          : animRef.current.quatOrder;

      for (const track of decoded.tracks) {
        const target = nodes.get(track.nodeIndex);
        if (!target) continue;
        sampleMotionTrackQuat(track, frame, order, _sampleXYZW);
        _animQuat.set(_sampleXYZW[0], _sampleXYZW[1], _sampleXYZW[2], _sampleXYZW[3]);
        target.group.quaternion.copy(target.bindQuat).multiply(_animQuat);
      }
    }

    function requestRender() {
      if (isDisposed) return;
      if (renderBusy) {
        renderDirty = true;
        return;
      }
      renderBusy = true;
      frameId = requestAnimationFrame(() => {
        if (isDisposed) return;
        renderDirty = false;
        const now = performance.now();
        const dt = Math.min(0.05, Math.max(0.001, (now - lastTransitionMs) / 1000));
        lastTransitionMs = now;

        // Advance active animation clip by real elapsed time
        const anim = animRef.current;
        const dec = anim.clip?.decoded;
        if (anim.isPlaying && anim.clip && dec && dec.tracks.length > 0) {
          const animDt = Math.min(0.1, Math.max(0, (now - anim.lastTickMs) / 1000));
          anim.lastTickMs = now;
          const fps = anim.clip.fps > 0 && anim.clip.fps <= 240 ? anim.clip.fps : 30;
          const total = Math.max(1, dec.totalFrames);
          let nextFrame = anim.frame + animDt * fps * anim.speed;
          if (anim.loop) {
            nextFrame = ((nextFrame % total) + total) % total;
            renderDirty = true;
          } else if (nextFrame >= total) {
            nextFrame = total;
            anim.isPlaying = false;
            anim.onPlaybackEnded?.();
          } else {
            renderDirty = true;
          }
          anim.frame = nextFrame;
          applyAnimationPose(nextFrame);
          if (now - anim.lastEmitMs >= 75 || !anim.isPlaying) {
            anim.lastEmitMs = now;
            anim.onFrameChange?.(nextFrame);
          }
        } else {
          anim.lastTickMs = now;
        }

        if (transitionActive) {
          camera.position.x = THREE.MathUtils.damp(camera.position.x, _camPosGoal.x, 9, dt);
          camera.position.y = THREE.MathUtils.damp(camera.position.y, _camPosGoal.y, 9, dt);
          camera.position.z = THREE.MathUtils.damp(camera.position.z, _camPosGoal.z, 9, dt);
          controls.target.x = THREE.MathUtils.damp(controls.target.x, _camTargetGoal.x, 9, dt);
          controls.target.y = THREE.MathUtils.damp(controls.target.y, _camTargetGoal.y, 9, dt);
          controls.target.z = THREE.MathUtils.damp(controls.target.z, _camTargetGoal.z, 9, dt);
          const posErr = camera.position.distanceTo(_camPosGoal);
          const tgtErr = controls.target.distanceTo(_camTargetGoal);
          if (posErr < 0.01 && tgtErr < 0.01) {
            camera.position.copy(_camPosGoal);
            controls.target.copy(_camTargetGoal);
            transitionActive = false;
          } else {
            renderDirty = true;
          }
        }

        const changed = controls.update();
        if (changed && !isSoftwareGl) renderDirty = true;
        try {
          renderer.render(scene, camera);
        } catch {
          renderBusy = false;
          renderDirty = false;
          return;
        }

        const done = () => {
          renderBusy = false;
          if (renderDirty && !isDisposed) requestRender();
        };
        if (isSoftwareGl) afterDraw(done);
        else done();
      });
    }

    function frameCurrentModel(instant = false) {
      if (modelRoot.children.length === 0) return;
      _box.setFromObject(modelRoot);
      if (_box.isEmpty()) return;
      _box.getSize(_size);
      _box.getCenter(_center);

      if (
        !Number.isFinite(_size.x) ||
        !Number.isFinite(_size.y) ||
        !Number.isFinite(_size.z) ||
        !Number.isFinite(_center.x) ||
        !Number.isFinite(_center.y) ||
        !Number.isFinite(_center.z)
      ) {
        return;
      }

      const maxDim = Math.max(_size.x, _size.y, _size.z, 0.5);
      const fovRad = THREE.MathUtils.degToRad(camera.fov);
      const dist = (maxDim / (2 * Math.tan(fovRad / 2))) * 1.68;
      if (!Number.isFinite(dist) || dist <= 0) return;

      _camTargetGoal.copy(_center);
      _camPosGoal.set(
        _center.x + dist * 0.72,
        _center.y + dist * 0.44,
        _center.z + dist * 0.85
      );

      if (instant || isSoftwareGl) {
        camera.position.copy(_camPosGoal);
        controls.target.copy(_camTargetGoal);
        controls.update();
        transitionActive = false;
      } else {
        lastTransitionMs = performance.now();
        transitionActive = true;
      }

      // Fit contact shadow disc beneath grounded model footprint
      const foot = Math.max(_size.x, _size.z, 1.5) * 1.55;
      shadowDisc.scale.set(foot / 5, foot / 5, 1);
      shadowDisc.position.set(_center.x, -0.005, _center.z);
      requestRender();
    }

    const stateObj = {
      renderer,
      scene,
      camera,
      controls,
      modelRoot,
      gridHelper,
      axesHelper,
      shadowDisc,
      isSoftwareGl,
      maxAniso,
      requestRender,
      frameCurrentModel,
      applyAnimationPose,
      disposeModelGroup: () => {
        for (const entry of stateObj.meshEntries) {
          entry.mesh.geometry.dispose();
          entry.material.dispose();
          if (entry.wireOverlay) {
            entry.wireOverlay.geometry.dispose();
            (entry.wireOverlay.material as THREE.Material).dispose();
          }
        }
        for (const tex of stateObj.activeTextures) {
          tex.dispose();
        }
        stateObj.meshEntries = [];
        stateObj.activeTextures = [];
        stateObj.nodeGroups.clear();
        while (modelRoot.children.length > 0) {
          modelRoot.remove(modelRoot.children[0]);
        }
      },
      nodeGroups: new Map<
        number,
        {
          group: THREE.Group;
          bindPos: THREE.Vector3;
          bindQuat: THREE.Quaternion;
          bindScale: THREE.Vector3;
        }
      >(),
      meshEntries: [] as {
        subMeshId: string;
        materialSlot: number;
        mesh: THREE.Mesh;
        wireOverlay: THREE.LineSegments | null;
        material: THREE.MeshStandardMaterial;
      }[],
      activeTextures: [] as THREE.CanvasTexture[],
    };
    sceneRef.current = stateObj;

    // Cancel camera framing transition when the user grabs the controls
    const onControlStart = () => {
      transitionActive = false;
    };
    const onControlChange = () => {
      requestRender();
    };
    controls.addEventListener('start', onControlStart);
    controls.addEventListener('change', onControlChange);

    // Click-to-select sub-mesh (ignore drags)
    let downX = 0;
    let downY = 0;
    const onPointerDown = (e: PointerEvent) => {
      downX = e.clientX;
      downY = e.clientY;
    };
    const onPointerUp = (e: PointerEvent) => {
      if (Math.hypot(e.clientX - downX, e.clientY - downY) > 5) return;
      const rect = renderer.domElement.getBoundingClientRect();
      _pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      _pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
      _raycaster.setFromCamera(_pointer, camera);
      const targets = stateObj.meshEntries.map((m) => m.mesh);
      const hits = _raycaster.intersectObjects(targets, false);
      if (hits.length > 0) {
        const subId = hits[0].object.userData.subMeshId as string | undefined;
        if (subId) onSelectRef.current(subId);
      }
    };
    renderer.domElement.addEventListener('pointerdown', onPointerDown);
    renderer.domElement.addEventListener('pointerup', onPointerUp);

    // WebGL context safety
    const onContextLost = (e: Event) => {
      e.preventDefault();
      setContextLost(true);
    };
    const onContextRestored = () => {
      setContextLost(false);
      requestRender();
    };
    renderer.domElement.addEventListener('webglcontextlost', onContextLost);
    renderer.domElement.addEventListener('webglcontextrestored', onContextRestored);

    // Resize observer
    const resizeObs = new ResizeObserver(() => {
      if (!container || isDisposed) return;
      const w = Math.max(1, container.clientWidth);
      const h = Math.max(1, container.clientHeight);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h, false);
      requestRender();
    });
    resizeObs.observe(container);

    if (!isSoftwareGl) {
      renderer.compile(scene, camera);
    }
    requestRender();

    return () => {
      isDisposed = true;
      cancelAnimationFrame(frameId);
      clearTimeout(frameId);
      resizeObs.disconnect();
      controls.removeEventListener('start', onControlStart);
      controls.removeEventListener('change', onControlChange);
      controls.dispose();
      renderer.domElement.removeEventListener('pointerdown', onPointerDown);
      renderer.domElement.removeEventListener('pointerup', onPointerUp);
      renderer.domElement.removeEventListener('webglcontextlost', onContextLost);
      renderer.domElement.removeEventListener('webglcontextrestored', onContextRestored);
      stateObj.disposeModelGroup();
      gridHelper.geometry.dispose();
      if (Array.isArray(gridHelper.material)) {
        gridHelper.material.forEach((m) => m.dispose());
      } else {
        gridHelper.material.dispose();
      }
      axesHelper.geometry.dispose();
      (axesHelper.material as THREE.Material).dispose();
      shadowDisc.geometry.dispose();
      shadowMat.dispose();
      shadowTex.dispose();
      envTex.dispose();
      renderer.dispose();
      try {
        renderer.forceContextLoss();
      } catch {
        // Ignore if context is already lost
      }
      if (renderer.domElement.parentNode === container) {
        container.removeChild(renderer.domElement);
      }
      sceneRef.current = null;
    };
  }, []);

  // Rebuild geometry whenever model or sub-mesh probe parameters change
  useEffect(() => {
    const st = sceneRef.current;
    if (!st) return;

    st.disposeModelGroup();

    const contentGroup = new THREE.Group();
    if (settings.modelAxis === 'zup_neg') {
      contentGroup.rotation.x = -Math.PI / 2;
    } else if (settings.modelAxis === 'zup_pos') {
      contentGroup.rotation.x = Math.PI / 2;
    } else {
      contentGroup.rotation.x = 0;
    }
    st.modelRoot.add(contentGroup);

    // Build real hierarchical THREE.Group skeleton when container provides node tree
    const hasSkeleton = Array.isArray(model.skeletonNodes) && model.skeletonNodes.length > 0;
    if (hasSkeleton && model.skeletonNodes) {
      for (const node of model.skeletonNodes) {
        const g = new THREE.Group();
        g.name = `Node_${node.index}`;
        const bindPos = new THREE.Vector3(node.pos[0], node.pos[1], node.pos[2]);
        _bindEuler.set(node.rot[0], node.rot[1], node.rot[2], 'ZYX');
        const bindQuat = new THREE.Quaternion().setFromEuler(_bindEuler);
        const bindScale = new THREE.Vector3(node.scale[0], node.scale[1], node.scale[2]);
        g.position.copy(bindPos);
        g.quaternion.copy(bindQuat);
        g.scale.copy(bindScale);
        st.nodeGroups.set(node.index, { group: g, bindPos, bindQuat, bindScale });
      }
      for (const node of model.skeletonNodes) {
        const entry = st.nodeGroups.get(node.index);
        if (!entry) continue;
        const parentEntry =
          node.parentIndex >= 0 && node.parentIndex !== node.index
            ? st.nodeGroups.get(node.parentIndex)
            : undefined;
        let createsCycle = false;
        if (parentEntry) {
          let p: THREE.Object3D | null = parentEntry.group;
          while (p) {
            if (p === entry.group) {
              createsCycle = true;
              break;
            }
            p = p.parent;
          }
        }
        if (parentEntry && !createsCycle) {
          parentEntry.group.add(entry.group);
        } else {
          contentGroup.add(entry.group);
        }
      }
    }

    const overallBox = new THREE.Box3();
    for (const sub of model.subMeshes) {
      const built = sub.directGeometry
        ? {
            positions: sub.directGeometry.positions,
            normals: sub.directGeometry.normals,
            uvs: sub.directGeometry.uvs,
            indices: sub.directGeometry.indices,
          }
        : buildSubMeshGeometryData(model.buffer, sub.probe);

      if (built.positions.length < 9) continue;
      // Skip explicitly indexed sub-meshes that produced zero non-degenerate triangles
      if (
        !sub.directGeometry &&
        sub.probe.indexOffset !== null &&
        sub.probe.indexCount >= 3 &&
        (!built.indices || built.indices.length < 3)
      ) {
        continue;
      }

      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(built.positions, 3));
      if (built.indices && built.indices.length >= 3) {
        geo.setIndex(new THREE.BufferAttribute(built.indices, 1));
      }
      if (built.normals && built.normals.length === built.positions.length) {
        geo.setAttribute('normal', new THREE.BufferAttribute(built.normals, 3));
      } else {
        geo.computeVertexNormals();
      }
      if (built.uvs && built.uvs.length === Math.floor((built.positions.length / 3) * 2)) {
        geo.setAttribute('uv', new THREE.BufferAttribute(built.uvs, 2));
      }
      geo.computeBoundingBox();
      geo.computeBoundingSphere();

      const mat = new THREE.MeshStandardMaterial({
        color: '#b8c4d4',
        roughness: 0.48,
        metalness: 0.25,
        side: settings.doubleSided ? THREE.DoubleSide : THREE.FrontSide,
      });

      const mesh = new THREE.Mesh(geo, mat);
      mesh.castShadow = !st.isSoftwareGl;
      mesh.receiveShadow = !st.isSoftwareGl;
      mesh.userData.subMeshId = sub.id;

      const wireGeo = new THREE.WireframeGeometry(geo);
      const wireMat = new THREE.LineBasicMaterial({
        color: '#60a5fa',
        transparent: true,
        opacity: 0.45,
        depthTest: true,
      });
      const wireOverlay = new THREE.LineSegments(wireGeo, wireMat);
      wireOverlay.visible = settings.wireframeOverlay && settings.shadingMode !== 'wireframe';

      const attachedNode =
        hasSkeleton && sub.nodeIndex !== undefined ? st.nodeGroups.get(sub.nodeIndex) : undefined;
      if (attachedNode) {
        attachedNode.group.add(mesh);
        attachedNode.group.add(wireOverlay);
      } else {
        if (sub.worldMatrix && sub.worldMatrix.length === 16) {
          const m4 = new THREE.Matrix4().fromArray(sub.worldMatrix);
          mesh.applyMatrix4(m4);
          wireOverlay.applyMatrix4(m4);
        }
        contentGroup.add(mesh);
        contentGroup.add(wireOverlay);
      }

      st.meshEntries.push({
        subMeshId: sub.id,
        materialSlot: sub.materialSlot,
        mesh,
        wireOverlay,
        material: mat,
      });
    }

    contentGroup.updateMatrixWorld(true);
    overallBox.setFromObject(contentGroup);

    // Center XZ and seat bottom flush on y=0 reference plane
    st.modelRoot.position.set(0, 0, 0);
    st.modelRoot.scale.setScalar(1);
    if (!overallBox.isEmpty()) {
      overallBox.getCenter(_center);
      overallBox.getSize(_size);
      const maxDim = Math.max(_size.x, _size.y, _size.z, 0.001);
      if (
        Number.isFinite(maxDim) &&
        Number.isFinite(_center.x) &&
        Number.isFinite(_center.z) &&
        Number.isFinite(overallBox.min.y)
      ) {
        // Normalize models comfortably to fit the studio grid, shadow frustum, and axes
        let normScale = 1;
        if (maxDim > 7 || maxDim < 1.2) normScale = 5.5 / maxDim;
        st.modelRoot.scale.setScalar(normScale);
        st.modelRoot.position.set(
          -_center.x * normScale,
          -overallBox.min.y * normScale,
          -_center.z * normScale
        );
      }
    }

    if (animRef.current.clip) {
      st.applyAnimationPose(animRef.current.frame);
    }
    st.frameCurrentModel(true);
    st.requestRender();
  }, [model.id, model.subMeshes, settings.modelAxis]);

  // Apply texture slot bindings and shading/material toggles in place (no geometry rebuild!)
  useEffect(() => {
    const st = sceneRef.current;
    if (!st) return;

    // Dispose previously bound CanvasTextures
    for (const oldTex of st.activeTextures) {
      oldTex.dispose();
    }
    st.activeTextures = [];

    const cache = new Map<string, THREE.CanvasTexture>();
    const useTex = settings.texturesEnabled && settings.shadingMode === 'textured';

    for (const item of st.meshEntries) {
      const boundId = slotMap[item.materialSlot] ?? null;
      const texEntry = boundId ? texturesById.get(boundId) ?? null : null;
      const isActiveSub = item.subMeshId === activeSubMeshId;

      if (useTex && texEntry?.imageData) {
        let gpuTex = cache.get(texEntry.id);
        if (!gpuTex) {
          gpuTex = createCanvasTextureFromImageData(
            texEntry.imageData,
            settings.flipUvY,
            st.maxAniso
          );
          cache.set(texEntry.id, gpuTex);
          st.activeTextures.push(gpuTex);
        }
        item.material.map = gpuTex;
        item.material.color.set('#ffffff');
        item.material.roughness = 0.42;
        item.material.metalness = 0.22;
      } else {
        item.material.map = null;
        item.material.color.set(
          settings.shadingMode === 'wireframe'
            ? '#60a5fa'
            : isActiveSub
            ? '#ced9e8'
            : '#98a6ba'
        );
        item.material.roughness = 0.65;
        item.material.metalness = 0.12;
      }

      const visible = !hiddenSubMeshIds?.has(item.subMeshId);
      item.mesh.visible = visible;
      item.material.wireframe = settings.shadingMode === 'wireframe';
      item.material.side = settings.doubleSided ? THREE.DoubleSide : THREE.FrontSide;
      item.material.alphaTest = settings.alphaCutout ? 0.45 : 0;
      item.material.transparent = false;
      item.material.emissive.set(
        isActiveSub && settings.shadingMode !== 'wireframe' ? '#10233d' : '#000000'
      );
      item.material.needsUpdate = true;

      if (item.wireOverlay) {
        item.wireOverlay.visible =
          visible && settings.wireframeOverlay && settings.shadingMode !== 'wireframe';
        const wMat = item.wireOverlay.material as THREE.LineBasicMaterial;
        wMat.color.set(isActiveSub ? '#60a5fa' : '#8da2be');
        wMat.opacity = isActiveSub ? 0.65 : 0.35;
      }
    }

    st.gridHelper.visible = settings.showGrid;
    st.axesHelper.visible = settings.showAxes;
    st.shadowDisc.visible = settings.showGrid;
    st.requestRender();
  }, [
    model.id,
    model.subMeshes,
    slotMap,
    texturesById,
    settings.shadingMode,
    settings.wireframeOverlay,
    settings.texturesEnabled,
    settings.flipUvY,
    settings.doubleSided,
    settings.alphaCutout,
    settings.modelAxis,
    settings.showGrid,
    settings.showAxes,
    activeSubMeshId,
    hiddenSubMeshIds,
  ]);

  // Apply pose / start or pause animation playback cleanly
  useEffect(() => {
    const st = sceneRef.current;
    if (!st) return;
    animRef.current.lastTickMs = performance.now();
    if (!activeClip) {
      animRef.current.frame = 0;
      st.applyAnimationPose(null);
    } else {
      st.applyAnimationPose(animRef.current.frame);
    }
    st.requestRender();
  }, [model.id, activeClip, isPlaying, loop, playbackSpeed, quatOrder]);

  // Explicit timeline scrub / reset to frame
  useEffect(() => {
    if (!seekRequest) return;
    const st = sceneRef.current;
    if (!st) return;
    animRef.current.frame = seekRequest.frame;
    animRef.current.lastTickMs = performance.now();
    st.applyAnimationPose(activeClip ? seekRequest.frame : null);
    st.requestRender();
  }, [seekRequest, activeClip]);

  // Trigger camera frame when user clicks Reset / Frame
  useEffect(() => {
    if (frameSignal === 0) return;
    sceneRef.current?.frameCurrentModel(false);
  }, [frameSignal]);

  return (
    <div className="relative w-full h-full min-h-[400px] overflow-hidden bg-canvas">
      <div ref={mountRef} className="w-full h-full" />
      {contextLost && (
        <div className="absolute inset-0 z-20 flex items-center justify-center bg-canvas/95 p-6 text-center">
          <div className="border border-line bg-panel px-6 py-5 max-w-sm">
            <p className="text-sm font-semibold text-ink">WebGL context interrupted</p>
            <p className="mt-1.5 text-xs text-ink-muted">
              The graphics context was temporarily lost. Reload the view or toggle another model to restore rendering.
            </p>
          </div>
        </div>
      )}
    </div>
  );
};

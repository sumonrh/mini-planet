import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import novaGlbUrl from './assets/nova.glb?url';
import pipGlbUrl from './assets/pip.glb?url';

/* ============================================================
   LITTLE PLANET — A Pocket Adventure (prototype)
   Single-file tiny-planet exploration game.
   WASD walk · Q run · Space hop · E interact · M globe
   ============================================================ */

const R = 60;
const S = R / 30; // sky, fog and shadow distances scale with the planet
const canvas = document.getElementById('scene');
let renderer;
try {
  renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
} catch (err) {
  const t = document.getElementById('toast');
  t.textContent = '⚠️ 3D unavailable: this browser blocked WebGL. Try Chrome or Edge with hardware acceleration enabled.';
  t.classList.remove('hidden');
  throw err;
}
renderer.setPixelRatio(Math.min(devicePixelRatio, 1.5));
renderer.setSize(innerWidth, innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.shadowMap.autoUpdate = false;
renderer.shadowMap.needsUpdate = true;
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.NeutralToneMapping;
renderer.toneMappingExposure = 1.04;

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x0c2030);

const camera = new THREE.PerspectiveCamera(42, innerWidth / innerHeight, 0.15, 500 * S);
camera.position.set(0, 30 * S, 60 * S);
// Follow-camera distance state must exist before boot calls applySettings().
let followZoom = 0.5; // effective multiplier (settings base × wheel zoom)
let followZoomScale = 1;

// Lightweight post stack: 2× MSAA and tone mapping only.
const composerTarget = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 2 });
const composer = new EffectComposer(renderer, composerTarget);
composer.setPixelRatio(renderer.getPixelRatio());
composer.setSize(innerWidth, innerHeight);
composer.addPass(new RenderPass(scene, camera));
composer.addPass(new OutputPass());

// Shared reactive uniform driving world-space cardstock textures, watercolor
// biome palettes, matte teal paper water, and clean craft-paper sky.
const paperMatUniforms = { uPaper: { value: 0 } };

// Geometry-aware G-buffer (viewNormal * tag, linearDepth) for Papercraft mode:
// tag = 1.0 for solid 3D props (trees, cottages, rocks, animals, hero),
// tag = 0.5 for smooth terrain, and (0,0,0,0) for sky/clouds/water/grass.
// Separating geometry silhouettes from textures/sky gives razor-clean cut-paper
// cream rims and warm sepia ink outlines with zero banding or muddy noise.
const paperGTarget = new THREE.WebGLRenderTarget(1, 1, {
  type: THREE.HalfFloatType,
  minFilter: THREE.NearestFilter,
  magFilter: THREE.NearestFilter,
  depthBuffer: true,
});
function makePaperGMat(tag) {
  return new THREE.ShaderMaterial({
    uniforms: { uTag: { value: tag } },
    side: THREE.DoubleSide,
    vertexShader: `
      #include <common>
      #include <morphtarget_pars_vertex>
      #include <skinning_pars_vertex>
      varying vec3 vViewNormal;
      varying float vLinearDepth;
      void main() {
        #include <beginnormal_vertex>
        #include <morphnormal_vertex>
        #include <skinbase_vertex>
        #include <skinnormal_vertex>
        #include <defaultnormal_vertex>
        vViewNormal = normalize(transformedNormal);
        #include <begin_vertex>
        #include <morphtarget_vertex>
        #include <skinning_vertex>
        #include <project_vertex>
        vLinearDepth = -mvPosition.z;
      }
    `,
    fragmentShader: `
      uniform float uTag;
      varying vec3 vViewNormal;
      varying float vLinearDepth;
      void main() {
        vec3 n = normalize(vViewNormal);
        if (!gl_FrontFacing) n = -n;
        gl_FragColor = vec4(n * uTag, vLinearDepth);
      }
    `,
  });
}
const paperPropGMat = makePaperGMat(1.0);
const paperTerrainGMat = makePaperGMat(0.5);

// Papercraft diorama composite pass: adds the signature scissor-cut cardstock
// look from the reference video — a crisp pale cream paper-core rim right inside
// each prop silhouette, a fine warm sepia ink contour right outside it, and
// delicate fold-crease accents on sharp cardstock corners — while leaving sky,
// clouds, stars, water ripples, and smooth watercolor terrain completely clean.
const PapercraftShader = {
  uniforms: {
    tDiffuse: { value: null },
    tGbuf: { value: null },
    uAmount: { value: 0 },
    uDpr: { value: 1 },
    uTexel: { value: new THREE.Vector2(1 / Math.max(1, innerWidth), 1 / Math.max(1, innerHeight)) },
    uInk: { value: new THREE.Color(0x2b1c11) },
    uPaperRim: { value: new THREE.Color(0xf6eed7) },
  },
  vertexShader: `
    varying vec2 vUv;
    void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
  `,
  fragmentShader: `
    uniform sampler2D tDiffuse;
    uniform sampler2D tGbuf;
    uniform float uAmount;
    uniform float uDpr;
    uniform vec2 uTexel;
    uniform vec3 uInk;
    uniform vec3 uPaperRim;
    varying vec2 vUv;

    float hash21(vec2 p) {
      p = fract(p * vec2(123.34, 456.21));
      p += dot(p, p + 45.32);
      return fract(p.x * p.y);
    }
    float vnoise(vec2 p) {
      vec2 i = floor(p), f = fract(p);
      f = f * f * (3.0 - 2.0 * f);
      return mix(
        mix(hash21(i), hash21(i + vec2(1.0, 0.0)), f.x),
        mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), f.x),
        f.y
      );
    }

    void main() {
      vec3 orig = texture2D(tDiffuse, vUv).rgb;
      if (uAmount < 0.001) {
        gl_FragColor = vec4(orig, 1.0);
        return;
      }

      vec4 gC = texture2D(tGbuf, vUv);
      float lenC = length(gC.rgb);
      float hasGeoC = step(0.001, gC.a);
      float isPropC = step(0.75, lenC);
      float dC = hasGeoC > 0.5 ? gC.a : 10000.0;
      vec3 nC = lenC > 0.05 ? (gC.rgb / lenC) : vec3(0.0, 0.0, 1.0);

      // DPR-normalized 8-tap kernel with weighted coverage for silky anti-aliased lines
      vec2 px = uTexel * (1.12 * max(1.0, uDpr));
      vec2 offs[8];
      offs[0] = vec2( px.x,  0.0);
      offs[1] = vec2(-px.x,  0.0);
      offs[2] = vec2( 0.0,  px.y);
      offs[3] = vec2( 0.0, -px.y);
      offs[4] = vec2( px.x,  px.y) * 0.72;
      offs[5] = vec2(-px.x,  px.y) * 0.72;
      offs[6] = vec2( px.x, -px.y) * 0.72;
      offs[7] = vec2(-px.x, -px.y) * 0.72;

      float rimSum = 0.0;      // weighted coverage for smooth inner cream cut-paper rim
      float inkSum = 0.0;      // weighted coverage for smooth outer warm sepia ink contour
      float creaseInk = 0.0;   // delicate fold-crease line inside props (roofs, rocks, cabins)
      float creaseLight = 0.0; // subtle folded-paper ridge catchlight
      float minPropDist = 10000.0;

      float propDepthThresh = max(0.22, dC * 0.011);

      for (int i = 0; i < 8; i++) {
        float tapW = i < 4 ? 1.0 : 0.707;
        vec4 gN = texture2D(tGbuf, vUv + offs[i]);
        float lenN = length(gN.rgb);
        float hasGeoN = step(0.001, gN.a);
        float isPropN = step(0.75, lenN);
        float dN = hasGeoN > 0.5 ? gN.a : 10000.0;
        vec3 nN = lenN > 0.05 ? (gN.rgb / lenN) : vec3(0.0, 0.0, 1.0);

        if (isPropC > 0.5) {
          // 1) Prop bordering ground or sky -> guaranteed outer cut-paper edge
          if (isPropN < 0.5) {
            float dirBoost = 0.86 + 0.14 * clamp(dot(normalize(offs[i]), normalize(vec2(-0.35, 0.94))), -1.0, 1.0);
            rimSum += tapW * dirBoost;
          } else {
            // 2) Closer prop overlapping a farther prop (stacked pine tiers, overlapping trees)
            float gapFar = dN - dC;
            if (gapFar > propDepthThresh) {
              float w = smoothstep(propDepthThresh, propDepthThresh * 2.0, gapFar);
              rimSum += tapW * w * 0.90;
            } else if (abs(gapFar) <= propDepthThresh) {
              // 3) Sharp internal cardstock folds (cabin walls, roof ridges, folded rocks, bridge)
              float nDiff = 1.0 - max(0.0, dot(nC, nN));
              if (nDiff > 0.24) {
                float cw = smoothstep(0.24, 0.56, nDiff);
                creaseInk = max(creaseInk, cw);
                float upDiff = max(0.0, nC.y - nN.y);
                creaseLight = max(creaseLight, cw * smoothstep(0.12, 0.50, upDiff));
              }
            }
          }
        }

        // Outer sepia ink outline: drawn on ground/sky pixel right outside a prop,
        // OR on a farther prop pixel right behind a closer prop.
        if (isPropN > 0.5) {
          if (isPropC < 0.5) {
            inkSum += tapW;
            minPropDist = min(minPropDist, dN);
          } else {
            float tN = max(0.22, dN * 0.011);
            float gapNear = dC - dN;
            if (gapNear > tN) {
              float ow = smoothstep(tN, tN * 2.0, gapNear);
              inkSum += tapW * ow;
              minPropDist = min(minPropDist, dN);
            }
          }
        }
      }

      // Smooth anti-aliased edge coverage (eliminates jagged 1px stair-stepping)
      float rimHit = smoothstep(0.06, 0.36, rimSum / 6.828);
      float outerInk = smoothstep(0.06, 0.34, inkSum / 6.828);

      // Distance attenuation keeps distant horizon & globe-view trees delicate and clean
      float distAttenC = 1.0 - smoothstep(46.0, 118.0, dC);
      float distAttenInk = 1.0 - smoothstep(50.0, 130.0, minPropDist);

      // Gentle hand-inked pen pressure variation
      float penVar = 0.86 + 0.14 * vnoise(vUv * vec2(260.0, 180.0));

      vec3 col = orig;

      // 1. Subtle warm ivory tabletop paper finish + ultra-fine paper fiber on lit surfaces only
      float lum = dot(col, vec3(0.299, 0.587, 0.114));
      float litMask = smoothstep(0.08, 0.28, lum) * hasGeoC;
      col *= mix(vec3(1.0), vec3(1.022, 1.004, 0.962), litMask * 0.65);
      float fineTooth = (vnoise(vUv * vec2(520.0, 360.0)) - 0.5) * 0.032 * litMask;
      col += fineTooth;

      // 2. Delicate fold creases on props (warm folded highlight + crisp sepia crease)
      col = mix(col, min(col * 1.14 + vec3(0.045, 0.038, 0.022), vec3(1.0)), creaseLight * distAttenC * 0.30);
      col = mix(col, uInk, creaseInk * distAttenC * 0.38 * penVar);

      // 3. Signature scissor-cut pale cream cardstock core rim inside prop silhouettes
      col = mix(col, uPaperRim, rimHit * distAttenC * 0.72);

      // 4. Crisp outer warm sepia ink silhouette contour right outside props
      col = mix(col, uInk, outerInk * distAttenInk * 0.84 * penVar);

      // 5. Soft tabletop corner falloff (gentle, clean, never muddy brown)
      float edgeDist = length((vUv - 0.5) * vec2(1.05, 1.12));
      float vig = smoothstep(0.58, 0.98, edgeDist);
      col *= 1.0 - vig * 0.09;

      gl_FragColor = vec4(mix(orig, col, uAmount), 1.0);
    }
  `,
};
const paperPass = new ShaderPass(PapercraftShader);
// Render-target textures cannot be cloned by UniformsUtils.clone inside ShaderPass,
// so bind paperGTarget.texture directly after construction.
paperPass.uniforms.tGbuf.value = paperGTarget.texture;
paperPass.enabled = false;
composer.addPass(paperPass);
function updatePaperTexel() {
  try {
    const pr = renderer.getPixelRatio();
    const w = Math.max(1, Math.round(innerWidth * pr));
    const h = Math.max(1, Math.round(innerHeight * pr));
    paperPass.uniforms.uTexel.value.set(1 / w, 1 / h);
    paperPass.uniforms.uDpr.value = pr;
    paperGTarget.setSize(w, h);
  } catch { /* headless */ }
}
updatePaperTexel();
let papercraftCam = 0; // 1 in papercraft mode: warm diorama light rig & cardstock visuals

addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
  composer.setPixelRatio(renderer.getPixelRatio());
  composer.setSize(innerWidth, innerHeight);
  updatePaperTexel();
});

// ---------- lights ----------
// Origami diorama rig: warm sunlit key + cool slate-teal shadow bounce so
// every flat paper facet reads cleanly with crisp planar contrast.
const ambientL = new THREE.AmbientLight(0x9bc7cf, 0.55);
scene.add(ambientL);
const hemiLight = new THREE.HemisphereLight(0xeef6e8, 0x365f70, 1.15);
scene.add(hemiLight);
const sun = new THREE.DirectionalLight(0xfff3d4, 2.5);
scene.add(sun);
scene.add(sun.target);
// The shadow frustum follows the traveler: a tight box around the hero keeps
// texel density constant and stops the ground shadow swimming/juddering as
// they walk across the planet (a static planet-wide frustum updated at 20 Hz
// made the contact shadow step behind the feet — the vibration).
const _sunDir = new THREE.Vector3(-26, 43, 32).normalize();
sun.position.copy(_sunDir).multiplyScalar(100);
sun.target.position.set(0, 0, 0);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
sun.shadow.camera.left = -8 * S; sun.shadow.camera.right = 8 * S;
sun.shadow.camera.top = 8 * S; sun.shadow.camera.bottom = -8 * S;
sun.shadow.camera.near = 60; sun.shadow.camera.far = 140;
sun.shadow.camera.updateProjectionMatrix();
sun.shadow.bias = -0.00015;
sun.shadow.normalBias = 0.05;
function followSunToHero() {
  sun.position.copy(player.position).addScaledVector(_sunDir, 100);
  sun.target.position.copy(player.position);
  sun.target.updateMatrixWorld();
}

// Deep-space backdrop: the planet floats in the same dark teal night as the
// reference, with only a faint horizon lift for depth. The clock still tints it.
const skyUniforms = {
  uTop: { value: new THREE.Color(0x0a1c2b) },
  uHorizon: { value: new THREE.Color(0x173c42) },
  uSunDir: { value: new THREE.Vector3(0.4, 0.8, 0.25).normalize() },
  uSunCol: { value: new THREE.Color(0xfff3ce) },
  uPaper: paperMatUniforms.uPaper,
};
const skyDome = new THREE.Mesh(
  new THREE.SphereGeometry(400 * S, 40, 24),
  new THREE.ShaderMaterial({
    uniforms: skyUniforms,
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    vertexShader: `
      varying vec3 vDir;
      void main() {
        vDir = position;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform vec3 uTop, uHorizon, uSunCol, uSunDir;
      uniform float uPaper;
      varying vec3 vDir;
      float skyHash(vec2 p) {
        p = fract(p * vec2(127.1, 311.7));
        p += dot(p, p + 34.5);
        return fract(p.x * p.y);
      }
      void main() {
        vec3 d = normalize(vDir);
        float h = clamp(d.y * 0.5 + 0.5, 0.0, 1.0);
        vec3 col = mix(uHorizon, uTop, smoothstep(0.42, 1.0, h));
        float sunDot = max(dot(d, normalize(uSunDir)), 0.0);
        col += uSunCol * (pow(sunDot, 420.0) * 0.8 + pow(sunDot, 18.0) * 0.06 + pow(sunDot, 3.0) * 0.02);
        col = mix(col, uHorizon, smoothstep(0.08, -0.4, d.y) * 0.45);
        if (uPaper > 0.01) {
          // Clean matte slate-indigo construction paper backdrop (no banding, no muddy olive)
          vec3 pTop = mix(vec3(0.055, 0.105, 0.175), vec3(0.11, 0.21, 0.29), smoothstep(0.05, 0.20, uHorizon.g));
          vec3 pHor = mix(vec3(0.10, 0.17, 0.25), vec3(0.19, 0.34, 0.41), smoothstep(0.05, 0.20, uHorizon.g));
          vec3 pCol = mix(pHor, pTop, smoothstep(0.38, 0.96, h));
          pCol += vec3(0.98, 0.92, 0.78) * (pow(sunDot, 160.0) * 0.35 + pow(sunDot, 12.0) * 0.05);
          // Ultra-fine paper tooth dithering eliminates any 8-bit gradient banding
          float tooth = (skyHash(gl_FragCoord.xy * 0.5) - 0.5) * 0.012;
          col = mix(col, pCol + tooth, uPaper);
        }
        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
  })
);
skyDome.userData.noPaperOutline = true;
skyDome.frustumCulled = false;
skyDome.renderOrder = -100;
scene.add(skyDome);

// ---------- helpers ----------
const rand = (a = 1, b) => (b === undefined ? Math.random() * a : a + Math.random() * (b - a));
const V3 = (x = 0, y = 0, z = 0) => new THREE.Vector3(x, y, z);
const UP = V3(0, 1, 0);

function mat(color, opts = {}) {
  return new THREE.MeshStandardMaterial({ color, flatShading: true, roughness: 0.92, metalness: 0.0, ...opts });
}
function smat(color, opts = {}) {
  return new THREE.MeshStandardMaterial({ color, flatShading: true, roughness: 0.92, metalness: 0.0, ...opts });
}
function mesh(geo, material, x = 0, y = 0, z = 0, shadow = true) {
  const m = new THREE.Mesh(geo, material);
  m.position.set(x, y, z);
  if (shadow) { m.castShadow = true; m.receiveShadow = true; }
  return m;
}

// Animated hero parts should cast a ground shadow but not sample their own
// coarse shadow map: that produced crawling dark patches while walking.
function cleanHeroShadows() {
  player.traverse((o) => {
    if (!o.isMesh) return;
    o.receiveShadow = false;
    o.castShadow = true;
  });
}

// Five-point star used by Nova's hair clip, lantern and night sparkles.
function starShapeGeometry(outer = 0.1, inner = 0.045, depth = 0.02) {
  const shape = new THREE.Shape();
  for (let i = 0; i < 10; i++) {
    const a = -Math.PI / 2 + (i * Math.PI) / 5;
    const r = i % 2 ? inner : outer;
    const x = Math.cos(a) * r, y = Math.sin(a) * r;
    if (i === 0) shape.moveTo(x, y); else shape.lineTo(x, y);
  }
  shape.closePath();
  return new THREE.ExtrudeGeometry(shape, { depth, bevelEnabled: false });
}
// Black texture with tiny gold-white stars; used as an emissive map so the
// outfit gets the starry fabric pattern without extra draw calls.
function makeStarMaskTexture() {
  const cv = document.createElement('canvas');
  cv.width = cv.height = 64;
  const c = cv.getContext('2d');
  c.fillStyle = '#000';
  c.fillRect(0, 0, 64, 64);
  c.fillStyle = '#fff';
  for (let i = 0; i < 16; i++) {
    const x = (i * 23 + (i % 3) * 11) % 64, y = (i * 13 + (i % 5) * 9) % 64;
    const r = 1.7 + (i % 3) * 0.7;
    c.beginPath();
    for (let k = 0; k < 10; k++) {
      const a = -Math.PI / 2 + (k * Math.PI) / 5;
      const rr = k % 2 ? r * 0.42 : r;
      const px = x + Math.cos(a) * rr, py = y + Math.sin(a) * rr;
      if (k === 0) c.moveTo(px, py); else c.lineTo(px, py);
    }
    c.closePath();
    c.fill();
  }
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(2, 2);
  return tex;
}
function makeGlowTexture() {
  const cv = document.createElement('canvas');
  cv.width = cv.height = 64;
  const c = cv.getContext('2d');
  const g = c.createRadialGradient(32, 32, 2, 32, 32, 32);
  g.addColorStop(0, 'rgba(255,245,190,1)');
  g.addColorStop(0.25, 'rgba(255,210,100,0.85)');
  g.addColorStop(0.6, 'rgba(255,180,50,0.25)');
  g.addColorStop(1, 'rgba(255,160,30,0)');
  c.fillStyle = g;
  c.fillRect(0, 0, 64, 64);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}
const DEG = Math.PI / 180;
function latLonToVec3(latDeg, lonDeg, h = 0) {
  const lat = latDeg * DEG, lon = lonDeg * DEG;
  const c = Math.cos(lat);
  return V3(c * Math.cos(lon) * (R + h), Math.sin(lat) * (R + h), c * Math.sin(lon) * (R + h));
}
function orientOnSphere(obj, pos, yaw = 0) {
  const n = pos.clone().normalize();
  obj.position.copy(pos);
  obj.quaternion.setFromUnitVectors(UP, n);
  obj.rotateY(yaw);
  return n;
}

// ---------- animal craft room: textures, one animator, shared bird parts ----------
// Small procedural canvas maps add fur/feather/wool detail without any asset files.
const _texCache = new Map();
const cssColor = (col) => (typeof col === 'number' ? '#' + col.toString(16).padStart(6, '0') : col);
function noiseTex(key, base, tones, opt = {}) {
  if (_texCache.has(key)) return _texCache.get(key);
  const sz = opt.size || 128;
  const cv = document.createElement('canvas');
  cv.width = sz; cv.height = sz;
  const c = cv.getContext('2d');
  const { n = 180, rMin = 1.2, rMax = 3.2, aMin = 0.12, aMax = 0.4, pattern = null } = opt;
  const sc = sz / 64;
  c.fillStyle = cssColor(base); c.fillRect(0, 0, sz, sz);
  if (pattern === 'bark' || pattern === 'wood') {
    for (let i = 0; i < n; i++) {
      c.fillStyle = cssColor(tones[(Math.random() * tones.length) | 0]);
      c.globalAlpha = aMin + Math.random() * (aMax - aMin);
      const x = Math.random() * sz, y = Math.random() * sz;
      const w = (pattern === 'bark' ? rand(1.2, 3.2) : rand(1.0, 2.2)) * sc;
      const h = (pattern === 'bark' ? rand(12, 34) : rand(18, 42)) * sc;
      c.fillRect(x, y, w, h);
      if (y + h > sz) c.fillRect(x, y - sz, w, h);
    }
  } else if (pattern === 'birch') {
    for (let i = 0; i < 42; i++) {
      c.fillStyle = cssColor(tones[i % tones.length]);
      c.globalAlpha = 0.35 + Math.random() * 0.45;
      const x = Math.random() * sz, y = Math.random() * sz;
      const w = rand(5, 18) * sc, h = rand(1.0, 2.6) * sc;
      c.fillRect(x, y, w, h);
    }
  } else if (pattern === 'stripes') {
    for (let i = 0; i < n; i++) {
      c.fillStyle = cssColor(tones[(Math.random() * tones.length) | 0]);
      c.globalAlpha = 0.14 + Math.random() * 0.2;
      c.beginPath(); c.arc(Math.random() * sz, Math.random() * sz, rand(1.2, 3.5) * sc, 0, Math.PI * 2); c.fill();
    }
    c.fillStyle = cssColor(opt.stripeColor || '#1e120b');
    c.globalAlpha = 0.88;
    for (let y = 4; y < sz; y += 13 * sc) {
      c.beginPath();
      c.moveTo(0, y);
      for (let x = 0; x <= sz; x += 12) {
        c.lineTo(x, y + Math.sin(x * 0.18 + y) * 3.5 * sc);
      }
      c.lineWidth = rand(2.2, 4.2) * sc;
      c.strokeStyle = c.fillStyle;
      c.stroke();
    }
  } else if (pattern === 'giraffe') {
    c.fillStyle = '#efe0b8'; c.fillRect(0, 0, sz, sz);
    const cols = 6, rows = 6, cw = sz / cols, ch = sz / rows;
    for (let gx = 0; gx < cols; gx++) for (let gy = 0; gy < rows; gy++) {
      c.fillStyle = cssColor(tones[(gx * 3 + gy * 5) % tones.length]);
      c.globalAlpha = 0.9;
      const cx = (gx + 0.5) * cw + rand(-2.5, 2.5), cy = (gy + 0.5) * ch + rand(-2.5, 2.5);
      const rx = cw * rand(0.32, 0.42), ry = ch * rand(0.32, 0.42);
      c.beginPath();
      for (let k = 0; k < 6; k++) {
        const a = (k / 6) * Math.PI * 2 + rand(-0.2, 0.2);
        const px = cx + Math.cos(a) * rx, py = cy + Math.sin(a) * ry;
        if (k === 0) c.moveTo(px, py); else c.lineTo(px, py);
      }
      c.closePath(); c.fill();
    }
  } else if (pattern === 'stone') {
    for (let i = 0; i < 36; i++) {
      c.fillStyle = cssColor(tones[(Math.random() * tones.length) | 0]);
      c.globalAlpha = 0.25 + Math.random() * 0.35;
      const w = rand(10, 22) * sc, h = rand(6, 12) * sc;
      const x = Math.random() * sz, y = Math.random() * sz;
      c.fillRect(x, y, w, h);
    }
    for (let i = 0; i < n; i++) {
      c.fillStyle = cssColor(tones[(Math.random() * tones.length) | 0]);
      c.globalAlpha = aMin + Math.random() * (aMax - aMin);
      c.beginPath(); c.arc(Math.random() * sz, Math.random() * sz, rand(rMin, rMax) * sc, 0, Math.PI * 2); c.fill();
    }
  } else {
    for (let i = 0; i < n; i++) {
      c.fillStyle = cssColor(tones[(Math.random() * tones.length) | 0]);
      c.globalAlpha = aMin + Math.random() * (aMax - aMin);
      const r = (rMin + Math.random() * (rMax - rMin)) * sc;
      c.beginPath();
      c.ellipse(Math.random() * sz, Math.random() * sz, r * 1.35, r * 0.72, Math.random() * Math.PI, 0, Math.PI * 2);
      c.fill();
    }
  }
  c.globalAlpha = 1;
  const t = new THREE.CanvasTexture(cv);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = 4;
  _texCache.set(key, t);
  return t;
}
function furM(key, base, tones, opt = {}) {
  if (opt.pattern === 'birch' || opt.pattern === 'stripes' || opt.pattern === 'giraffe') {
    const tex = noiseTex(key, base, tones, { ...opt, size: 128 });
    tex.minFilter = THREE.NearestFilter;
    tex.magFilter = THREE.NearestFilter;
    tex.generateMipmaps = false;
    return mat(0xffffff, { map: tex, roughness: opt.roughness ?? 0.93, metalness: 0.0 });
  }
  return mat(base, { roughness: opt.roughness ?? 0.93, metalness: 0.0 });
}
const _roofCache = new Map();
function checkerRoofM(colA = 0x345c58, colB = 0x4c7c73, tilesX = 6, tilesY = 6, repeat = 0.52) {
  const key = `roof_${colA}_${colB}_${tilesX}_${tilesY}_${repeat}`;
  if (_roofCache.has(key)) return _roofCache.get(key);
  const cv = document.createElement('canvas');
  cv.width = tilesX * 16; cv.height = tilesY * 16;
  const c = cv.getContext('2d');
  const ca = new THREE.Color(colA), cb = new THREE.Color(colB), cc = ca.clone().lerp(cb, 0.35);
  for (let y = 0; y < tilesY; y++) {
    for (let x = 0; x < tilesX; x++) {
      const alt = (x + y) % 2 === 0;
      const tone = alt ? ca : ((x * 7 + y * 13) % 5 === 0 ? cc : cb);
      c.fillStyle = '#' + tone.getHexString();
      c.fillRect(x * 16, y * 16, 16, 16);
    }
  }
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeat, repeat);
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.generateMipmaps = false;
  const m = mat(0xffffff, { map: tex, roughness: 0.92, metalness: 0.0 });
  _roofCache.set(key, m);
  return m;
}
// One animator drives every land animal. Builders stash joints in userData.anim:
// legs (hip pivots), head, tail, body, ears, wings + gait tunables.
// move01: 0 = standing, 1 = full trot. Models face +Z unless headAxis/legAxis say 'z'.
function animateAnimal(g, t, move01, dt) {
  const an = g.userData.anim;
  if (!an) return;
  const m = Math.min(1, Math.max(0, move01));
  if (an.ph === undefined) an.ph = rand(Math.PI * 2);
  an.phase = (an.phase || 0) + dt * (an.cadence || 7) * (0.35 + 0.65 * m);
  const s = Math.sin(an.phase), c = Math.cos(an.phase);
  const amp = (an.amp || 0.5) * (0.16 + 0.84 * m);
  if (an.legs) for (let i = 0; i < an.legs.length; i++) {
    const swing = (i === 0 || i === 3 ? 1 : -1) * s * amp; // diagonal pairs
    if (an.legAxis === 'z') an.legs[i].rotation.z = swing; else an.legs[i].rotation.x = swing;
  }
  if (an.body) {
    if (an.bodyY === undefined) an.bodyY = an.body.position.y;
    an.body.position.y = an.bodyY + Math.abs(c) * (an.bodyBob || 0.05) * m + Math.sin(t * 1.7 + an.ph) * 0.012;
  }
  if (an.head) {
    const nibble = Math.pow(Math.max(0, Math.sin(t * (an.grazeSpeed || 1.2) + an.ph)), 3);
    const graze01 = (1 - m) * (0.3 + 0.7 * nibble);
    const pitch = (an.graze || 0) * graze01 + 0.05 * Math.sin(t * 1.1 + an.ph) * (1 - m);
    if (an.headAxis === 'z') an.head.rotation.z = -pitch; else an.head.rotation.x = pitch;
    an.head.rotation.y = Math.sin(t * 0.7 + an.ph * 2) * 0.15 * (1 - 0.5 * m);
    if (an.headDrop) { // dip the whole neck down to the grass
      if (an.headY === undefined) an.headY = an.head.position.y;
      an.head.position.y = an.headY - an.headDrop * graze01;
    }
  }
  if (an.tail) {
    an.tail.rotation.y = Math.sin(t * (an.tailSpeed || 3) + an.ph) * (an.tailAmp || 0.4) * (0.45 + 0.55 * m);
    if (an.tailLift !== undefined) an.tail.rotation.z = an.tailLift + Math.sin(t * 2.1 + an.ph) * 0.08;
  }
  if (an.ears && an.earBase) for (let i = 0; i < an.ears.length; i++) {
    const flick = Math.max(0, Math.sin(t * 0.9 + an.ph * 3 + i * 1.7));
    an.ears[i].rotation.z = an.earBase[i] + flick * 0.22;
  }
  if (an.wings) for (const w of an.wings) {
    w.rotation.z = (w.userData.base || 0) + Math.sin(t * (an.flap || 11) + an.ph) * (an.flapAmp || 0.12) * (0.3 + 0.7 * m);
  }
}
// shared two-segment bird wing (extends along ±X, so a flap is rotation.z)
function birdWing(side, span, chord, wingM) {
  const shoulder = new THREE.Group();
  shoulder.add(mesh(new THREE.BoxGeometry(span * 0.52, 0.05, chord), wingM, side * span * 0.26, 0, 0, false));
  const elbow = new THREE.Group(); elbow.position.x = side * span * 0.52;
  const outer = mesh(new THREE.BoxGeometry(span * 0.48, 0.04, chord * 0.62), wingM, side * span * 0.24, 0, -chord * 0.14, false);
  outer.rotation.y = side * 0.16; // swept wingtip
  elbow.add(outer);
  shoulder.add(elbow);
  shoulder.userData.side = side;
  return shoulder;
}
function wingFlap(w, f) { w.rotation.z = w.userData.side * f; }
// shared bird body kit (gulls + seabirds): capsule torso, head, beak, fan tail, two wings
function makeBirdMesh(s, bodyCol, wingCol, tones) {
  const g = new THREE.Group();
  const bodyM = furM('bird' + bodyCol, bodyCol, tones, { n: 70, rMin: 1, rMax: 2.4, aMax: 0.28 });
  const wingM = mat(wingCol, { side: THREE.DoubleSide });
  const body = new THREE.Group(); g.add(body);
  const torso = mesh(new THREE.CapsuleGeometry(0.12 * s, 0.34 * s, 4, 10), bodyM, 0, 0, -0.02 * s, false);
  torso.rotation.x = Math.PI / 2; body.add(torso);
  body.add(mesh(new THREE.SphereGeometry(0.12 * s, 10, 8), bodyM, 0, 0.05 * s, 0.23 * s, false));
  const beak = mesh(new THREE.ConeGeometry(0.045 * s, 0.16 * s, 6), mat(0xe8a33d), 0, 0.03 * s, 0.37 * s, false);
  beak.rotation.x = Math.PI / 2; body.add(beak);
  for (const sx of [-1, 1])
    body.add(mesh(new THREE.SphereGeometry(0.024 * s, 6, 5), mat(0x191512), sx * 0.06 * s, 0.08 * s, 0.3 * s, false));
  const tail = mesh(new THREE.ConeGeometry(0.1 * s, 0.3 * s, 5), wingM, 0, 0.01 * s, -0.3 * s, false);
  tail.rotation.x = -Math.PI / 2; body.add(tail);
  const wl = birdWing(1, 1.5 * s, 0.38 * s, wingM);
  const wr = birdWing(-1, 1.5 * s, 0.38 * s, wingM);
  body.add(wl, wr);
  return { g, body, wl, wr };
}
// Seven worlds: compact polar Northlight + Clover Fields mountain range + six equatorial sectors
// + organic Mangrove Delta & Golden Savannah continents + Mountain-to-Sea Great River.
function arcticEdge(lon) {
  return 0.72 + 0.018 * Math.sin(lon * 0.11 + 0.5) + 0.01 * Math.cos(lon * 0.27);
}
function cloverMountainFactor(lat, lon) {
  const lat0 = Math.asin(THREE.MathUtils.clamp(arcticEdge(lon), -1, 1)) / DEG - 2.2;
  const latEnv = THREE.MathUtils.smoothstep(7.2 - Math.abs(lat - lat0), 0, 5.2);
  if (latEnv <= 1e-4) return 0;
  const lonEnv = THREE.MathUtils.smoothstep(lon, 2, 10) * (1 - THREE.MathUtils.smoothstep(lon, 54, 64));
  if (lonEnv <= 1e-4) return 0;
  const ridge = 0.55 + 0.45 * Math.pow(0.5 + 0.5 * Math.sin(lon * 0.31 + 0.6) * Math.cos((lat - lat0) * 0.28), 1.4);
  const pass = 0.25 + 0.75 * THREE.MathUtils.smoothstep(Math.hypot(lat - 41.5, lon - 23.3), 1.5, 6.5);
  return latEnv * lonEnv * ridge * pass;
}
const RIVER_SOURCE_LAT = 41.5;
const RIVER_MOUTH_LAT = -47.5;
function riverCenterLon(lat) {
  const t = THREE.MathUtils.clamp((RIVER_SOURCE_LAT - lat) / (RIVER_SOURCE_LAT - RIVER_MOUTH_LAT), 0, 1);
  return 25.0 - 10.5 * Math.sin(t * Math.PI * 1.12) + 14.0 * t * t + 1.8 * Math.sin(lat * 0.11 + 0.5);
}
function riverCenterSlope(lat) {
  const e = 0.25;
  return (riverCenterLon(lat + e) - riverCenterLon(lat - e)) / (2 * e);
}
function riverHalfWidth(lat) {
  if (lat > RIVER_SOURCE_LAT + 1 || lat < RIVER_MOUTH_LAT - 2) return 0;
  const source = THREE.MathUtils.smoothstep(RIVER_SOURCE_LAT - lat, -0.5, 3.0);
  const endFade = 1 - THREE.MathUtils.smoothstep(RIVER_MOUTH_LAT - lat, 0, 2.0);
  if (source <= 0 || endFade <= 0) return 0;
  const latR = lat * DEG;
  const cosLat = Math.max(0.26, Math.cos(latR));
  const degPerUnit = 57.2957795 / (R * cosLat);
  const slope = riverCenterSlope(lat);
  const bankScale = Math.sqrt(1 + Math.pow(slope * cosLat, 2));
  const baseWorldW = THREE.MathUtils.lerp(1.15, 2.25, THREE.MathUtils.smoothstep(RIVER_SOURCE_LAT - lat, 0, 22));
  const mouth = 1.65 * THREE.MathUtils.smoothstep(-lat, 41.0, 47.5);
  return Math.max(0, (baseWorldW * degPerUnit * bankScale + mouth) * source * endFade);
}
const _MANGROVE_LOBES = [
  [-19, 23, 14], [-31, 30, 16], [-37, 42, 13],
].map(([la, lo, r]) => ({ c: latLonToVec3(la, lo, 0).normalize(), r }));
const _SAVANNAH_LOBES = [
  [-38, 86, 16], [-44, 112, 18], [-40, 138, 15],
].map(([la, lo, r]) => ({ c: latLonToVec3(la, lo, 0).normalize(), r }));
function smin(a, b, k = 4.5) {
  const h = THREE.MathUtils.clamp(0.5 + 0.5 * (b - a) / k, 0, 1);
  return THREE.MathUtils.lerp(b, a, h) - k * h * (1 - h);
}
function coastWarp(n) {
  return 3.2 * Math.sin(n.x * 7.1 + n.z * 5.3)
    + 2.1 * Math.cos(n.y * 8.4 - n.x * 6.2)
    + 1.3 * Math.sin(n.z * 11.7 + n.y * 9.5);
}
function lobeMargin(n, lobes) {
  let d = 999;
  for (const L of lobes) {
    const ang = Math.acos(THREE.MathUtils.clamp(n.dot(L.c), -1, 1)) / DEG - L.r;
    d = d > 900 ? ang : smin(d, ang, 4.5);
  }
  return -(d - coastWarp(n) * 0.45);
}
function mangroveMargin(n) { return lobeMargin(n, _MANGROVE_LOBES); }
function savannahMargin(n) { return lobeMargin(n, _SAVANNAH_LOBES); }
function warpedEqLon(lat, lon) {
  // Subtle organic wave on equatorial sector lines (dampened near farm/oasis lon 62)
  const nearHome = 1.0 - 0.65 * Math.exp(-Math.pow((lon - 62) / 10, 2));
  const w = (1.6 * Math.sin(lat * 0.15 + 0.4) + 0.75 * Math.cos(lat * 0.33 - 0.8)) * nearHome;
  return ((lon + w) % 360 + 360) % 360;
}
function biomeAt(n) {
  const lat = Math.asin(THREE.MathUtils.clamp(n.y, -1, 1)) / DEG;
  let lon = Math.atan2(n.z, n.x) / DEG;
  if (lon < 0) lon += 360;
  if (n.y > arcticEdge(lon)) return 'arctic';
  if (lat <= RIVER_SOURCE_LAT + 0.5 && lat >= RIVER_MOUTH_LAT - 1) {
    const rc = riverCenterLon(lat), rw = riverHalfWidth(lat);
    if (rw > 0.1 && Math.abs(lon - rc) <= rw) return 'river';
  }
  if (n.y < -0.18) {
    if (mangroveMargin(n) > 0) return 'mangrove';
    if (savannahMargin(n) > 0) return 'savannah';
  }
  const lagoonEdge = -0.32 + 0.016 * Math.sin(lon * 0.13 - 0.4) + 0.008 * Math.cos(lon * 0.31);
  if (n.y < lagoonEdge) return 'lagoon';
  const wl = warpedEqLon(lat, lon);
  if (wl < 62) return 'farm';      // Clover Fields
  if (wl < 128) return 'oasis';    // Sunstone Oasis
  if (wl < 178) return 'forest';   // Fernwood
  if (wl < 258) return 'reef';     // Tideglass Lagoon
  if (wl < 298) return 'cove';     // Shell Cove
  return 'volcano';                // Ember Heights
}
// Smooth normalized biome weights for seamless elevation & color transitions.
const _EQ_SECTORS = [
  { id: 'farm', a: 0, b: 62 },
  { id: 'oasis', a: 62, b: 128 },
  { id: 'forest', a: 128, b: 178 },
  { id: 'reef', a: 178, b: 258 },
  { id: 'cove', a: 258, b: 298 },
  { id: 'volcano', a: 298, b: 360 },
];
function biomeWeights(n) {
  const lat = Math.asin(THREE.MathUtils.clamp(n.y, -1, 1)) / DEG;
  let lon = Math.atan2(n.z, n.x) / DEG;
  if (lon < 0) lon += 360;
  const w = {};
  const addW = (k, v) => { if (v > 1e-4) w[k] = (w[k] || 0) + v; };

  // 1) Compact Arctic polar cap smooth transition
  const ae = arcticEdge(lon);
  const arcticW = THREE.MathUtils.smoothstep(n.y, ae - 0.055, ae + 0.055);
  addW('arctic', arcticW);
  const nonArctic = 1 - arcticW;
  if (nonArctic <= 1e-4) return w;

  // 2) Mountain-to-sea Great River mask (flows through Clover Fields -> Mangrove Delta -> Sea)
  let riverFrac = 0;
  if (lat <= RIVER_SOURCE_LAT + 1 && lat >= RIVER_MOUTH_LAT - 2) {
    const rc = riverCenterLon(lat), rw = riverHalfWidth(lat);
    if (rw > 0.05) {
      const dRiver = Math.abs(lon - rc);
      const bankSoft = Math.max(0.3, rw * 0.34);
      const source = THREE.MathUtils.smoothstep(RIVER_SOURCE_LAT - lat, -0.5, 3.0);
      const endFade = 1 - THREE.MathUtils.smoothstep(RIVER_MOUTH_LAT - lat, 0, 2.0);
      riverFrac = (1 - THREE.MathUtils.smoothstep(dRiver, rw - bankSoft * 0.5, rw + bankSoft)) * source * endFade;
    }
  }
  const riverW = nonArctic * riverFrac;
  addW('river', riverW);
  const rem = nonArctic - riverW;
  if (rem <= 1e-4) return w;

  // 3) Organic Mangrove Delta & Golden Savannah continents
  const southMask = THREE.MathUtils.smoothstep(-n.y, 0.14, 0.30);
  const mangroveW = rem * southMask * THREE.MathUtils.smoothstep(mangroveMargin(n), -2.5, 2.5);
  addW('mangrove', mangroveW);
  const remAfterM = rem - mangroveW;
  const savannahW = remAfterM * southMask * THREE.MathUtils.smoothstep(savannahMargin(n), -2.5, 2.5);
  addW('savannah', savannahW);
  const rem2 = remAfterM - savannahW;
  if (rem2 <= 1e-4) return w;

  // 4) Southern ocean lagoon vs equatorial belt
  const lagoonEdge = -0.32 + 0.016 * Math.sin(lon * 0.13 - 0.4) + 0.008 * Math.cos(lon * 0.31);
  const lagoonW = rem2 * THREE.MathUtils.smoothstep(lagoonEdge + 0.055 - n.y, 0, 0.11);
  addW('lagoon', lagoonW);
  const eqMask = rem2 - lagoonW;
  if (eqMask <= 1e-4) return w;

  // 5) Smoothly blended equatorial sectors (~8° cross-fade across each border)
  const wl = warpedEqLon(lat, lon);
  const halfBlend = 4.2;
  let eqSum = 0;
  const eqTmp = [];
  for (const s of _EQ_SECTORS) {
    let dA = wl - s.a; if (dA < -180) dA += 360; if (dA > 180) dA -= 360;
    let dB = s.b - wl; if (dB < -180) dB += 360; if (dB > 180) dB -= 360;
    const f = THREE.MathUtils.smoothstep(dA, -halfBlend, halfBlend)
            * THREE.MathUtils.smoothstep(dB, -halfBlend, halfBlend);
    if (f > 1e-4) { eqTmp.push([s.id, f]); eqSum += f; }
  }
  if (eqSum > 0) {
    for (const [id, f] of eqTmp) addW(id, eqMask * (f / eqSum));
  } else {
    addW('farm', eqMask);
  }
  return w;
}
const BIOME_META = {
  farm: { code: 'FARM · 02', name: 'Clover Fields', desc: 'A little care makes a world of difference.' },
  oasis: { code: 'DESERT · 03', name: 'Sunstone Oasis', desc: 'A quiet green secret among the golden dunes.' },
  forest: { code: 'FOREST · 01', name: 'Fernwood', desc: 'Every great adventure starts with a small step.' },
  reef: { code: 'LAGOON · 05', name: 'Tideglass Lagoon', desc: 'Clear turquoise shallows encircling the lighthouse isle.' },
  cove: { code: 'BEACH · 04', name: 'Shell Cove', desc: 'Leave only tiny footprints.' },
  volcano: { code: 'VOLCANO · 06', name: 'Ember Heights', desc: 'Even a sleeping mountain has stories to tell.' },
  arctic: { code: 'ARCTIC · 07', name: 'Northlight', desc: 'The quietest places hold the brightest wonders.' },
  savannah: { code: 'SAVANNAH · 08', name: 'Golden Savannah', desc: 'The grass remembers every hoofbeat.' },
  river: { code: 'RIVER · 09', name: 'The Great River', desc: 'From alpine snows through green fields to the sea.' },
  mangrove: { code: 'MANGROVE · 10', name: 'Mangrove Delta', desc: 'Roots in the water, secrets in the shade.' },
  lagoon: { code: 'BEACH · 04', name: 'Shell Cove', desc: 'Leave only tiny footprints.' },
};

// ---------- animated registries (declared early: stars/farm blocks push during eval) ----------
const tickers = []; // fn(t, dt)
const nightLights = []; // {l, base} — lanterns/windows glow harder at night
const interactables = [];
const ambientWanderers = [];
let ambientHuntSeq = 0;
const occluders = []; // tall structures the follow camera must not clip through
const camRay = new THREE.Raycaster();
function addInteract(def) { interactables.push({ radius: 3.6, ...def }); }

// ---------- stars (layered field + milky way + shooting stars) ----------
const starLayers = [];
function makeStarLayer(count, size, opacity, colors) {
  const g = new THREE.BufferGeometry();
  const pts = new Float32Array(count * 3);
  const cols = new Float32Array(count * 3);
  const c = new THREE.Color();
  for (let i = 0; i < count; i++) {
    const v = V3(rand(-1, 1), rand(-1, 1), rand(-1, 1)).normalize().multiplyScalar(rand(150, 230) * S);
    pts[i * 3] = v.x; pts[i * 3 + 1] = v.y; pts[i * 3 + 2] = v.z;
    c.setHex(colors[(Math.random() * colors.length) | 0]);
    cols[i * 3] = c.r; cols[i * 3 + 1] = c.g; cols[i * 3 + 2] = c.b;
  }
  g.setAttribute('position', new THREE.BufferAttribute(pts, 3));
  g.setAttribute('color', new THREE.BufferAttribute(cols, 3));
  const p = new THREE.Points(g, new THREE.PointsMaterial({
    size, vertexColors: true, transparent: true, opacity,
    blending: THREE.AdditiveBlending, depthWrite: false, sizeAttenuation: true, fog: false,
  }));
  p.frustumCulled = false;
  scene.add(p);
  starLayers.push({ pts: p, base: opacity, size, ph: rand(Math.PI * 2) });
  return p;
}
makeStarLayer(1000, 0.9 * S, 0.75, [0xbfd9e8, 0xffffff, 0x9fc4e8]); // far dust
makeStarLayer(450, 1.5 * S, 0.85, [0xffffff, 0xffe9c4, 0xc4d9ff]); // bright stars
makeStarLayer(90, 2.4 * S, 0.9, [0xffffff, 0xffd9a3]); // heroes
// milky way band along a tilted great circle
{
  const n = V3(0.4, 1, 0.25).normalize();
  const g = new THREE.BufferGeometry();
  const N = 750, pts = new Float32Array(N * 3), cols = new Float32Array(N * 3);
  const c = new THREE.Color();
  let i = 0, guard = 0;
  while (i < N && guard++ < 20000) {
    const v = V3(rand(-1, 1), rand(-1, 1), rand(-1, 1)).normalize();
    if (Math.abs(v.dot(n)) > 0.13 + Math.random() * 0.1) continue; // keep the band
    v.multiplyScalar(rand(160, 220) * S);
    pts[i * 3] = v.x; pts[i * 3 + 1] = v.y; pts[i * 3 + 2] = v.z;
    c.setHex([0xaac4e8, 0xd9e6ff, 0x8fb0dd][(Math.random() * 3) | 0]);
    cols[i * 3] = c.r; cols[i * 3 + 1] = c.g; cols[i * 3 + 2] = c.b;
    i++;
  }
  g.setAttribute('position', new THREE.BufferAttribute(pts, 3));
  g.setAttribute('color', new THREE.BufferAttribute(cols, 3));
  const p = new THREE.Points(g, new THREE.PointsMaterial({
    size: 1.6 * S, vertexColors: true, transparent: true, opacity: 0,
    blending: THREE.AdditiveBlending, depthWrite: false, sizeAttenuation: true, fog: false,
  }));
  p.frustumCulled = false;
  scene.add(p);
  starLayers.push({ pts: p, base: 0.38, size: 1.6 * S, ph: rand(Math.PI * 2), band: true });
}
// twinkle (size-based, so no fight with updateSky's opacity fade) + band fade + meteors
const meteors = [];
const meteorMat = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.95, blending: THREE.AdditiveBlending, depthWrite: false, fog: false });
let meteorT = 5;
tickers.push((t, dt) => {
  const night = isNight();
  for (const L of starLayers) {
    const target = night ? L.base : 0;
    const m = L.pts.material;
    m.opacity += (target - m.opacity) * Math.min(1, dt * 2);
    if (night) m.size = L.size * (1 + Math.sin(t * 2.2 + L.ph) * 0.14);
  }
  meteorT -= dt;
  if (meteorT <= 0) {
    meteorT = rand(6, 14);
    if (night) {
      const start = V3(rand(-1, 1), rand(0.35, 1), rand(-1, 1)).normalize().multiplyScalar(190 * S);
      const dir = V3(rand(-1, 1), rand(-0.5, -0.12), rand(-1, 1)).normalize();
      const m = new THREE.Mesh(new THREE.BoxGeometry(0.35 * S, 0.35 * S, 14 * S), meteorMat.clone());
      m.position.copy(start);
      m.quaternion.setFromUnitVectors(V3(0, 0, 1), dir.clone().negate());
      m.frustumCulled = false;
      scene.add(m);
      meteors.push({ m, dir, life: 0 });
    }
  }
  for (let i = meteors.length - 1; i >= 0; i--) {
    const mt = meteors[i];
    mt.life += dt;
    mt.m.position.addScaledVector(mt.dir, dt * 90 * S);
    mt.m.material.opacity = Math.max(0, 0.95 * (1 - mt.life / 0.9));
    if (mt.life >= 0.9 || !isNight()) {
      scene.remove(mt.m);
      mt.m.geometry.dispose(); mt.m.material.dispose();
      meteors.splice(i, 1);
    }
  }
});

// ---------- planet surface (smooth blended biomes & sculpted terrain) ----------
function biomeHeightRaw(b, lat, lon, n) {
  if (b === 'arctic') return 0.7 + 0.06 * Math.sin(lon * 0.09 + lat * 0.06);
  if (b === 'lagoon') return -0.9;
  if (b === 'farm') return 0.55 + 0.03 * Math.sin(lon * 0.14 + lat * 0.11);
  if (b === 'oasis') {
    const dune = Math.sin(lon * 0.22 - lat * 0.14) * 0.09 + Math.cos(lon * 0.11 + lat * 0.18) * 0.05;
    return 0.45 + dune;
  }
  if (b === 'forest') return 0.6 + 0.05 * Math.sin(lon * 0.16 - lat * 0.12);
  if (b === 'reef') {
    let dLon = Math.abs(lon - 230);
    if (dLon > 180) dLon = 360 - dLon;
    const d = Math.hypot(lat - 2, dLon);
    const island = 1 - THREE.MathUtils.smoothstep(d, 5.2, 8.2);
    const shelf = 1 - THREE.MathUtils.smoothstep(d, 10.5, 19.5);
    return -0.90 + shelf * 0.62 + island * 0.84;
  }
  if (b === 'cove') return 0.35 + 0.03 * Math.sin(lon * 0.18 + lat * 0.15);
  if (b === 'volcano') return 0.85 + 0.08 * Math.sin(lon * 0.19 + lat * 0.16);
  if (b === 'river') return -0.68;
  if (b === 'savannah') {
    const hills = Math.sin(lon * 0.07 + lat * 0.03) * 0.09 + Math.sin(lon * 0.21 - lat * 0.09) * 0.05;
    return 0.42 + hills;
  }
  if (b === 'mangrove') {
    const creek = Math.sin(lon * 0.12 + lat * 0.06) * Math.cos(lat * 0.09);
    const creekDip = THREE.MathUtils.smoothstep(creek, 0.42, 0.72) * 0.38;
    return 0.19 + 0.06 * Math.sin(lon * 0.09 - lat * 0.05) - creekDip;
  }
  return 0.35;
}
function heightFor(n) {
  const lat = Math.asin(THREE.MathUtils.clamp(n.y, -1, 1)) / DEG;
  let lon = Math.atan2(n.z, n.x) / DEG;
  if (lon < 0) lon += 360;
  const w = biomeWeights(n);
  let h = 0, total = 0;
  for (const k in w) {
    h += biomeHeightRaw(k, lat, lon, n) * w[k];
    total += w[k];
  }
  const baseH = total > 0 ? h / total : 0.35;
  const mElev = cloverMountainFactor(lat, lon) * 3.8 * (1 - (w.river || 0));
  return baseH + mElev;
}
const _tmpCol = new THREE.Color();
const _mixCol = new THREE.Color();
const _shoreSand = new THREE.Color(0xe5cd96);
const _riverMud = new THREE.Color(0x7c7352);
const _riverBankGrass = new THREE.Color(0x5f854d);
function biomeBaseColor(b, lat, lonRad, n, wob, micro, out) {
  if (b === 'arctic') {
    const t = THREE.MathUtils.clamp((n.y - 0.68) * 4.6 + wob * 0.14, 0, 1);
    out.setHex(0xedf2e9).lerp(_mixCol.setHex(0xdfe9e4), t * 0.55);
    if (wob > 0.32) out.lerp(_mixCol.setHex(0xd6e6e4), 0.42);
    else if (micro > 0.25) out.lerp(_mixCol.setHex(0xf5f8f0), 0.48);
    return out;
  }
  if (b === 'lagoon') { out.setHex(0x1b6d80); return out; }
  if (b === 'farm') {
    out.setHex(0x8db84a);
    const g1 = THREE.MathUtils.smoothstep(Math.sin(lonRad * 9 + lat * 0.25), -0.3, 0.7);
    out.lerp(_mixCol.setHex(0x9bc657), g1 * 0.55);
    out.lerp(_mixCol.setHex(0x7ea83f), THREE.MathUtils.smoothstep(micro, 0.1, 0.75) * 0.45);
  } else if (b === 'oasis') {
    out.setHex(0xe2b85e);
    const d1 = THREE.MathUtils.smoothstep(Math.sin(lonRad * 7 - lat * 0.22), -0.2, 0.7);
    out.lerp(_mixCol.setHex(0xebcf7a), d1 * 0.55);
    out.lerp(_mixCol.setHex(0xd4a54a), THREE.MathUtils.smoothstep(wob, 0.15, 0.75) * 0.45);
    out.lerp(_mixCol.setHex(0xf0dc98), THREE.MathUtils.smoothstep(-lat, 4, 14) * 0.45);
  } else if (b === 'forest') {
    out.setHex(0x4ba050);
    out.lerp(_mixCol.setHex(0x3e8d46), THREE.MathUtils.smoothstep(wob, -0.1, 0.65) * 0.55);
    out.lerp(_mixCol.setHex(0x5bb25e), THREE.MathUtils.smoothstep(-wob, 0.1, 0.7) * 0.5);
    out.lerp(_mixCol.setHex(0x357d3e), THREE.MathUtils.smoothstep(micro, 0.2, 0.8) * 0.4);
  } else if (b === 'reef') {
    let dLonI = Math.abs(lonRad / DEG - 230);
    if (dLonI > 180) dLonI = 360 - dLonI;
    const d = Math.hypot(lat - 2, dLonI);
    const shelf = 1 - THREE.MathUtils.smoothstep(d, 9.5, 18.0);
    const isl = 1 - THREE.MathUtils.smoothstep(d, 5.2, 8.4);
    out.setHex(0x1b6d80).lerp(_mixCol.setHex(0x68c4b8), shelf * 0.85);
    out.lerp(_mixCol.setHex(0xe6d6a2), isl * 0.94);
  } else if (b === 'volcano') {
    out.setHex(0x50423a);
    out.lerp(_mixCol.setHex(0x604f45), THREE.MathUtils.smoothstep(wob, 0.05, 0.65) * 0.5);
    out.lerp(_mixCol.setHex(0x42362f), THREE.MathUtils.smoothstep(-wob, 0.05, 0.65) * 0.55);
    const lavaF = THREE.MathUtils.smoothstep(Math.sin(lonRad * 13 + lat * 0.45) * 0.5 + micro * 0.5, 0.55, 0.85);
    out.lerp(_mixCol.setHex(0xea5d24), lavaF * 0.72);
  } else if (b === 'savannah') {
    out.setHex(0xcfa752);
    out.lerp(_mixCol.setHex(0xddb966), THREE.MathUtils.smoothstep(Math.sin(lonRad * 5 + lat * 0.18), -0.2, 0.65) * 0.55);
    out.lerp(_mixCol.setHex(0xbc9442), THREE.MathUtils.smoothstep(wob, 0.1, 0.7) * 0.48);
    out.lerp(_mixCol.setHex(0x9a7836), THREE.MathUtils.smoothstep(micro, 0.25, 0.8) * 0.45);
  } else if (b === 'mangrove') {
    out.setHex(0x4a7850);
    out.lerp(_mixCol.setHex(0x5a885d), THREE.MathUtils.smoothstep(wob, 0.0, 0.65) * 0.48);
    out.lerp(_mixCol.setHex(0x3c6744), THREE.MathUtils.smoothstep(-wob, 0.1, 0.65) * 0.5);
    out.lerp(_mixCol.setHex(0x6e6045), THREE.MathUtils.smoothstep(-micro, 0.2, 0.75) * 0.45);
  } else if (b === 'river') {
    out.setHex(0x26898d);
  } else {
    out.setHex(0xdfd09a); // cove sand
    out.lerp(_mixCol.setHex(0x93b65e), THREE.MathUtils.smoothstep(lat, 18, 26) * 0.85);
    out.lerp(_mixCol.setHex(0xd0be86), THREE.MathUtils.smoothstep(wob, 0.1, 0.7) * 0.35);
  }
  return out;
}
function groundColor(n, out) {
  let lonRad = Math.atan2(n.z, n.x);
  if (lonRad < 0) lonRad += Math.PI * 2;
  const lon = lonRad / DEG;
  const lat = Math.asin(THREE.MathUtils.clamp(n.y, -1, 1)) / DEG;
  const wob = Math.sin(n.x * 12.9) * Math.sin(n.z * 7.7) * Math.sin(n.y * 9.1);
  const micro = Math.sin(n.x * 31.3 + n.y * 19.7) * Math.cos(n.z * 27.1 - n.x * 14.2);
  const w = biomeWeights(n);
  let r = 0, g = 0, bl = 0, total = 0;
  for (const k in w) {
    const wk = w[k];
    biomeBaseColor(k, lat, lonRad, n, wob, micro, _tmpCol);
    r += _tmpCol.r * wk; g += _tmpCol.g * wk; bl += _tmpCol.b * wk;
    total += wk;
  }
  if (total > 0) out.setRGB(r / total, g / total, bl / total);
  else out.setHex(0x8da762);

  const h = heightFor(n);
  // Clover Fields Mountain Range: matte slate rock slopes + snowcap peaks
  const mElev = cloverMountainFactor(lat, lon) * 3.8 * (1 - (w.river || 0));
  if (mElev > 0.45) {
    const rockT = THREE.MathUtils.smoothstep(mElev, 0.45, 1.35);
    out.lerp(_mixCol.setHex(wob > 0 ? 0x6f7982 : 0x5a646d), rockT * 0.88);
    if (mElev > 1.85) {
      const snowT = THREE.MathUtils.smoothstep(mElev, 1.85, 2.65);
      out.lerp(_mixCol.setHex(0xf0f5ee), snowT * 0.92);
    }
  }
  // Natural wet riverbank silt + lush green verge along the curved Great River
  if (lat <= RIVER_SOURCE_LAT + 1 && lat >= RIVER_MOUTH_LAT - 2) {
    const dRiver = Math.abs(lon - riverCenterLon(lat));
    const rw = riverHalfWidth(lat);
    const bankSoft = Math.max(0.3, rw * 0.34);
    if (rw > 0.2 && dRiver > rw - bankSoft && dRiver < rw + bankSoft * 3) {
      const wetEdge = THREE.MathUtils.smoothstep(h, -0.35, 0.14) * (1 - THREE.MathUtils.smoothstep(h, 0.14, 0.34));
      out.lerp(_riverMud, wetEdge * 0.62);
      const verge = THREE.MathUtils.smoothstep(h, 0.14, 0.28) * (1 - THREE.MathUtils.smoothstep(dRiver, rw + bankSoft * 0.8, rw + bankSoft * 2.8));
      out.lerp(_riverBankGrass, verge * 0.45);
    }
  }
  // Smooth coastal sand transition near ocean waterline (outside arctic/volcano/mangrove/river)
  const noSand = (w.arctic || 0) + (w.volcano || 0) + (w.mangrove || 0) + (w.river || 0);
  if (noSand < 0.7 && h > -0.08 && h < 0.30) {
    const sandT = (1 - noSand) * THREE.MathUtils.smoothstep(h, -0.08, 0.08) * (1 - THREE.MathUtils.smoothstep(h, 0.10, 0.30));
    out.lerp(_shoreSand, sandT * 0.68);
  }
  return out;
}
let planetMesh = null; // raycast target for click-to-move
const planetGroup = new THREE.Group();
scene.add(planetGroup);
{
  // Non-indexed icosphere with per-triangle cardstock color jitter & flat normals:
  // gives every hillside a crisp quilted origami mosaic while keeping smooth biome blends.
  const geo = new THREE.IcosahedronGeometry(R, 44);
  const pos = geo.attributes.position;
  const colors = new Float32Array(pos.count * 3);
  const v = new THREE.Vector3(), n = new THREE.Vector3(), cn = new THREE.Vector3(), c = new THREE.Color();
  for (let i = 0; i < pos.count; i += 3) {
    cn.set(0, 0, 0);
    for (let k = 0; k < 3; k++) {
      v.fromBufferAttribute(pos, i + k);
      n.copy(v).normalize();
      const h = heightFor(n);
      v.copy(n).multiplyScalar(R + h);
      pos.setXYZ(i + k, v.x, v.y, v.z);
      cn.add(n);
    }
    cn.normalize();
    groundColor(cn, c);
    const hHash = Math.sin(cn.x * 127.1 + cn.y * 311.7 + cn.z * 74.7) * 43758.5453;
    const f = hHash - Math.floor(hHash);
    c.multiplyScalar(0.955 + f * 0.09);
    for (let k = 0; k < 3; k++) {
      colors[(i + k) * 3] = c.r; colors[(i + k) * 3 + 1] = c.g; colors[(i + k) * 3 + 2] = c.b;
    }
  }
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geo.computeVertexNormals();
  const planet = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({
    vertexColors: true, flatShading: true, roughness: 0.94, metalness: 0.0,
  }));
  planet.receiveShadow = true;
  planet.layers.enable(2); // dedicated G-buffer layer so terrain is tagged separately from props
  planet.userData._origGeo = geo;
  planet.userData._origMat = planet.material;
  planetGroup.add(planet);
  planetMesh = planet;
}
// Lazily built smooth cold-pressed watercolor cardstock terrain for Papercraft mode:
// smooth analytical normals (no harsh ground triangles), world-space mottled paper
// washes & fiber tooth, layered cardstock contour steps on hills, and cream shoreline rims.
function getPlanetPaperAssets() {
  if (planetMesh.userData._paperGeo && planetMesh.userData._paperMat) {
    return { geo: planetMesh.userData._paperGeo, mat: planetMesh.userData._paperMat };
  }
  const geo = new THREE.IcosahedronGeometry(R, 44);
  const pos = geo.attributes.position;
  const count = pos.count;
  const colors = new Float32Array(count * 3);
  const normals = new Float32Array(count * 3);
  const elevs = new Float32Array(count);
  const v = new THREE.Vector3(), n = new THREE.Vector3(), c = new THREE.Color();
  const t1 = new THREE.Vector3(), t2 = new THREE.Vector3();
  const n1 = new THREE.Vector3(), n2 = new THREE.Vector3();
  const p0 = new THREE.Vector3(), p1 = new THREE.Vector3(), p2 = new THREE.Vector3();
  const e1 = new THREE.Vector3(), e2 = new THREE.Vector3(), sm = new THREE.Vector3();
  const eps = 0.014;
  for (let i = 0; i < count; i++) {
    v.fromBufferAttribute(pos, i);
    n.copy(v).normalize();
    const h = heightFor(n);
    p0.copy(n).multiplyScalar(R + h);
    pos.setXYZ(i, p0.x, p0.y, p0.z);
    elevs[i] = h;
    // Smooth analytical terrain normal via tangent-plane finite differences
    if (Math.abs(n.y) < 0.95) t1.set(-n.z, 0, n.x).normalize();
    else t1.set(1, 0, 0);
    t2.crossVectors(n, t1).normalize();
    n1.copy(n).addScaledVector(t1, eps).normalize();
    n2.copy(n).addScaledVector(t2, eps).normalize();
    p1.copy(n1).multiplyScalar(R + heightFor(n1));
    p2.copy(n2).multiplyScalar(R + heightFor(n2));
    e1.subVectors(p1, p0);
    e2.subVectors(p2, p0);
    sm.crossVectors(e1, e2).normalize();
    if (sm.dot(n) < 0) sm.negate();
    normals[i * 3] = sm.x; normals[i * 3 + 1] = sm.y; normals[i * 3 + 2] = sm.z;
    // Smooth per-vertex biome color (zero triangle-mosaic jitter)
    groundColor(n, c);
    colors[i * 3] = c.r; colors[i * 3 + 1] = c.g; colors[i * 3 + 2] = c.b;
  }
  geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geo.setAttribute('aElev', new THREE.BufferAttribute(elevs, 1));

  const pMat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    flatShading: false,
    roughness: 1.0,
    metalness: 0.0,
  });
  pMat.customProgramCacheKey = () => 'papercraft-terrain-v1';
  pMat.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `
        #include <common>
        attribute float aElev;
        varying vec3 vPaperWp;
        varying float vPaperElev;
      `)
      .replace('#include <project_vertex>', `
        #include <project_vertex>
        vPaperWp = (modelMatrix * vec4(transformed, 1.0)).xyz;
        vPaperElev = aElev;
      `);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `
        #include <common>
        varying vec3 vPaperWp;
        varying float vPaperElev;
        float ptHash(vec3 p) {
          p = fract(p * vec3(443.897, 441.423, 437.195));
          p += dot(p, p.yzx + 19.19);
          return fract((p.x + p.y) * p.z);
        }
        float ptNoise(vec3 p) {
          vec3 i = floor(p), f = fract(p);
          f = f * f * (3.0 - 2.0 * f);
          return mix(
            mix(mix(ptHash(i), ptHash(i + vec3(1,0,0)), f.x),
                mix(ptHash(i + vec3(0,1,0)), ptHash(i + vec3(1,1,0)), f.x), f.y),
            mix(mix(ptHash(i + vec3(0,0,1)), ptHash(i + vec3(1,0,1)), f.x),
                mix(ptHash(i + vec3(0,1,1)), ptHash(i + vec3(1,1,1)), f.x), f.y),
            f.z
          );
        }
        float ptFbm(vec3 p) {
          return ptNoise(p) * 0.55 + ptNoise(p * 2.17 + 7.3) * 0.28 + ptNoise(p * 4.61 + 13.7) * 0.17;
        }
      `)
      .replace('#include <color_fragment>', `
        #include <color_fragment>
        // Harmonize ground biome pigments into the warm reference watercolor cardstock palette
        vec3 gc = diffuseColor.rgb;
        float lumG = dot(gc, vec3(0.299, 0.587, 0.114));
        // Meadow & forest greens -> warm golden-olive & mossy watercolor paper
        float isGreen = smoothstep(0.01, 0.08, gc.g - max(gc.r, gc.b));
        float isBrightGreen = smoothstep(0.14, 0.34, lumG);
        vec3 springOlive = vec3(gc.g * 1.14, gc.g * 0.98, gc.g * 0.24);
        vec3 mossForest  = vec3(gc.g * 0.78, gc.g * 0.88, gc.g * 0.26);
        gc = mix(gc, mix(mossForest, springOlive, isBrightGreen), isGreen * 0.72);
        // Warm sandy ochre parchment for deserts & shores
        float isWarm = smoothstep(0.04, 0.14, gc.r - gc.b) * (1.0 - isGreen);
        gc = mix(gc, gc * vec3(1.04, 0.98, 0.86), isWarm * 0.45);
        // Soft cool lavender-blue-white winter paper for snow
        float isSnow = smoothstep(0.55, 0.80, min(gc.r, min(gc.g, gc.b)));
        gc = mix(gc, vec3(0.64, 0.69, 0.79) * (0.94 + 0.12 * lumG), isSnow * 0.52);
        // Lift volcanic rock out of crushed black into warm charcoal-sepia cardboard
        float isDark = 1.0 - smoothstep(0.06, 0.22, lumG);
        gc = mix(gc, gc * 1.25 + vec3(0.045, 0.036, 0.028), isDark * 0.55);

        // World-space cold-pressed watercolor mottling + fine fibrous cardstock tooth
        float wash   = ptFbm(vPaperWp * 0.34);
        float blotch = ptFbm(vPaperWp * 1.25 + 4.2);
        float fiber  = ptNoise(vPaperWp * 5.2) * 0.55 + ptNoise(vPaperWp * 13.5) * 0.45;
        float grainStreak = ptNoise(vec3(vPaperWp.x * 18.0 + vPaperWp.y * 5.0, vPaperWp.y * 4.5, vPaperWp.z * 18.0));
        gc *= 0.84 + wash * 0.30;
        gc *= 0.92 + blotch * 0.16;
        gc *= 0.94 + fiber * 0.12;
        gc *= 0.97 + grainStreak * 0.06;

        // Subtle layered cardstock contour terraces on hills & mountain ridges (like reference hills)
        if (vPaperElev > 0.52) {
          float hillMask = smoothstep(0.52, 1.20, vPaperElev);
          float cPhase = fract(vPaperElev * 1.12);
          float cutRim = smoothstep(0.86, 0.96, cPhase) * (1.0 - smoothstep(0.96, 1.0, cPhase));
          float stepShad = (1.0 - smoothstep(0.0, 0.18, cPhase)) * 0.20;
          gc *= 1.0 - stepShad * hillMask;
          gc = mix(gc, vec3(0.90, 0.86, 0.74), cutRim * hillMask * 0.45);
        }

        // Clean cream cut-paper bank lip right along coastlines & riverbanks
        float shoreLip = smoothstep(0.08, 0.15, vPaperElev) * (1.0 - smoothstep(0.17, 0.28, vPaperElev));
        gc = mix(gc, vec3(0.88, 0.83, 0.69), shoreLip * 0.42);

        diffuseColor.rgb = gc;
      `);
  };
  planetMesh.userData._paperGeo = geo;
  planetMesh.userData._paperMat = pMat;
  return { geo, mat: pMat };
}
// ocean & river shell: matte stepped origami water with concentric depth bands,
// crisp shoreline foam, and a pale-aqua central river current ribbon.
const oceanUniforms = {
  uTime: { value: 0 },
  uSunDir: { value: new THREE.Vector3(0.5, 0.8, 0.3).normalize() },
  uDeep: { value: new THREE.Color(0x155b72) },
  uMid: { value: new THREE.Color(0x228b9c) },
  uShallow: { value: new THREE.Color(0x54cebe) },
  uFoam: { value: new THREE.Color(0xeff8f5) },
  uSky: { value: new THREE.Color(0x88c8d8) },
  uPaper: paperMatUniforms.uPaper,
};
const ocean = (() => {
  const oGeo = new THREE.SphereGeometry(R + 0.12, 224, 144);
  const oPos = oGeo.attributes.position;
  const shoreAttr = new Float32Array(oPos.count);
  const riverAttr = new Float32Array(oPos.count);
  const vn = new THREE.Vector3();
  for (let i = 0; i < oPos.count; i++) {
    vn.fromBufferAttribute(oPos, i).normalize();
    shoreAttr[i] = heightFor(vn) - 0.12; // < 0 in water, ~0 right at beach/riverbank
    const lat = Math.asin(THREE.MathUtils.clamp(vn.y, -1, 1)) / DEG;
    let lon = Math.atan2(vn.z, vn.x) / DEG; if (lon < 0) lon += 360;
    const rw = riverHalfWidth(lat);
    const source = THREE.MathUtils.smoothstep(RIVER_SOURCE_LAT - lat, -0.5, 3.0);
    const endFade = 1 - THREE.MathUtils.smoothstep(RIVER_MOUTH_LAT - lat, 0, 2.0);
    const isRiv = (lat <= RIVER_SOURCE_LAT + 1 && lat >= RIVER_MOUTH_LAT - 2 && rw > 0.1)
      ? (1 - THREE.MathUtils.smoothstep(Math.abs(lon - riverCenterLon(lat)), rw - 0.3, rw + 0.7)) * source * endFade
      : 0;
    riverAttr[i] = isRiv;
  }
  oGeo.setAttribute('aShore', new THREE.BufferAttribute(shoreAttr, 1));
  oGeo.setAttribute('aRiver', new THREE.BufferAttribute(riverAttr, 1));
  const oMat = new THREE.ShaderMaterial({
    uniforms: oceanUniforms,
    vertexShader: `
      attribute float aShore;
      attribute float aRiver;
      uniform float uTime;
      varying float vShore;
      varying float vRiver;
      varying vec3 vWorldPos;
      varying vec3 vNormalW;
      void main() {
        vShore = aShore;
        vRiver = aRiver;
        vec3 n = normalize(position);
        float calm = 1.0 - 0.65 * aRiver;
        float wave = (sin(position.x * 0.45 + uTime * 1.8) * cos(position.z * 0.42 - uTime * 1.4) * 0.03
                   + sin(position.y * 0.7 - uTime * 2.1) * 0.015) * calm;
        vec3 displaced = position + n * wave;
        vec4 wp = modelMatrix * vec4(displaced, 1.0);
        vWorldPos = wp.xyz;
        vNormalW = normalize(mat3(modelMatrix) * n);
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: `
      uniform float uTime, uPaper;
      uniform vec3 uSunDir, uDeep, uMid, uShallow, uFoam, uSky;
      varying float vShore;
      varying float vRiver;
      varying vec3 vWorldPos;
      varying vec3 vNormalW;
      float wHash(vec3 p) {
        p = fract(p * vec3(443.897, 441.423, 437.195));
        p += dot(p, p.yzx + 19.19);
        return fract((p.x + p.y) * p.z);
      }
      float wNoise(vec3 p) {
        vec3 i = floor(p), f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        return mix(
          mix(mix(wHash(i), wHash(i + vec3(1,0,0)), f.x),
              mix(wHash(i + vec3(0,1,0)), wHash(i + vec3(1,1,0)), f.x), f.y),
          mix(mix(wHash(i + vec3(0,0,1)), wHash(i + vec3(1,0,1)), f.x),
              mix(wHash(i + vec3(0,1,1)), wHash(i + vec3(1,1,1)), f.x), f.y),
          f.z
        );
      }
      void main() {
        vec3 n = normalize(vNormalW);
        // 3 smooth origami bathymetry bands (deep -> mid -> shallow lagoon shelf)
        float bandMid = smoothstep(-0.78, -0.52, vShore);
        float bandShallow = smoothstep(-0.34, -0.10, vShore);
        vec3 waterCol = mix(uDeep, uMid, bandMid);
        waterCol = mix(waterCol, uShallow, bandShallow * 0.85);
        // Bright pale-aqua central current ribbon inside the Great River
        float flow = sin(vWorldPos.y * 1.8 - uTime * 2.4 + vWorldPos.x * 0.6) * 0.5 + 0.5;
        float centerRibbon = smoothstep(0.62, 0.92, vRiver);
        waterCol = mix(waterCol, vec3(0.42, 0.86, 0.84), centerRibbon * (0.45 + 0.18 * flow));
        // Crisp stepped shoreline foam edge + thin animated wave arc
        float shoreEdge = smoothstep(-0.06, 0.01, vShore) * (1.0 - smoothstep(0.02, 0.11, vShore));
        float arcWave = sin(vShore * 42.0 + uTime * 2.8) * 0.5 + 0.5;
        float outerRipple = smoothstep(-0.22, -0.14, vShore) * (1.0 - smoothstep(-0.14, -0.06, vShore)) * smoothstep(0.68, 0.92, arcWave);
        float foam = clamp(shoreEdge * 0.88 + outerRipple * 0.55, 0.0, 1.0);
        // Matte paper-plane lighting (no glossy specular highlight)
        float ndl = max(0.32, dot(n, uSunDir) * 0.62 + 0.38);
        vec3 col = waterCol * ndl + uFoam * (foam * 0.82);
        float alpha = mix(0.94, 0.78, bandShallow) + foam * 0.12;

        if (uPaper > 0.01) {
          // Reference papercraft water: flat matte teal cardstock inlaid beneath cut land paper,
          // accented with crisp hand-drawn cream-white river streak lines & concentric shore rings.
          vec3 pDeep = vec3(0.06, 0.31, 0.36);
          vec3 pMid  = vec3(0.09, 0.42, 0.45);
          vec3 pShal = vec3(0.12, 0.50, 0.52);
          vec3 pWater = mix(pDeep, pMid, bandMid);
          pWater = mix(pWater, pShal, max(bandShallow * 0.75, vRiver * 0.75));
          // Matte paper fiber & watercolor wash in world space
          float pGrain = wNoise(vWorldPos * 3.4) * 0.6 + wNoise(vWorldPos * 10.2) * 0.4;
          pWater *= 0.89 + pGrain * 0.22;

          // Hand-drawn flowing white current streaks along the Great River
          float streamCoord = vWorldPos.x * 2.5 + vWorldPos.z * 2.5 + sin(vWorldPos.y * 1.1) * 0.85;
          float streakBand = abs(fract(streamCoord * 0.78) - 0.5);
          float dash = smoothstep(0.14, 0.40, sin(vWorldPos.y * 2.2 - uTime * 1.9 + floor(streamCoord * 0.78) * 2.7));
          float riverLines = (1.0 - smoothstep(0.035, 0.095, streakBand)) * dash * smoothstep(0.16, 0.50, vRiver);

          // Concentric hand-drawn cream ripple rings along shorelines & lagoons
          float ringPhase = fract(-vShore * 4.8 + uTime * 0.18);
          float ringLine = (1.0 - smoothstep(0.035, 0.095, abs(ringPhase - 0.5)))
                         * smoothstep(-0.65, -0.20, vShore) * (1.0 - smoothstep(-0.10, -0.02, vShore));
          float ringBreak = smoothstep(0.28, 0.62, wNoise(vWorldPos * 1.35 + vec3(0.0, uTime * 0.12, 0.0)));
          float shoreLines = ringLine * ringBreak * (1.0 - vRiver * 0.65);

          // Recessed cardstock drop shadow right beneath the overhanging land edge
          float shoreFw = max(fwidth(vShore), 0.004);
          float bankShadow = smoothstep(-shoreFw * 4.5, -shoreFw * 0.8, vShore) * (1.0 - smoothstep(-shoreFw * 0.4, shoreFw * 0.5, vShore));
          pWater *= 1.0 - bankShadow * 0.30;

          // Screen-space uniform cream cut-paper bank rim (never blobs on flat mudbanks)
          float creamBank = (1.0 - smoothstep(shoreFw * 0.8, shoreFw * 2.6, abs(vShore + 0.008)))
                          * smoothstep(-0.08, -0.02, vShore) * (1.0 - smoothstep(0.02, 0.06, vShore));

          float pNdl = max(0.58, dot(n, uSunDir) * 0.42 + 0.58);
          vec3 pCol = pWater * pNdl;
          vec3 creamInk = vec3(0.92, 0.91, 0.83);
          pCol = mix(pCol, creamInk, clamp(riverLines * 0.78 + shoreLines * 0.58 + creamBank * 0.82, 0.0, 0.90));
          col = mix(col, pCol, uPaper);
          alpha = mix(alpha, clamp(0.96 + creamBank * 0.04, 0.0, 0.99), uPaper);
        }

        gl_FragColor = vec4(col, clamp(alpha, 0.0, 0.98));
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
    transparent: true,
  });
  const m = new THREE.Mesh(oGeo, oMat);
  m.receiveShadow = true;
  m.userData.noPaperOutline = true;
  return m;
})();
scene.add(ocean);

// ---------- instanced ground clutter (natural pebbles & stones in 1 draw call) ----------
{
  const dummy = new THREE.Object3D();
  const c = new THREE.Color();
  // 360 natural pebbles & coastal/desert stones
  const pebGeo = new THREE.DodecahedronGeometry(0.16, 0);
  pebGeo.scale(1.2, 0.55, 1.0);
  const pebMat = mat(0xffffff, { roughness: 0.92 });
  const pebInst = new THREE.InstancedMesh(pebGeo, pebMat, 260);
  let pi = 0;
  for (let i = 0; i < 500 && pi < 260; i++) {
    const la = rand(-24, 58), lo = rand(0, 360);
    const n = latLonToVec3(la, lo, 0).normalize();
    const h = heightFor(n);
    if (h < 0.14) continue;
    orientOnSphere(dummy, n.clone().multiplyScalar(R + h + 0.03), rand(Math.PI * 2));
    dummy.scale.setScalar(rand(0.65, 1.55));
    dummy.updateMatrix();
    pebInst.setMatrixAt(pi, dummy.matrix);
    const b = biomeAt(n);
    c.setHex(b === 'volcano' ? 0x52453d : (b === 'oasis' ? 0xcfa768 : (b === 'arctic' ? 0xaec8dc : 0x9aa4ab)));
    c.offsetHSL(0, 0, rand(-0.04, 0.04));
    pebInst.setColorAt(pi, c);
    pi++;
  }
  pebInst.count = pi;
  pebInst.instanceMatrix.needsUpdate = true;
  if (pebInst.instanceColor) pebInst.instanceColor.needsUpdate = true;
  pebInst.userData.noPaperOutline = true;
  scene.add(pebInst);
}

// atmosphere: a taller shell integrated per-pixel along the view ray. Density
// falls off exponentially with altitude, so the haze is thick and hazy at the
// horizon, fades out gradually toward space, and stays thin everywhere else.
// BackSide + additive keeps it from ever hiding the planet it hugs.
const ATMO_R = R + 13;
const atmoUniforms = {
  uDay: { value: new THREE.Color(0x65bfc0) },
  uNight: { value: new THREE.Color(0x1b3358) },
  uDusk: { value: new THREE.Color(0x9fb8a8) },
  uSunDir: { value: new THREE.Vector3(1, 0, 0) },
  uDensity: { value: 0.0045 },
  uHeight: { value: 2.4 }, // scale height: a thin, barely-there rim
  uPlanetR: { value: R },
  uAtmoR: { value: ATMO_R },
  uPaper: paperMatUniforms.uPaper,
};
const atmo = new THREE.Mesh(
  new THREE.SphereGeometry(ATMO_R, 64, 40),
  new THREE.ShaderMaterial({
    uniforms: atmoUniforms,
    vertexShader: `
      varying vec3 vWorldPos;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: `
      uniform vec3 uDay, uNight, uDusk, uSunDir;
      uniform float uDensity, uHeight, uPlanetR, uAtmoR, uPaper;
      varying vec3 vWorldPos;
      void main() {
        vec3 ro = cameraPosition;
        vec3 rd = normalize(vWorldPos - ro);
        // where this view ray enters and leaves the atmosphere
        float b = dot(ro, rd);
        float disc = b * b - (dot(ro, ro) - uAtmoR * uAtmoR);
        if (disc <= 0.0) discard;
        float sq = sqrt(disc);
        float tEnter = max(0.0, -b - sq);
        float tExit = -b + sq;
        // stop at the planet so the haze only lives in the air
        float dp = b * b - (dot(ro, ro) - uPlanetR * uPlanetR);
        if (dp > 0.0) {
          float tp = -b - sqrt(dp);
          if (tp > 0.0) tExit = min(tExit, tp);
        }
        float span = tExit - tEnter;
        if (span <= 0.0) discard;

        // integrate density along the ray: thick near the ground, thinning out
        const int STEPS = 16;
        float stepLen = span / float(STEPS);
        float depth = 0.0;
        for (int i = 0; i < STEPS; i++) {
          vec3 p = ro + rd * (tEnter + (float(i) + 0.5) * stepLen);
          float h = max(0.0, length(p) - uPlanetR);
          float fall = smoothstep(uAtmoR, uPlanetR, length(p));
          depth += exp(-h / uHeight) * fall * stepLen;
        }
        float opacity = 1.0 - exp(-depth * uDensity);

        // tint by the sun at the densest point of the ray
        float tMid = clamp(-b, tEnter, tExit);
        vec3 up = normalize(ro + rd * tMid);
        float sun = dot(up, uSunDir);
        float day = smoothstep(-0.22, 0.3, sun);
        vec3 col = mix(uNight, uDay, day);
        float dusk = (1.0 - smoothstep(0.0, 0.3, abs(sun))) * (0.25 + day * 0.75);
        col = mix(col, uDusk, dusk * 0.6);
        if (uPaper > 0.01) {
          // Soft warm parchment-aqua horizon halo in papercraft mode (gentle, smooth, zero banding)
          vec3 pAtmo = mix(vec3(0.22, 0.36, 0.50), vec3(0.68, 0.78, 0.76), day);
          col = mix(col, pAtmo, uPaper * 0.85);
          opacity *= mix(1.0, 0.45, uPaper);
        }
        gl_FragColor = vec4(col * opacity, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
    side: THREE.BackSide,
    blending: THREE.AdditiveBlending,
    transparent: true,
    depthWrite: false,
    fog: false,
  })
);
atmo.frustumCulled = false;
atmo.renderOrder = 2;
atmo.userData.noPaperOutline = true;
scene.add(atmo);

// ---------- animated registries (declared up top, before the stars block) ----------

// ---------- gather nodes (step 2: wood/stone/food/wool + tools) ----------
// Declared early: biome blocks call addNode() while the module evaluates.
const nodes = [];
const tools = { axe: 1, pick: 1 }; // speed multiplier per tool; research raises these
let hasAxe = false; // the first axe is forged by Cinder, not carried at arrival
function grantAxe(silent = false) {
  if (hasAxe) return null;
  hasAxe = true;
  try { burst(player.position.clone(), 0xffd97a, 24, 2.6); chime(760); } catch { /* early */ }
  if (!silent) {
    try { toast('🪓 Cinder fits the hand axe to your belt. Trees can be chopped now — press E.'); } catch { /* early */ }
    try { pushStory('Traded wild fruit to Cinder for a hand-forged axe.', '🪓'); } catch { /* early */ }
    try { saveCheckpoint(); } catch { /* early */ }
  }
  return '🪓 Cinder forges you a hand axe — trees can be chopped now!';
}
let onGainXp = null, onPopup = null;
function addNode(opt) {
  const nd = { prog: 0, need: 3, depleted: false, respawnT: 0, fall: 0, fallTarget: 0, shake: 0, trunkStock: 0, stock: opt.stock || 2, ...opt };
  nd.maxStock = nd.stock;
  nd.maxTrunk = nd.trunkStock;
  nodes.push(nd);
  const it = {
    id: 'node' + nodes.length, pos: anchor(opt.lat, opt.lon, 1), node: nd,
    kind: 'GATHER', label: () => nodeLabel(nd), onUse: () => gatherHit(nd),
  };
  nd.interact = it;
  if (nd.shakeRoot) nd.shakeRoot.userData.interact = it;
  addInteract(it);
  return nd;
}
// Any pine, palm, or orchard tree can be chopped. Register it at its base so the
// same gather/shake/fell/regrow path drives every tree on the planet.
function addChoppableTree(tree, lat, lon, name = 'Pine', color = 0x8fd06a) {
  return addNode({
    type: 'wood', item: 'wood', name, verb: 'Chop', icon: '🪵', color, chime: 420,
    lat, lon, kind: 'GATHER', tool: 'axe', stock: 3, respawn: 90, trunkStock: 2,
    shakeRoot: tree, fallRoot: tree,
  });
}
function nodeLabel(nd) {
  if (nd.tool === 'axe' && !hasAxe) return `${nd.name} — needs an axe`;
  if (nd.depleted) {
    if (nd.fallRoot && nd.trunkStock > 0) return `Split Trunk ${Math.min(Math.floor(nd.prog), 2)}/2`;
    return 'Regrowing…';
  }
  const p = Math.min(Math.floor(nd.prog), nd.need);
  return `${nd.verb} ${nd.name}` + (p > 0 ? ` ${p}/${nd.need}` : '');
}
function gatherHit(nd) {
  const splitting = nd.depleted && nd.fallRoot && nd.trunkStock > 0;
  if (nd.depleted && !splitting) return toast('🌱 Regrowing… give it a moment.');
  if (nd.tool === 'axe' && !hasAxe) {
    clearAutoTask();
    return toast('🪓 You have no axe yet — pick wild fruit and trade it to Cinder at the volcano forge.');
  }
  if (meters.energy < 1) return toast('😮‍💨 Too tired to work — eat (F) or rest.');
  meters.energy = Math.max(0, meters.energy - 0.85);
  const action = nodeGatherAction(nd);
  window.__lastGatherKind = action;
  if (nd.shakeRoot) {
    if (!nd.home) nd.home = nd.shakeRoot.position.clone();
    nd.shake = 1; // vibrate
  }
  if (chopT <= 0) startChop(null, action); // swing tool / hands
  const sweet = gatherSweet;
  gatherSweet = false;
  const power = (nd.tool ? (tools[nd.tool] || 1) : 1) * (window.__rpgChopMult || 1) * (sweet ? 2 : 1) * (Buffs.day === Life.day && Buffs.work ? 1.35 : 1);
  nd.prog += power;
  // juice: hits escalate — bigger shake, higher chime, brighter burst
  const th = splitting ? 2 : nd.need;
  const heat = Math.min(1, nd.prog / th);
  if (nd.shakeRoot) nd.shake = 0.6 + heat * 0.9;
  // contact point: about chest height on the trunk, on the side facing the hero
  let fxPos = nd.shakeRoot ? nd.shakeRoot.position.clone() : player.position.clone();
  if (nd.shakeRoot) {
    const up = fxPos.clone().normalize();
    const toward = player.position.clone().sub(fxPos);
    toward.addScaledVector(up, -toward.dot(up));
    if (toward.lengthSq() > 1e-6) fxPos.addScaledVector(toward.normalize(), 0.35);
    fxPos.addScaledVector(up, 0.95);
    // the trunk is knocked away from the hero along the blow line
    const push = nd.shakeRoot.position.clone().sub(player.position);
    push.addScaledVector(up, -push.dot(up));
    if (push.lengthSq() > 1e-6) nd.shakeDir = push.normalize();
    addShake(0.13 + heat * 0.06);
    chime(95); // low thunk under the wood crack
  }
  burst(fxPos, nd.color, Math.round(6 + heat * 10), 1.2 + heat * 1.2);
  // bark chips only when working timber/stone; berries shed fruit, wool sheds fluff
  if (action === 'chop') {
    for (let i = 0; i < 2; i++) flyChunk(fxPos.clone().add(V3(rand(-0.2, 0.2), rand(-0.1, 0.2), rand(-0.2, 0.2))), nd.item === 'stone' ? 0x9aa0a6 : 0x8a6238);
    if (nd.item === 'stone') flyPickup(player.position.clone().add(V3(0, 1.2, 0)), 'stone', 0x9aa0a6);
    else flyChunk(player.position.clone().add(V3(0, 1.2, 0)), nd.color === 0xffffff ? 0xcfd8dc : 0x7a5230);
  } else if (action === 'pick') {
    burst(fxPos, nd.color, 4, 0.9);
  }
  chime(nd.chime + Math.round(heat * 160) + (sweet ? 220 + gatherCombo * 45 : 0));
  if (nd.prog >= th) {
    const reward = sweet ? 2 : 1;
    const room = Math.max(0, packCap() - packSize());
    const got = Math.min(reward, room);
    const overflow = reward - got;
    if (got > 0) inv[nd.item] = (inv[nd.item] || 0) + got;
    nd.prog = 0;
    if (overflow > 0) {
      // pack full: the rest lands in a crate at the node instead of freezing it
      dropCrate(nd.item, overflow, fxPos);
      toast(got > 0
        ? `+${got} ${nd.icon} ${nd.item} — pack filled, ${overflow} left in a crate here 📦`
        : `🎒 Pack full — ${overflow} ${nd.icon} dropped in a crate here!`);
    } else {
      toast(`+${got} ${nd.icon} ${nd.item}${sweet ? ' — sweet spot!' : ''}`);
    }
    if (nd.item === 'wood') Life.stats.woodChopped = (Life.stats.woodChopped || 0) + got + overflow;
    Life.stats.firstGather = Life.stats.firstGather || {};
    if (!Life.stats.firstGather[nd.item]) {
      Life.stats.firstGather[nd.item] = true;
      grantInsight(1, `First ${nd.item}`);
    }
    if (onPopup) onPopup(fxPos, got > 0 ? `+${got} ${nd.icon}` : `📦 +${overflow}`, sweet ? '#9df0a8' : '#ffe596');
    if (onGainXp) onGainXp((splitting ? 6 : 8) * (sweet ? 2 : 1), fxPos);
    if (splitting) {
      flyChunk(nd.fallRoot.position.clone()); // split piece flies to the pack
      if (--nd.trunkStock <= 0) nd.fallRoot.visible = false; // trunk fully cleared
    } else {
      const pickup = nd.item === 'wool' ? 'wool' : nd.item === 'remedy' ? 'remedy' : nd.item === 'stone' ? 'stone' : 'pick';
      flyPickup(fxPos, pickup, nd.color);
      if (--nd.stock <= 0) depleteNode(nd);
    }
  }
  renderStats();
}
function depleteNode(nd) {
  nd.depleted = true;
  nd.respawnT = nd.respawn;
  if (nd.fallRoot) { nd.fallTarget = 1; nd.fallYaw = rand(Math.PI * 2); nd.thudded = false; chime(200); }
  if (nd.onDeplete) nd.onDeplete();
}
function regrowNode(nd) {
  nd.depleted = false;
  nd.stock = nd.maxStock;
  nd.trunkStock = nd.maxTrunk;
  nd.prog = 0;
  if (nd.fallRoot) { nd.fallRoot.visible = true; nd.fallTarget = 0; } // stand back up
  if (nd.onRegrow) nd.onRegrow();
}
// split-off log chunks arc from the trunk into the traveler's pack
const chunks = [];
function flyChunk(from, color = 0x7a5230) {
  const m = mesh(new THREE.CylinderGeometry(0.16, 0.18, 0.7, 6), mat(color), from.x, from.y, from.z, false);
  m.rotation.z = Math.PI / 2;
  scene.add(m);
  chunks.push({ m, life: 0.7 });
}
// context-appropriate pickup: berries/crops are round produce, wool is a fluff,
// herbs are leaves and stone is a chip — never a timber log in the pack.
function flyPickup(from, kind, color) {
  window.__lastPickup = kind;
  let geo, c = color;
  if (kind === 'wool') { geo = new THREE.IcosahedronGeometry(0.2, 1); c = c || 0xf7f2e7; }
  else if (kind === 'remedy') { geo = new THREE.ConeGeometry(0.13, 0.3, 5); c = c || 0x50ffaa; }
  else if (kind === 'stone') { geo = new THREE.DodecahedronGeometry(0.18, 0); c = c || 0x9aa0a6; }
  else if (kind === 'crop') { geo = new THREE.IcosahedronGeometry(0.2, 0); c = c || 0xe07b2a; }
  else { geo = new THREE.IcosahedronGeometry(0.16, 0); c = c || 0xe04a5a; }
  const m = mesh(geo, mat(c), from.x, from.y, from.z, false);
  m.rotation.set(rand(0, Math.PI), rand(0, Math.PI), rand(0, Math.PI));
  scene.add(m);
  chunks.push({ m, life: 0.7 });
}
// ---------- dropped crates: overflow loot waits on the ground ----------
// When the pack is full, gathered resources no longer vanish or freeze the
// node — they land in a crate where they fell, ready to collect later.
const groundCrates = [];
let crateSeq = 0;
const CRATE_COLORS = { wood: 0x8a6238, stone: 0x8d8f93, food: 0xe07b2a, fish: 0x5fb6d9, meat: 0xc9503c, wool: 0xf3ece2, fur: 0x9a6b42, leather: 0xa9743f, remedy: 0x50ffaa, egg: 0xf3e9dc, milk: 0xe8f2f4, meal: 0xffb35a, gold: 0xe8c33d };
const CRATE_ICONS = { wood: '🪵', stone: '🪨', food: '🍎', fish: '🐟', meat: '🍖', wool: '🐑', fur: '🟫', leather: '🟤', remedy: '🌿', egg: '🥚', milk: '🥛', meal: '🍲', gold: '🪙' };
function makeCrateMesh(item) {
  const g = new THREE.Group();
  const bodyM = mat(0x8a6238, { roughness: 0.9 });
  const darkM = mat(0x6b4a2f, { roughness: 0.92 });
  const bandM = mat(CRATE_COLORS[item] || 0x8a6238, { roughness: 0.7 });
  g.add(mesh(new THREE.BoxGeometry(0.95, 0.62, 0.95), bodyM, 0, 0.31, 0));
  g.add(mesh(new THREE.BoxGeometry(1.04, 0.16, 1.04), darkM, 0, 0.7, 0));
  g.add(mesh(new THREE.BoxGeometry(1.0, 0.18, 1.0), bandM, 0, 0.4, 0, false));
  for (const sx of [-1, 1]) for (const sz of [-1, 1])
    g.add(mesh(new THREE.BoxGeometry(0.12, 0.66, 0.12), darkM, sx * 0.44, 0.33, sz * 0.44, false));
  return g;
}
function spawnCrate(item, count, lat, lon) {
  const n = latLonToVec3(Number(lat) || 0, Number(lon) || 0, 0).normalize();
  const pos = n.clone().multiplyScalar(R + heightFor(n) + 0.05);
  const g = makeCrateMesh(item);
  g.position.copy(pos);
  orientOnSphere(g, pos, rand(Math.PI * 2));
  scene.add(g);
  const entry = { item, count: Math.max(1, Math.floor(Number(count) || 1)), mesh: g, pos: g.position.clone() };
  const it = {
    id: 'crate' + (++crateSeq), pos: g.position.clone(), crate: entry, kind: '📦 CRATE',
    label: () => `📦 ${entry.count} ${CRATE_ICONS[entry.item] || '📦'} ${entry.item} — take`,
    onUse: () => takeCrate(entry),
  };
  entry.interact = it;
  addInteract(it);
  groundCrates.push(entry);
  return entry;
}
function dropCrate(item, count, fromPos) {
  count = Math.max(0, Math.floor(Number(count) || 0));
  if (count <= 0 || !fromPos) return null;
  const n = fromPos.clone().normalize();
  const groundPos = n.clone().multiplyScalar(R + heightFor(n) + 0.05);
  for (const e of groundCrates) {
    if (e.item === item && e.mesh.position.distanceTo(groundPos) < 2.4) {
      e.count += count;
      try { saveCheckpoint(); } catch { /* noop */ }
      return e;
    }
  }
  const ll = normalToLatLon(n);
  const entry = spawnCrate(item, count, ll.lat, ll.lon);
  try { saveCheckpoint(); } catch { /* noop */ }
  return entry;
}
function removeCrate(entry) {
  const ix = groundCrates.indexOf(entry);
  if (ix >= 0) groundCrates.splice(ix, 1);
  if (entry.mesh) scene.remove(entry.mesh);
  if (entry.interact) {
    const jx = interactables.indexOf(entry.interact);
    if (jx >= 0) interactables.splice(jx, 1);
    if (activeTask?.interact === entry.interact) { try { clearAutoTask(); } catch { /* noop */ } }
    entry.interact = null;
  }
}
function clearAllCrates() {
  for (const e of [...groundCrates]) removeCrate(e);
}
function takeCrate(entry) {
  if (!entry || entry.count <= 0) return 0;
  const room = Math.max(0, packCap() - packSize());
  if (room <= 0) { toast('🎒 Pack full — make room first (use or store goods).'); return 0; }
  const take = Math.min(entry.count, room);
  inv[entry.item] = (inv[entry.item] || 0) + take;
  try { if (entry.item === 'gold' && Life?.stats) Life.stats.goldEarned += take; } catch { /* noop */ }
  entry.count -= take;
  toast(`📦 Took ${take} ${CRATE_ICONS[entry.item] || '📦'} ${entry.item}.`);
  chime(640);
  if (onGainXp) onGainXp(4, entry.mesh.position.clone());
  if (entry.count <= 0) removeCrate(entry);
  renderStats();
  try { saveCheckpoint(); } catch { /* noop */ }
  return take;
}
tickers.push((t, dt) => {
  for (let i = chunks.length - 1; i >= 0; i--) {
    const c = chunks[i];
    c.life -= dt;
    c.m.position.lerp(player.position, Math.min(1, dt * 6));
    c.m.rotation.x += dt * 6;
    if (c.life <= 0) { scene.remove(c.m); c.m.geometry.dispose(); chunks.splice(i, 1); }
  }
});
// axe chop: a real over-the-shoulder, angled chop authored as keyframed poses.
// chopT runs 0..1 over CHOP_DUR; the wood hit lands at CHOP_IMPACT.
const CHOP_DUR = 0.72, CHOP_IMPACT = 0.5;
let chopT = 0;
let gatherSweet = false, gatherCombo = 0, gatherTapLock = false, gatherTapped = false;
let lampHeld = false; // Digit3: carry the star lantern during the day too
let huntVisualT = 0; // brief window when a hunt shows the ranged tool on the hero
let chopQueue = null; // { nd, fired } — logic fires on the contact frame
let attackT = 0; // separate diagonal combat slash
let camShake = 0; // impact kick
function addShake(a) { camShake = Math.min(0.45, camShake + a); }
let gripBlend = 0; // 0 = arms free, 1 = both hands closed on the axe handle
let wadeBlend = 0; // 0 = dry stride, 1 = high-stepping wade
let swimBlend = 0, swimPhase = 0; // 0 = dry, 1 = swimming stroke
let swimSink = 0, swimWarnStage = 0, drownTickT = 0;
let heroBuildHold = false; // show the hammer while hauling/raising it on a build site
let chopImpactFx = null; // one-shot callback fired on the next swing's contact frame
let gatherAction = 'chop';
function nodeGatherAction(nd) {
  if (!nd) return 'chop';
  if (nd.item === 'wool' || nd.verb === 'Shear') return 'shear';
  if (nd.verb === 'Pick' || nd.item === 'remedy' || nd.verb === 'Gather') return 'pick';
  if (nd.verb === 'Mine' || nd.item === 'stone') return 'chop';
  return 'chop';
}
function startChop(nd, action) {
  chopT = 0.0001;
  chopQueue = nd ? { nd, fired: false } : null;
  gatherAction = action || nodeGatherAction(nd);
}
function swingChop(nd) { if (nd) startChop(nd); }
function hideGatherTimingUI() {
  const el = document.getElementById('gather-timing');
  if (el) el.classList.add('hidden');
}
function updateGatherTimingUI() {
  const el = document.getElementById('gather-timing');
  if (!el) return;
  if (chopT <= 0) { el.classList.add('hidden'); return; }
  el.classList.remove('hidden');
  el.classList.toggle('sweet', gatherSweet);
  const marker = el.querySelector('.gt-marker');
  if (marker) marker.style.left = `${Math.min(100, Math.max(0, chopT * 100))}%`;
  const combo = document.getElementById('gather-combo');
  if (combo) combo.textContent = gatherCombo > 1 ? `×${gatherCombo}` : '';
}
function tryGatherTiming() {
  if (chopT <= 0 || gatherTapLock || playerDead) return;
  gatherTapLock = true;
  gatherTapped = true;
  const err = Math.abs(chopT - CHOP_IMPACT);
  if (err <= 0.14) {
    gatherSweet = true;
    gatherCombo++;
    chime(760 + Math.min(10, gatherCombo) * 70);
    spawnPopup(player.position.clone(), `SWEET SPOT ×${gatherCombo}`, '#9df0a8', true);
    burst(player.position.clone().addScaledVector(player.position.clone().normalize(), 1.1), 0x9df0a8, 12, 1.8);
  } else {
    gatherCombo = 0;
    chime(240);
    spawnPopup(player.position.clone(), 'off beat', '#9fdcff');
  }
  updateGatherTimingUI();
}
function startAttack() { attackT = 0.0001; sfxSwing(); }
// keyframe sampler: [[t, value], ...] with smoothstep easing between keys
function kfAt(keys, t) {
  if (t <= keys[0][0]) return keys[0][1];
  for (let i = 1; i < keys.length; i++) {
    if (t <= keys[i][0]) {
      const [t0, v0] = keys[i - 1], [t1, v1] = keys[i];
      const u = t1 > t0 ? THREE.MathUtils.smoothstep((t - t0) / (t1 - t0), 0, 1) : 1;
      return v0 + (v1 - v0) * u;
    }
  }
  return keys[keys.length - 1][1];
}
const CHOP = {
  yaw: [[0, 0], [0.16, 0.34], [0.34, 0.38], [0.48, -0.30], [0.56, -0.36], [0.76, -0.08], [1, 0]],
  pitch: [[0, 0], [0.18, -0.13], [0.34, -0.17], [0.48, 0.26], [0.56, 0.30], [0.76, 0.08], [1, 0]],
  roll: [[0, 0], [0.2, -0.26], [0.34, -0.31], [0.48, 0.30], [0.56, 0.34], [0.78, 0.06], [1, 0]],
  shR: [[0, 0], [0.18, 1.95], [0.34, 2.12], [0.48, -0.70], [0.56, -0.62], [0.78, -0.20], [1, 0]],
  shL: [[0, 0], [0.18, 1.78], [0.34, 1.94], [0.48, -0.62], [0.56, -0.55], [0.78, -0.16], [1, 0]],
  elR: [[0, -0.35], [0.18, -1.15], [0.34, -1.25], [0.48, -0.30], [0.56, -0.24], [0.78, -0.30], [1, -0.35]],
  elL: [[0, -0.4], [0.18, -1.25], [0.34, -1.35], [0.48, -0.28], [0.56, -0.22], [0.78, -0.32], [1, -0.4]],
  wrist: [[0, 0], [0.2, 1.45], [0.34, 1.60], [0.48, -0.35], [0.56, -0.30], [0.78, 0.10], [1, 0]],
  grip: [[0, 0], [0.1, 1], [0.62, 1], [0.86, 0], [1, 0]],
  lunge: [[0, 0], [0.34, 0], [0.48, -0.12], [0.6, -0.07], [1, 0]],
  headYaw: [[0, 0], [0.2, -0.18], [0.36, -0.2], [0.48, 0.16], [0.6, 0.2], [0.8, 0.04], [1, 0]],
  headPitch: [[0, 0], [0.2, 0.08], [0.34, 0.1], [0.48, -0.12], [0.56, -0.14], [0.78, 0], [1, 0]],
};
const PICK = {
  yaw: [[0, 0], [0.2, -0.12], [0.45, -0.2], [0.7, -0.05], [1, 0]],
  pitch: [[0, 0], [0.2, 0.22], [0.45, 0.32], [0.72, 0.16], [1, 0]],
  roll: [[0, 0], [0.3, -0.12], [0.6, -0.08], [1, 0]],
  shR: [[0, 0], [0.2, -0.55], [0.45, -0.95], [0.7, -0.4], [1, 0]],
  shL: [[0, 0], [0.2, -0.15], [0.45, -0.25], [0.7, -0.1], [1, 0]],
  elR: [[0, -0.35], [0.2, -0.75], [0.45, -0.55], [0.7, -0.5], [1, -0.35]],
  elL: [[0, -0.35], [0.3, -0.5], [0.7, -0.35], [1, -0.35]],
  wrist: [[0, 0], [0.3, 0.4], [0.5, 0.7], [0.8, 0.2], [1, 0]],
  grip: [[0, 0], [0.2, 0.35], [0.7, 0.3], [1, 0]],
  lunge: [[0, 0], [0.3, -0.04], [0.7, -0.02], [1, 0]],
  crouch: [[0, 0], [0.2, 0.08], [0.55, 0.2], [0.8, 0.06], [1, 0]],
  headYaw: [[0, 0], [0.3, 0.14], [0.7, 0.08], [1, 0]],
  headPitch: [[0, 0], [0.25, 0.28], [0.6, 0.35], [0.85, 0.1], [1, 0]],
};
const SHEAR = {
  yaw: [[0, 0], [0.2, 0.16], [0.5, 0.22], [0.8, 0.05], [1, 0]],
  pitch: [[0, 0], [0.2, 0.3], [0.5, 0.42], [0.8, 0.18], [1, 0]],
  roll: [[0, 0], [0.3, 0], [1, 0]],
  shR: [[0, 0], [0.2, -0.75], [0.5, -0.95], [0.8, -0.55], [1, 0]],
  shL: [[0, 0], [0.2, -0.7], [0.5, -0.9], [0.8, -0.5], [1, 0]],
  elR: [[0, -0.35], [0.2, -1.0], [0.5, -0.7], [0.8, -0.6], [1, -0.35]],
  elL: [[0, -0.35], [0.2, -1.0], [0.5, -0.7], [0.8, -0.6], [1, -0.35]],
  wrist: [[0, 0], [0.3, 0.6], [0.6, 0.9], [0.85, 0.2], [1, 0]],
  grip: [[0, 0], [0.2, 0.5], [0.75, 0.45], [1, 0]],
  lunge: [[0, 0], [0.3, -0.03], [0.7, -0.02], [1, 0]],
  crouch: [[0, 0], [0.2, 0.16], [0.55, 0.26], [0.8, 0.1], [1, 0]],
  headYaw: [[0, 0], [0.3, 0.1], [0.7, -0.05], [1, 0]],
  headPitch: [[0, 0], [0.25, 0.3], [0.6, 0.36], [0.85, 0.12], [1, 0]],
};
// hammering: a short wind-up over the shoulder, then a crisp strike down and forward
const BUILD = {
  yaw: [[0, 0], [0.24, 0.1], [0.5, -0.1], [0.72, -0.02], [1, 0]],
  pitch: [[0, 0], [0.24, -0.14], [0.5, 0.24], [0.66, 0.16], [1, 0]],
  roll: [[0, 0], [0.3, -0.14], [0.6, 0.1], [1, 0]],
  shR: [[0, 0], [0.24, 1.55], [0.48, 1.35], [0.6, -0.65], [0.72, -0.45], [1, 0]],
  shL: [[0, 0], [0.3, 0.25], [0.6, 0.12], [1, 0]],
  elR: [[0, -0.35], [0.22, -1.05], [0.5, -0.45], [0.65, -0.55], [1, -0.35]],
  elL: [[0, -0.35], [0.3, -0.7], [0.6, -0.55], [1, -0.35]],
  wrist: [[0, 0], [0.24, 0.8], [0.55, 0.2], [1, 0]],
  grip: [[0, 0], [0.1, 1], [0.78, 1], [0.9, 0], [1, 0]],
  lunge: [[0, 0], [0.3, -0.04], [0.6, -0.08], [0.8, -0.04], [1, 0]],
  crouch: [[0, 0], [0.25, 0.05], [0.55, 0.12], [0.8, 0.06], [1, 0]],
  headYaw: [[0, 0], [0.3, -0.06], [0.7, 0.03], [1, 0]],
  headPitch: [[0, 0], [0.24, 0.18], [0.6, 0.12], [1, 0]],
};
const _idlePose = {
  active: false, t: 0, yaw: 0, pitch: 0, roll: 0, shR: 0, shL: 0, elR: -0.35, elL: -0.4,
  wrist: 0, grip: 0, lunge: 0, crouch: 0, headYaw: 0, headPitch: 0, useTool: true, tool: 'axe',
};
function poseSetForAction(action) {
  return action === 'pick' ? PICK : action === 'shear' ? SHEAR : action === 'build' ? BUILD : CHOP;
}
function currentChopPose() {
  if (chopT <= 0) return _idlePose;
  const t = Math.min(1, chopT);
  const set = poseSetForAction(gatherAction);
  return {
    active: true, t, useTool: set === CHOP, tool: set === CHOP ? 'axe' : set === BUILD ? 'hammer' : null,
    yaw: kfAt(set.yaw, t), pitch: kfAt(set.pitch, t), roll: kfAt(set.roll, t),
    shR: kfAt(set.shR, t), shL: kfAt(set.shL, t),
    elR: kfAt(set.elR, t), elL: kfAt(set.elL, t),
    wrist: kfAt(set.wrist, t), grip: kfAt(set.grip, t),
    lunge: kfAt(set.lunge, t), crouch: set.crouch ? kfAt(set.crouch, t) : 0,
    headYaw: kfAt(set.headYaw, t), headPitch: kfAt(set.headPitch, t),
  };
}
// combat: a flatter diagonal slash, separate from the wood chop
const ATK = {
  yaw: [[0, 0], [0.2, -0.35], [0.42, 0.42], [0.6, 0.38], [1, 0]],
  shR: [[0, 0], [0.2, -1.5], [0.42, -0.5], [0.6, -0.6], [1, 0]],
  shL: [[0, 0], [0.2, -0.9], [0.42, -0.35], [0.6, -0.45], [1, 0]],
  elR: [[0, -0.35], [0.2, -1.1], [0.42, -0.15], [0.6, -0.25], [1, -0.35]],
  wrist: [[0, 0], [0.2, -0.5], [0.42, 0.7], [0.6, 0.5], [1, 0]],
};
function currentAttackPose() {
  if (attackT <= 0) return null;
  const t = Math.min(1, attackT);
  return {
    t, yaw: kfAt(ATK.yaw, t), shR: kfAt(ATK.shR, t), shL: kfAt(ATK.shL, t),
    elR: kfAt(ATK.elR, t), wrist: kfAt(ATK.wrist, t),
  };
}

const _q1 = new THREE.Quaternion(), _q2 = new THREE.Quaternion();
const _X = new THREE.Vector3(1, 0, 0);
tickers.push((t, dt) => {
  if (chopT > 0) {
    const prev = chopT;
    chopT += dt / CHOP_DUR;
    updateGatherTimingUI();
    if (chopQueue && !chopQueue.fired && prev < CHOP_IMPACT && chopT >= CHOP_IMPACT) {
      chopQueue.fired = true;
      try { gatherHit(chopQueue.nd); } catch { /* node vanished */ }
      if (chopImpactFx) { const fx = chopImpactFx; chopImpactFx = null; try { fx(); } catch { /* noop */ } }
    }
    if (chopT >= 1) {
      chopT = 0; chopQueue = null;
      if (!gatherTapped) gatherCombo = 0;
      gatherTapped = false;
      gatherTapLock = false;
      gatherSweet = false;
      hideGatherTimingUI();
    }
  }
  if (attackT > 0) { attackT += dt / 0.55; if (attackT >= 1) attackT = 0; }
  for (const nd of nodes) {
    if (nd.depleted) { nd.respawnT -= dt; if (nd.respawnT <= 0) regrowNode(nd); }
    if (nd.shakeRoot && nd.shake > 0) {
      nd.shake = Math.max(0, nd.shake - dt * 2.5);
      const s = nd.shake * 0.12;
      const push = nd.shakeDir ? nd.shake * 0.1 : 0;
      if (nd.shake > 0) {
        nd.shakeRoot.position.set(
          nd.home.x + rand(-s, s) + (nd.shakeDir ? nd.shakeDir.x * push : 0),
          nd.home.y + rand(-s, s),
          nd.home.z + rand(-s, s) + (nd.shakeDir ? nd.shakeDir.z * push : 0));
      } else nd.shakeRoot.position.copy(nd.home);
    }
    if (nd.fallRoot) {
      if (nd.fall !== nd.fallTarget) {
        if (!nd.homeQ) nd.homeQ = nd.fallRoot.quaternion.clone();
        const dir = Math.sign(nd.fallTarget - nd.fall);
        nd.fall = THREE.MathUtils.clamp(nd.fall + dir * dt * 1.4, 0, 1);
        if (nd.fall === 1 && nd.fallTarget === 1 && !nd.thudded) { nd.thudded = true; chime(120); }
      }
      if (nd.fall > 0) {
        const e = nd.fall * nd.fall * nd.fall; // ease-in: tips faster as it goes
        _q1.setFromAxisAngle(UP, nd.fallYaw || 0);
        _q2.setFromAxisAngle(_X, 1.45 * e);
        nd.fallRoot.quaternion.copy(nd.homeQ).multiply(_q1).multiply(_q2);
      } else if (nd.homeQ) {
        nd.fallRoot.quaternion.copy(nd.homeQ);
        nd.homeQ = null;
      }
    }
  }
});

// ---------- prop builders ----------
function steppingStones(pts, colorHex = 0xf7e8bd, size = 0.55) {
  const g = new THREE.Group();
  const m = mat(colorHex);
  pts.forEach(([la, lo], i) => {
    const p = latLonToVec3(la, lo, heightFor(latLonToVec3(la, lo, 0).normalize()) + 0.12);
    const s = mesh(new THREE.DodecahedronGeometry(size * (1 - i * 0.008), 0), m);
    orientOnSphere(s, p, rand(Math.PI * 2));
    s.scale.y = 0.35;
    g.add(s);
  });
  scene.add(g);
  return g;
}
const _pineBarkM = mat(0x7c4e2a, { roughness: 0.94 });
const _pineGreens = [
  mat(0x257c45),
  mat(0x329850),
  mat(0x45b25e),
];
const _aoDiscGeo = new THREE.CircleGeometry(1.15, 16).rotateX(-Math.PI / 2);
const _aoDiscMat = new THREE.MeshBasicMaterial({ color: 0x0a1a10, transparent: true, opacity: 0.22, depthWrite: false });
function makeTree(h = 3) {
  const g = new THREE.Group();
  const ao = mesh(_aoDiscGeo, _aoDiscMat, 0, 0.03, 0, false);
  g.add(ao);
  // 6-sided origami bark trunk
  g.add(mesh(new THREE.CylinderGeometry(0.16, 0.26, 1.35, 6), _pineBarkM, 0, 0.68, 0));
  // 3 stacked 5-sided origami cones rotated 0.55 rad per tier
  const tiers = [
    { r: 1.55, ch: 1.65, y: 1.85, m: 0 },
    { r: 1.22, ch: 1.48, y: 2.72, m: 1 },
    { r: 0.86, ch: 1.28, y: 3.55, m: 2 },
  ];
  for (let i = 0; i < tiers.length; i++) {
    const t = tiers[i];
    const cone = mesh(new THREE.ConeGeometry(t.r, t.ch, 5), _pineGreens[t.m], 0, t.y, 0);
    cone.rotation.y = i * 0.55;
    g.add(cone);
  }
  g.scale.setScalar(h / 3);
  return g;
}
function makePine(x, z, s) { const t = makeTree(s); t.position.set(x, z, 0); return t; }
function scatterOnSphere(group, latC, lonC, spread, count, factory, onPlace) {
  for (let i = 0; i < count; i++) {
    const la = latC + rand(-spread, spread), lo = lonC + rand(-spread, spread);
    const base = latLonToVec3(la, lo, 0);
    const p = latLonToVec3(la, lo, heightFor(base.normalize()) + 0.05);
    const o = factory(i);
    orientOnSphere(o, p, rand(Math.PI * 2));
    group.add(o);
    if (onPlace) onPlace(o, la, lo);
  }
}
function makeSheep(scale = 1) {
  const g = new THREE.Group();
  const woolM = mat(0xf6f3eb);
  const skinM = mat(0x36302d);
  const eyeM = mat(0x110e0c);
  const eyeGlint = mat(0xffffff);
  const wool = new THREE.Group();
  wool.position.set(0, 0.67, 0);
  wool.scale.set(0.74, 0.64, 1.08);
  g.add(wool);
  wool.add(mesh(new THREE.IcosahedronGeometry(0.5, 1), woolM, 0, 0, 0));
  wool.add(mesh(new THREE.IcosahedronGeometry(0.35, 1), woolM, 0, 0.03, 0.52, false));
  wool.add(mesh(new THREE.IcosahedronGeometry(0.34, 1), woolM, 0, 0.03, -0.52, false));
  for (const [wx, wy, wz, wr] of [[0.32, 0.06, 0.18, 0.25], [-0.32, 0.06, 0.18, 0.25], [0.3, 0.04, -0.22, 0.24], [-0.3, 0.04, -0.22, 0.24], [0, 0.34, 0.06, 0.22]]) {
    wool.add(mesh(new THREE.IcosahedronGeometry(wr, 1), woolM, wx, wy, wz, false));
  }
  const neck = mesh(new THREE.CylinderGeometry(0.11, 0.15, 0.28, 6), woolM, 0, 0.76, 0.55);
  neck.rotation.x = 0.5;
  g.add(neck);
  const head = new THREE.Group(); head.position.set(0, 0.88, 0.68); g.add(head);
  const skull = mesh(new THREE.IcosahedronGeometry(0.18, 1), skinM, 0, 0, 0.03);
  skull.scale.set(0.95, 1.0, 1.15); head.add(skull);
  head.add(mesh(new THREE.IcosahedronGeometry(0.16, 1), woolM, 0, 0.095, -0.04, false));
  head.add(mesh(new THREE.IcosahedronGeometry(0.105, 0), mat(0x28211e), 0, -0.055, 0.17, false));
  const ears = [];
  for (const sx of [-1, 1]) {
    const ear = mesh(new THREE.ConeGeometry(0.05, 0.16, 4), skinM, sx * 0.19, 0.01, 0.02, false);
    ear.scale.set(0.7, 1.0, 0.45);
    ear.rotation.z = -sx * (Math.PI / 2 + 0.28);
    head.add(ear); ears.push(ear);
    head.add(mesh(new THREE.IcosahedronGeometry(0.036, 0), eyeM, sx * 0.092, 0.06, 0.155, false));
    head.add(mesh(new THREE.IcosahedronGeometry(0.012, 0), eyeGlint, sx * 0.085, 0.072, 0.185, false));
  }
  const legs = [];
  for (const [lx, lz] of [[0.20, 0.34], [-0.20, 0.34], [0.20, -0.36], [-0.20, -0.36]]) {
    const hip = new THREE.Group();
    hip.position.set(lx, 0.46, lz);
    hip.add(mesh(new THREE.CylinderGeometry(0.056, 0.042, 0.40, 6), skinM, 0, -0.19, 0, false));
    hip.add(mesh(new THREE.CylinderGeometry(0.052, 0.062, 0.085, 6), mat(0x1b1715), 0, -0.39, 0.01, false));
    g.add(hip); legs.push(hip);
  }
  const tail = new THREE.Group(); tail.position.set(0, 0.70, -0.74);
  tail.add(mesh(new THREE.IcosahedronGeometry(0.1, 0), woolM, 0, 0, -0.04, false));
  g.add(tail);
  g.scale.setScalar(scale);
  g.userData.wool = wool;
  g.userData.anim = {
    legs, head, tail, body: wool, ears, earBase: ears.map((e) => e.rotation.z),
    bodyBob: 0.022, cadence: 6.2, amp: 0.42, graze: 0.62, grazeSpeed: 0.5, headDrop: 0.10, tailAmp: 0.4, tailSpeed: 3.2,
  };
  return g;
}
function makeBear(scale = 1, cub = false) {
  const g = new THREE.Group();
  const fur = mat(cub ? 0xf6fbff : 0xf0f6fc);
  const darkM = mat(0x222222);
  const body = mesh(new THREE.IcosahedronGeometry(1, 1), fur, 0, 0.9, 0);
  body.scale.set(1.5, 0.9, 0.9); g.add(body);
  g.add(mesh(new THREE.IcosahedronGeometry(0.5, 1), fur, 0.45, 1.32, 0, false));
  g.add(mesh(new THREE.IcosahedronGeometry(0.42, 1), fur, 1.02, 1.12, 0, false));
  const headPivot = new THREE.Group();
  headPivot.position.set(1.4, 1.2, 0);
  g.add(headPivot);
  const head = mesh(new THREE.IcosahedronGeometry(0.55, 1), fur, 0.1, 0, 0);
  headPivot.add(head);
  headPivot.add(mesh(new THREE.IcosahedronGeometry(0.28, 1), mat(0xf7fbff), 0.5, -0.12, 0, false));
  headPivot.add(mesh(new THREE.IcosahedronGeometry(0.11, 0), darkM, 0.72, -0.06, 0, false));
  const eyeL = mesh(new THREE.IcosahedronGeometry(0.09, 0), darkM, 0.35, 0.16, 0.28, false);
  const eyeR = mesh(new THREE.IcosahedronGeometry(0.09, 0), darkM, 0.35, 0.16, -0.28, false);
  headPivot.add(eyeL, eyeR);
  const earL = mesh(new THREE.IcosahedronGeometry(0.18, 0), fur, -0.1, 0.5, 0.32, false);
  const earR = mesh(new THREE.IcosahedronGeometry(0.18, 0), fur, -0.1, 0.5, -0.32, false);
  const inL = mesh(new THREE.IcosahedronGeometry(0.1, 0), mat(0xdfe9f1), -0.02, 0.48, 0.34, false);
  const inR = mesh(new THREE.IcosahedronGeometry(0.1, 0), mat(0xdfe9f1), -0.02, 0.48, -0.34, false);
  headPivot.add(earL, earR, inL, inR);
  const tail = mesh(new THREE.IcosahedronGeometry(0.2, 0), fur, -1.4, 0.9, 0, false);
  g.add(tail);
  const legs = [];
  for (const [lx, lz] of [[-0.7, 0.4], [0.7, 0.4], [-0.7, -0.4], [0.7, -0.4]]) {
    const pivot = new THREE.Group();
    pivot.position.set(lx, 0.6, lz);
    const leg = mesh(new THREE.CylinderGeometry(0.22, 0.25, 0.8, 6), fur, 0, -0.3, 0);
    pivot.add(leg);
    const paw = mesh(new THREE.IcosahedronGeometry(0.22, 1), mat(0xf0f7fd), 0, -0.68, 0.05, false);
    paw.scale.y = 0.8; pivot.add(paw);
    for (let k = -1; k <= 1; k++) {
      const claw = mesh(new THREE.ConeGeometry(0.035, 0.14, 4), darkM, 0.1, -0.72, 0.05 + k * 0.1, false);
      claw.rotation.z = -Math.PI / 2;
      pivot.add(claw);
    }
    g.add(pivot);
    legs.push(pivot);
  }
  g.scale.setScalar(scale);
  g.userData.bearAnim = { body, headPivot, legs, tail, phase: rand(Math.PI * 2), cub };
  return g;
}
function makeSeal() {
  const g = new THREE.Group();
  const m = mat(0x7d8b96);
  const darkM = mat(0x3c454d);
  const body = new THREE.Group(); g.add(body);
  const trunk = mesh(new THREE.CylinderGeometry(0.28, 0.24, 0.9, 6), m, 0, 0.36, 0);
  trunk.rotation.z = Math.PI / 2;
  body.add(trunk);
  const head = new THREE.Group(); head.position.set(0.52, 0.46, 0); g.add(head);
  head.add(mesh(new THREE.IcosahedronGeometry(0.28, 1), m, 0.06, 0, 0));
  head.add(mesh(new THREE.IcosahedronGeometry(0.15, 0), m, 0.24, -0.06, 0, false));
  head.add(mesh(new THREE.IcosahedronGeometry(0.05, 0), darkM, 0.36, -0.05, 0, false));
  for (const sx of [-1, 1]) {
    head.add(mesh(new THREE.IcosahedronGeometry(0.045, 0), mat(0x1a1512), 0.16, 0.1, sx * 0.17, false));
    for (let k = 0; k < 3; k++) {
      const wk = mesh(new THREE.BoxGeometry(0.2, 0.012, 0.012), mat(0xe8eef2), 0.28, -0.09 + k * 0.05, sx * 0.12, false);
      wk.rotation.y = sx * (0.3 - k * 0.3);
      head.add(wk);
    }
  }
  const flippers = [];
  for (const sx of [-1, 1]) {
    const fl = mesh(new THREE.IcosahedronGeometry(0.16, 0), m, 0.34, 0.1, sx * 0.3, false);
    fl.scale.set(1.5, 0.25, 0.8);
    fl.rotation.y = sx * 0.4;
    body.add(fl); flippers.push(fl);
  }
  const tail = new THREE.Group(); tail.position.set(-0.62, 0.32, 0); g.add(tail);
  for (const sx of [-1, 1]) {
    const hf = mesh(new THREE.ConeGeometry(0.12, 0.42, 5), m, -0.18, 0, sx * 0.1, false);
    hf.rotation.z = Math.PI / 2 + 0.3;
    hf.rotation.y = sx * 0.45;
    tail.add(hf);
  }
  const ph = rand(Math.PI * 2);
  const flipBase = flippers.map((f) => f.rotation.y);
  tickers.push((t) => {
    const breath = Math.sin(t * 2.2 + ph);
    body.position.y = breath * 0.03;
    body.scale.y = 1 + breath * 0.04;
    const look = Math.max(0, Math.sin(t * 0.8 + ph));
    head.position.y = 0.46 + look * 0.22; // periscope
    head.rotation.z = look * 0.28;
    head.rotation.y = Math.sin(t * 0.35 + ph) * 0.3;
    tail.rotation.y = Math.sin(t * 3 + ph) * 0.4;
    flippers.forEach((f, i) => (f.rotation.y = flipBase[i] + Math.sin(t * 2.4 + ph + i) * 0.18));
  });
  return g;
}
// shared origami palm assets (V-creased triangular folded fronds + 6-sided curved trunk)
const _palmTrunkGeo = new THREE.CylinderGeometry(0.92, 1.16, 1, 6);
const _palmNutGeo = new THREE.IcosahedronGeometry(0.18, 0);
const _palmBark = mat(0x9e713e, { roughness: 0.94 });
const _palmBarkDark = mat(0x875d30, { roughness: 0.95 });
const _palmNutM = mat(0x6b4528, { roughness: 0.9 });
const _palmFronds = [
  mat(0x2fa84f, { side: THREE.DoubleSide }),
  mat(0x45bf5e, { side: THREE.DoubleSide }),
];
// Crisp 2-segment drooping folded V-creased triangular origami palm frond with central midrib ridge
const _origamiPalmFrondGeo = (() => {
  const geo = new THREE.BufferGeometry();
  const p = [
    // Inner segment (base -> mid)
    0, 0, 0,   1.25, 0.28, 0,   0.95, 0.14, 0.36,
    0, 0, 0,   0.95, 0.14, -0.36,  1.25, 0.28, 0,
    // Outer drooping triangular tip (mid -> tip)
    1.25, 0.28, 0,   2.55, -0.45, 0,   0.95, 0.14, 0.36,
    1.25, 0.28, 0,   0.95, 0.14, -0.36,  2.55, -0.45, 0,
  ];
  geo.setAttribute('position', new THREE.Float32BufferAttribute(p, 3));
  geo.computeVertexNormals();
  return geo;
})();
function makePalm(h = rand(3.6, 4.8), lean = rand(0.05, 0.11)) {
  const g = new THREE.Group();
  g.add(mesh(_aoDiscGeo, _aoDiscMat, 0, 0.03, 0, false));
  // 5-segment 6-sided tapering warm ochre/brown trunk
  const segs = 5, segH = h / segs;
  let cx = 0, cy = 0;
  for (let s = 0; s < segs; s++) {
    const f = s / (segs - 1);
    const r = 0.34 - 0.15 * f;
    const ang = -lean * s * 0.85;
    const seg = mesh(_palmTrunkGeo, s % 2 ? _palmBarkDark : _palmBark, cx, cy + segH / 2, 0);
    seg.scale.set(r, segH + 0.08, r);
    seg.rotation.z = ang;
    g.add(seg);
    cx += Math.sin(-ang) * segH;
    cy += Math.cos(-ang) * segH * 0.985;
  }
  const crown = new THREE.Group();
  crown.position.set(cx, cy + 0.04, 0);
  g.add(crown);
  for (let k = 0; k < 3; k++) {
    const a = (k / 3) * Math.PI * 2 + rand(0.3);
    crown.add(mesh(_palmNutGeo, _palmNutM, Math.cos(a) * 0.24, -0.14, Math.sin(a) * 0.24, false));
  }
  for (let i = 0; i < 7; i++) {
    const holder = new THREE.Group();
    holder.position.set(0, 0.18, 0);
    holder.rotation.y = (i / 7) * Math.PI * 2 + rand(0.18);
    holder.rotation.z = (i < 4) ? rand(-0.22, -0.06) : rand(0.14, 0.34);
    const frond = mesh(_origamiPalmFrondGeo, _palmFronds[i % 2], 0, 0, 0, false);
    const fs = rand(0.92, 1.12);
    frond.scale.set(fs, fs, fs);
    holder.add(frond);
    crown.add(holder);
  }
  const ph = rand(Math.PI * 2);
  tickers.push((t) => {
    crown.rotation.z = Math.sin(t * 1.1 + ph) * 0.048;
    crown.rotation.x = Math.cos(t * 0.85 + ph) * 0.038;
  });
  return g;
}
function makeCrystal(s = 1) {
  const g = new THREE.Group();
  const cm = mat(0x58bed0, { emissive: 0x0d546a, emissiveIntensity: 0.25 });
  const cmLight = mat(0x80dce8, { emissive: 0x166882, emissiveIntensity: 0.28 });
  const baseM = mat(0x7d92a4);
  const rock = mesh(new THREE.IcosahedronGeometry(0.9, 0), baseM, 0, 0.16, 0, false);
  rock.scale.set(1.2, 0.35, 1.1); g.add(rock);
  const shards = [
    [0, 1.6, 0, 0.58, 2.4, 0.58, 0, 0, cm],
    [0.74, 1.0, 0.28, 0.40, 1.7, 0.40, 0.12, -0.34, cmLight],
    [-0.62, 0.85, -0.24, 0.36, 1.4, 0.36, -0.18, 0.38, cm],
    [0.15, 0.72, -0.58, 0.30, 1.2, 0.30, -0.32, 0.08, cmLight],
  ];
  for (const [x, y, z, sx, sy, sz, rx, rz, m] of shards) {
    const sh = mesh(new THREE.CylinderGeometry(0.03, 0.62, 1.4, 5), m, x, y, z);
    sh.scale.set(sx, sy / 1.4, sz); sh.rotation.set(rx, rand(3), rz);
    g.add(sh);
  }
  g.scale.setScalar(s);
  tickers.push((t) => { cm.emissiveIntensity = 0.22 + Math.sin(t * 2 + s * 5) * 0.12; });
  return g;
}

function makeOrchardTree(fruitColor = 0xe8c96a, blossom = false) {
  const g = new THREE.Group();
  const bark = _pineBarkM;
  const leafDark = mat(blossom ? 0xec8eb4 : 0x328a3f);
  const leafMid = mat(blossom ? 0xf8adc9 : 0x46a652);
  const leafLight = mat(blossom ? 0xffd7e6 : 0x67cc6e);
  g.add(mesh(_aoDiscGeo, _aoDiscMat, 0, 0.03, 0, false));
  g.add(mesh(new THREE.CylinderGeometry(0.24, 0.38, 0.45, 6), bark, 0, 0.22, 0));
  g.add(mesh(new THREE.CylinderGeometry(0.17, 0.26, 1.6, 6), bark, 0, 0.88, 0));
  for (let b = 0; b < 4; b++) {
    const ba = (b / 4) * Math.PI * 2 + 0.35;
    const limb = mesh(new THREE.CylinderGeometry(0.065, 0.125, 1.05, 5), bark, Math.cos(ba) * 0.32, 1.7, Math.sin(ba) * 0.32);
    limb.rotation.z = -Math.cos(ba) * 0.58;
    limb.rotation.x = Math.sin(ba) * 0.58;
    g.add(limb);
  }
  const puffs = [
    [0, 2.32, 0, 1.15, 0.96, 1.15, leafDark, true],
    [0.72, 2.02, 0.36, 0.82, 0.72, 0.82, leafMid, false],
    [-0.68, 2.06, -0.34, 0.8, 0.7, 0.8, leafMid, false],
    [-0.22, 2.12, 0.72, 0.76, 0.68, 0.76, leafMid, false],
    [0.24, 2.15, -0.66, 0.72, 0.66, 0.72, leafDark, false],
    [0.12, 2.92, -0.06, 0.72, 0.56, 0.72, leafLight, false],
  ];
  for (const [px, py, pz, sx, sy, sz, m, sh] of puffs) {
    const p = mesh(new THREE.IcosahedronGeometry(1, 1), m, px, py, pz, sh);
    p.scale.set(sx, sy, sz);
    g.add(p);
  }
  const fruitM = mat(fruitColor);
  const stemM = mat(0x4a3320);
  const blossomM = mat(0xfff2f7);
  for (let a = 0; a < 10; a++) {
    const aa = (a / 10) * Math.PI * 2;
    const r = 0.92 + (a % 2) * 0.2;
    const fx = Math.cos(aa) * r, fy = 1.88 + (a % 3) * 0.28, fz = Math.sin(aa) * r;
    g.add(mesh(new THREE.IcosahedronGeometry(0.125, 0), fruitM, fx, fy, fz, false));
    g.add(mesh(new THREE.CylinderGeometry(0.014, 0.014, 0.08, 4), stemM, fx, fy + 0.13, fz, false));
    if (a % 3 === 0) {
      g.add(mesh(new THREE.IcosahedronGeometry(0.08, 0), blossomM,
        Math.cos(aa + 0.3) * 0.98, 2.48 + (a % 2) * 0.2, Math.sin(aa + 0.3) * 0.98, false));
    }
  }
  return g;
}
let _blossomPetalTex = null;
function addBlossomPetals(parent, count = 24) {
  if (!_blossomPetalTex) _blossomPetalTex = glowTexture('rgba(255,210,230,1)', 'rgba(255,145,190,0)');
  const pos = new Float32Array(count * 3);
  const seeds = [];
  for (let i = 0; i < count; i++) {
    seeds.push({ a: rand(Math.PI * 2), r: rand(0.5, 2.5), y: rand(0.3, 3.8), sp: rand(0.12, 0.3), ph: rand(Math.PI * 2), wob: rand(0.1, 0.35) });
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  const pts = new THREE.Points(geo, new THREE.PointsMaterial({
    map: _blossomPetalTex, color: 0xffc9df, size: 0.45,
    transparent: true, opacity: 0.9, depthWrite: false,
  }));
  pts.frustumCulled = false;
  parent.add(pts);
  tickers.push((t, dt) => {
    for (let i = 0; i < count; i++) {
      const s = seeds[i];
      s.y -= dt * s.sp;
      s.a += dt * 0.35;
      if (s.y < 0.15) { s.y = rand(3.2, 4.0); s.a = rand(Math.PI * 2); s.r = rand(0.5, 2.5); }
      pos[i * 3] = Math.cos(s.a) * s.r + Math.sin(t * 0.9 + s.ph) * s.wob;
      pos[i * 3 + 1] = s.y;
      pos[i * 3 + 2] = Math.sin(s.a) * s.r + Math.cos(t * 0.8 + s.ph) * s.wob;
    }
    geo.attributes.position.needsUpdate = true;
  });
}
function makeAcacia(h = 3.2) {
  const g = new THREE.Group();
  const bark = mat(0x7a542f);
  const leafM = mat(0x72a242);
  const leafL = mat(0x9ac65e);
  g.add(mesh(_aoDiscGeo, _aoDiscMat, 0, 0.03, 0, false));
  g.add(mesh(new THREE.CylinderGeometry(0.22, 0.38, 0.48, 6), bark, 0, 0.22, 0));
  const trunk = mesh(new THREE.CylinderGeometry(0.15, 0.25, h * 0.88, 6), bark, 0.06, h * 0.46, 0);
  trunk.rotation.z = -0.08; g.add(trunk);
  for (let i = 0; i < 5; i++) {
    const ba = (i / 5) * Math.PI * 2 + 0.3;
    const limb = mesh(new THREE.CylinderGeometry(0.05, 0.11, h * 0.68, 5), bark,
      0.1 + Math.cos(ba) * 0.38, h * 0.8, Math.sin(ba) * 0.38);
    limb.rotation.z = -Math.cos(ba) * 0.72; limb.rotation.x = Math.sin(ba) * 0.72;
    g.add(limb);
  }
  const pads = [
    [0.08, h + 0.36, 0, 1.72, 0.30, 1.52, false],
    [-1.05, h + 0.18, 0.45, 1.18, 0.26, 1.04, true],
    [1.08, h + 0.20, -0.38, 1.22, 0.26, 1.08, true],
    [-0.25, h + 0.22, -0.88, 0.96, 0.24, 0.92, false],
    [0.2, h + 0.58, 0.12, 1.08, 0.24, 0.96, true],
  ];
  for (const [px, py, pz, sx, sy, sz, lt] of pads) {
    const crown = mesh(new THREE.IcosahedronGeometry(1, 1), lt ? leafL : leafM, px, py, pz, false);
    crown.scale.set(sx, sy, sz);
    g.add(crown);
  }
  return g;
}
function makeEmberTree(h = 3.4) {
  const g = new THREE.Group();
  const bark = mat(0x2d201a);
  const emberBark = mat(0x4b2b1d, { emissive: 0x521804, emissiveIntensity: 0.38 });
  const leafM = mat(0x8e391e, { emissive: 0x7a2208, emissiveIntensity: 0.48 });
  const leafGold = mat(0xe47428, { emissive: 0xb44206, emissiveIntensity: 0.65 });
  g.add(mesh(new THREE.CylinderGeometry(0.24, 0.4, 0.46, 6), bark, 0, 0.22, 0));
  g.add(mesh(new THREE.CylinderGeometry(0.14, 0.26, h, 6), emberBark, 0, h / 2, 0));
  for (let i = 0; i < 4; i++) {
    const aa = (i / 4) * Math.PI * 2 + 0.3;
    const branch = mesh(new THREE.CylinderGeometry(0.045, 0.095, 1.35, 5), bark,
      Math.cos(aa) * 0.42, h * 0.78, Math.sin(aa) * 0.42);
    branch.rotation.z = -Math.cos(aa) * 0.62; branch.rotation.x = Math.sin(aa) * 0.62;
    g.add(branch);
    const crown = mesh(new THREE.IcosahedronGeometry(0.72, 1), i % 2 ? leafGold : leafM,
      Math.cos(aa) * 0.78, h * 0.96 + 0.24, Math.sin(aa) * 0.78, false);
    crown.scale.set(1.15, 0.68, 1.15);
    g.add(crown);
  }
  const topCrown = mesh(new THREE.IcosahedronGeometry(0.82, 1), leafGold, 0, h + 0.44, 0, false);
  topCrown.scale.set(1.2, 0.64, 1.2);
  g.add(topCrown);
  return g;
}
// Shared curved mangrove stilt root geometry
const _mangroveRootGeo = (() => {
  const curve = new THREE.CatmullRomCurve3([
    V3(0, 1.15, 0), V3(0.45, 0.98, 0), V3(0.82, 0.46, 0), V3(0.95, -0.25, 0),
  ]);
  return new THREE.TubeGeometry(curve, 6, 0.068, 5, false);
})();
function makeMangrove(h = rand(3.2, 4.6)) {
  const g = new THREE.Group();
  const bark = mat(0x674730);
  const leaf = mat(0x2c6943);
  const leafL = mat(0x4f9c62);
  for (let i = 0; i < 7; i++) {
    const root = mesh(_mangroveRootGeo, bark, 0, 0, 0, i % 2 === 0);
    root.rotation.y = (i / 7) * Math.PI * 2 + rand(-0.18, 0.18);
    root.scale.set(rand(0.85, 1.2), rand(0.9, 1.18), 1);
    g.add(root);
  }
  const trunk = mesh(new THREE.CylinderGeometry(0.13, 0.24, h * 0.82, 6), bark, 0, h * 0.56, 0);
  trunk.rotation.z = rand(-0.08, 0.08); g.add(trunk);
  const puffs = [
    [0, h * 0.96, 0, 1.18, 0.88, 1.18, leaf, true],
    [0.72, h * 1.1, 0.28, 0.88, 0.72, 0.88, leaf, false],
    [-0.65, h * 1.04, -0.38, 0.84, 0.68, 0.84, leaf, false],
    [0.12, h * 1.3, -0.1, 0.78, 0.56, 0.78, leafL, false],
  ];
  for (const [px, py, pz, sx, sy, sz, m, sh] of puffs) {
    const p = mesh(new THREE.IcosahedronGeometry(1, 1), m, px, py, pz, sh);
    p.scale.set(sx, sy, sz);
    g.add(p);
  }
  return g;
}
function makeSkiff() {
  const g = new THREE.Group();
  const hullM = mat(0xf4ebde), trimM = mat(0x288488);
  const woodM = mat(0x996940);
  const darkM = mat(0x452e1c);
  const brassM = mat(0xd9b34a);
  const sailM = mat(0xffbc68, { side: THREE.DoubleSide });
  // Crisp angular faceted origami boat hull, bow toward +Z
  const shape = new THREE.Shape();
  shape.moveTo(-0.82, -1.72);
  shape.lineTo(0.82, -1.72);
  shape.lineTo(0.96, -0.3);
  shape.lineTo(0.84, 0.95);
  shape.lineTo(0, 2.02);
  shape.lineTo(-0.84, 0.95);
  shape.lineTo(-0.96, -0.3);
  shape.closePath();
  const hullGeo = new THREE.ExtrudeGeometry(shape, { depth: 0.54, bevelEnabled: false });
  hullGeo.computeVertexNormals();
  const hull = mesh(hullGeo, hullM);
  hull.rotation.x = Math.PI / 2; hull.position.y = 0.58;
  g.add(hull);
  g.add(mesh(new THREE.BoxGeometry(1.48, 0.06, 2.75), darkM, 0, 0.42, -0.18, false));
  g.add(mesh(new THREE.BoxGeometry(1.88, 0.09, 2.65), trimM, 0, 0.19, -0.22, false));
  for (const sx of [-1, 1]) {
    g.add(mesh(new THREE.BoxGeometry(0.09, 0.11, 2.68), woodM, sx * 0.88, 0.64, -0.22, false));
  }
  g.add(mesh(new THREE.BoxGeometry(1.65, 0.11, 0.52), woodM, 0, 0.62, -0.78, false));
  g.add(mesh(new THREE.BoxGeometry(1.48, 0.10, 0.36), woodM, 0, 0.58, 0.25, false));
  g.add(mesh(new THREE.BoxGeometry(0.52, 0.36, 0.56), woodM, 0.55, 0.78, -1.12, false));
  g.add(mesh(new THREE.TorusGeometry(0.16, 0.04, 5, 8).rotateX(Math.PI / 2), mat(0xd8c69e), 0, 0.66, 1.48, false));
  g.add(mesh(new THREE.CylinderGeometry(0.04, 0.05, 0.18, 6), brassM, 0, 0.7, 1.72, false));
  for (const sx of [-1, 1]) {
    const oar = mesh(new THREE.CylinderGeometry(0.032, 0.044, 2.25, 5), woodM, sx * 1.06, 0.66, -0.25);
    oar.rotation.z = sx * 0.25; oar.rotation.x = 0.12;
    g.add(oar);
    oar.add(mesh(new THREE.BoxGeometry(0.20, 0.04, 0.36), trimM, 0, -1.06, 0, false));
  }
  g.add(mesh(new THREE.CylinderGeometry(0.042, 0.072, 3.55, 6), woodM, 0, 2.2, -0.1));
  g.add(mesh(new THREE.CylinderGeometry(0.03, 0.035, 2.08, 5).rotateX(Math.PI / 2), woodM, 0, 1.5, 0.72, false));
  // Flat triangular origami sail
  const sailShape = new THREE.Shape([new THREE.Vector2(0, 0), new THREE.Vector2(0, 2.15), new THREE.Vector2(1.5, 0)]);
  const sail = mesh(new THREE.ShapeGeometry(sailShape), sailM, -0.02, 1.52, 0.06, false);
  sail.rotation.y = Math.PI / 2;
  g.add(sail);
  const flag = mesh(new THREE.BoxGeometry(0.54, 0.22, 0.02), smat(0xe46248, { side: THREE.DoubleSide }), 0.27, 3.92, 0, false);
  g.add(flag);
  const lantern = new THREE.Group(); lantern.position.set(-0.6, 0.86, -1.45); g.add(lantern);
  lantern.add(mesh(new THREE.CylinderGeometry(0.038, 0.048, 0.52, 7), darkM, 0, 0, 0, false));
  lantern.add(mesh(new THREE.CylinderGeometry(0.11, 0.11, 0.26, 6), smat(0xffeaa6, { emissive: 0xffb35a, emissiveIntensity: 1.3 }), 0, 0.32, 0, false));
  lantern.add(mesh(new THREE.ConeGeometry(0.15, 0.1, 6), brassM, 0, 0.49, 0, false));
  const rig = new THREE.Group(); rig.visible = false; g.add(rig);
  const rodBase = V3(0.55, 0.72, -1.15), rodTip = V3(1.5, 2.45, -1.75);
  const rod = mesh(new THREE.CylinderGeometry(0.022, 0.044, 1.9, 6), woodM);
  rod.position.copy(rodBase).lerp(rodTip, 0.5);
  rod.quaternion.setFromUnitVectors(UP, rodTip.clone().sub(rodBase).normalize());
  rig.add(rod);
  const bobberHome = V3(1.55, 0.12, -3.15);
  const bobber = new THREE.Group(); bobber.position.copy(bobberHome); rig.add(bobber);
  bobber.add(mesh(new THREE.SphereGeometry(0.11, 9, 8), smat(0xe04a3a, { roughness: 0.35 }), 0, 0, 0, false));
  bobber.add(mesh(new THREE.SphereGeometry(0.11, 9, 8), smat(0xf3e9dc, { roughness: 0.35 }), 0, 0.09, 0, false));
  const line = mesh(new THREE.CylinderGeometry(0.008, 0.008, 1, 4), mat(0xffffff, { transparent: true, opacity: 0.8 }), 0, 0, 0, false);
  rig.add(line);
  g.userData = { sail, flag, rig, bobber, bobberHome, rodTip, line };
  return g;
}

function makeBush() {
  const g = new THREE.Group();
  const leafDark = mat(0x248248);
  const leafLight = mat(0x3cb86a);
  const puffs = [
    [0, 0.46, 0, 0.72, 0.58, 0.72, leafDark, true],
    [0.42, 0.42, 0.26, 0.52, 0.46, 0.52, leafLight, false],
    [-0.38, 0.38, -0.24, 0.48, 0.44, 0.48, leafDark, false],
    [-0.18, 0.44, 0.38, 0.44, 0.40, 0.44, leafLight, false],
  ];
  for (const [px, py, pz, sx, sy, sz, m, sh] of puffs) {
    const p = mesh(new THREE.IcosahedronGeometry(1, 1), m, px, py, pz, sh);
    p.scale.set(sx, sy, sz);
    g.add(p);
  }
  const berries = new THREE.Group();
  const bm = mat(0xe83b50);
  const flM = mat(0xfff4f8);
  for (let k = 0; k < 10; k++) {
    const a = (k / 10) * Math.PI * 2;
    const r = 0.5 + (k % 2) * 0.14;
    berries.add(mesh(new THREE.IcosahedronGeometry(0.105, 0), bm, Math.cos(a) * r, 0.36 + (k % 3) * 0.16, Math.sin(a) * r, false));
    if (k % 3 === 0) berries.add(mesh(new THREE.IcosahedronGeometry(0.065, 0), flM, Math.cos(a + 0.4) * 0.56, 0.66, Math.sin(a + 0.4) * 0.56, false));
  }
  g.add(berries);
  return { g, berries };
}

// ---------- CLOVER FIELDS: open meadow (blank slate) ----------
// The old pre-built farm is gone. The traveller starts with bare grass,
// wandering sheep and wild trees, and raises every building themselves.
const farmGroup = new THREE.Group(); scene.add(farmGroup);
{
  const latC = 12, lonC = 40;
  const put = (obj, la, lo, h = 0.1, yaw = 0) => {
    const base = latLonToVec3(la, lo, 0);
    orientOnSphere(obj, latLonToVec3(la, lo, heightFor(base.normalize()) + h), yaw);
    farmGroup.add(obj); return obj;
  };
  // a wild berry bush remains as a starting food source
  {
    const { g: bush, berries } = makeBush();
    put(bush, 5, 38, 0, 1);
    addNode({
      type: 'food', item: 'food', name: 'Berries', verb: 'Pick', icon: '🍎', color: 0xe04a5a, chime: 560,
      lat: 5, lon: 38, kind: 'GATHER', tool: null, stock: 2, respawn: 60, shakeRoot: bush,
      onDeplete: () => (berries.visible = false), onRegrow: () => (berries.visible = true),
    });
  }
  // Hand-picked fruit around the arrival path. The first axe is bought with
  // these, so the meadow must offer enough fruit before any tree can be cut.
  for (const [la, lo] of [[3, 46], [-1, 49], [5, 54], [0, 56]]) {
    const { g: bush, berries } = makeBush();
    put(bush, la, lo, 0, rand(3));
    addNode({
      type: 'food', item: 'food', name: 'Wild Berries', verb: 'Pick', icon: '🍎', color: 0xe04a5a, chime: 560,
      lat: la, lon: lo, kind: 'GATHER', tool: null, stock: 3, respawn: 55, shakeRoot: bush,
      onDeplete: () => (berries.visible = false), onRegrow: () => (berries.visible = true),
    });
  }
  // Sheep roam the meadow freely — no pen, no farmer. One of them carries the
  // shear interaction, which follows her as she grazes.
  const sheepBodies = [];
  const sheepMeshes = [];
  for (const [la, lo] of [[8, 33], [10, 37], [7, 41], [11, 44]]) {
    const s = makeSheep();
    const home = latLonToVec3(la, lo, 0).normalize();
    const east = V3(-home.z, 0, home.x);
    if (east.lengthSq() < 1e-6) east.set(1, 0, 0);
    east.normalize();
    const north = new THREE.Vector3().crossVectors(home, east).normalize();
    const radius = rand(1.4, 2.8), speed = rand(0.1, 0.18), phase = rand(Math.PI * 2);
    s.position.copy(home).multiplyScalar(R + heightFor(home) + 0.02);
    farmGroup.add(s);
    sheepMeshes.push(s);
    sheepBodies.push(s.userData.wool);
    let prev = s.position.clone();
    tickers.push((t, dt) => {
      const a = t * speed + phase;
      const n = home.clone()
        .addScaledVector(east, Math.sin(a) * radius / R)
        .addScaledVector(north, Math.sin(a * 0.7 + 1.3) * radius * 0.55 / R)
        .normalize();
      const p = n.clone().multiplyScalar(R + heightFor(n) + 0.02);
      const step = p.clone().sub(prev);
      if (step.lengthSq() > 1e-5) {
        const dir = step.clone().addScaledVector(n, -step.dot(n));
        if (dir.lengthSq() > 1e-6) {
          const m = new THREE.Matrix4().lookAt(V3(0, 0, 0), dir.normalize().negate(), n);
          s.quaternion.setFromRotationMatrix(m);
        }
      }
      s.position.copy(p);
      prev.copy(p);
      animateAnimal(s, t, 0.4, dt);
    });
  }
  const woolNode = addNode({
    type: 'wool', item: 'wool', name: 'Sheep', verb: 'Shear', icon: '🐑', color: 0xffffff, chime: 500,
    lat: 8, lon: 33, kind: 'GATHER', tool: null, stock: 1, respawn: 90,
    onDeplete: () => sheepBodies.forEach((b) => b.scale.set(0.64, 0.54, 0.96)),
    onRegrow: () => sheepBodies.forEach((b) => b.scale.set(0.72, 0.62, 1.05)),
  });
  tickers.push(() => {
    if (sheepMeshes[0]) woolNode.interact.pos.copy(sheepMeshes[0].position);
  });
  // Natural orchard trees and blossom trees stay; they are forage, not buildings.
  for (const [ola, olo] of [[-4, -13], [-2, -15], [-4, -14]]) {
    const tree = makeOrchardTree(0xe04a3a);
    const placed = put(tree, latC + ola, lonC + olo, 0, rand(3));
    addChoppableTree(placed, latC + ola, lonC + olo, 'Apple Tree');
  }
  for (const [ola, olo, fruit] of [
    [-6, -10, 0xe8c96a], [-7, -12, 0xe8c96a], [-2, -9, 0xd97a9a],
    [-3, -11, 0xd97a9a], [-8, -7, 0xe8c96a], [-6, -5, 0xd97a9a],
  ]) {
    const tree = makeOrchardTree(fruit);
    const placed = put(tree, latC + ola, lonC + olo, 0, rand(3));
    addChoppableTree(placed, latC + ola, lonC + olo, fruit === 0xe8c96a ? 'Pear Tree' : 'Plum Tree');
  }
  for (const [bla, blo] of [[4, 15], [10, 17], [-1, 16]]) {
    const tree = put(makeOrchardTree(0xffe3ee, true), latC + bla, lonC + blo, 0, rand(3));
    addBlossomPetals(tree, 32);
  }
}

// ---------- CLOVER FIELDS MOUNTAIN RANGE (Northlight–Clover border + river headwater) ----------
{
  const mountainGroup = new THREE.Group(); scene.add(mountainGroup);
  const rockA = mat(0x6b757e), rockB = mat(0x7d8890), snowM = mat(0xf2f7f2);
  const putM = (obj, la, lo, h = 0.0, yaw = rand(Math.PI * 2)) => {
    const b = latLonToVec3(la, lo, 0).normalize();
    orientOnSphere(obj, b.clone().multiplyScalar(R + heightFor(b) + h), yaw);
    mountainGroup.add(obj);
    return obj;
  };
  for (let i = 0; i < 15; i++) {
    const lo = 6 + (i / 14) * 54 + rand(-1.2, 1.2);
    const la = 44.0 + Math.sin(i * 1.4) * 2.2;
    if (Math.hypot(la - 41.5, lo - 23.3) < 4.0) continue; // keep river spring pass open
    const peak = new THREE.Group();
    const h1 = rand(2.6, 4.4), r1 = rand(1.6, 2.5);
    peak.add(mesh(new THREE.ConeGeometry(r1, h1, 6), i % 2 ? rockA : rockB, 0, h1 * 0.5, 0));
    peak.add(mesh(new THREE.ConeGeometry(r1 * 0.48, h1 * 0.44, 6), snowM, 0, h1 * 0.80, 0, false));
    for (let k = 0; k < 2; k++) {
      const a = k * 2.4 + rand(0.6);
      const h2 = h1 * rand(0.55, 0.78), r2 = r1 * rand(0.55, 0.72);
      const ox = Math.cos(a) * r1 * 0.65, oz = Math.sin(a) * r1 * 0.65;
      peak.add(mesh(new THREE.ConeGeometry(r2, h2, 5), k % 2 ? rockB : rockA, ox, h2 * 0.46, oz));
      if (h2 > 2.4) peak.add(mesh(new THREE.ConeGeometry(r2 * 0.45, h2 * 0.42, 5), snowM, ox, h2 * 0.76, oz, false));
    }
    putM(peak, la, lo, -0.35);
  }
  for (let i = 0; i < 16; i++) {
    const la = rand(35, 40), lo = rand(8, 58);
    if (Math.hypot(la - 41.5, lo - 23.3) < 3.5) continue;
    const pine = putM(makeTree(rand(2.0, 3.2)), la, lo, 0);
    addChoppableTree(pine, la, lo, 'Alpine Pine');
  }
  // Alpine spring pool & waterfall rocks where the Great River begins
  const spring = new THREE.Group();
  spring.add(mesh(new THREE.CylinderGeometry(1.5, 1.8, 0.25, 7), mat(0x54cebe), 0, 0.08, 0, false));
  spring.add(mesh(new THREE.ConeGeometry(0.95, 1.9, 5), rockA, -1.2, 0.9, -0.8));
  spring.add(mesh(new THREE.ConeGeometry(0.45, 0.8, 5), snowM, -1.2, 1.55, -0.8, false));
  spring.add(mesh(new THREE.ConeGeometry(0.85, 1.6, 5), rockB, 1.15, 0.75, -0.7));
  putM(spring, 41.5, 23.3, -0.05, 0);
}
// ---------- WHISPERING FOREST ----------
let fireLight, fireCone, bellGroup;
{
  const g = new THREE.Group(); scene.add(g);
  const latC = 18, lonC = 160;
  const put = (obj, la, lo, h = 0.05, yaw = 0) => {
    const b = latLonToVec3(la, lo, 0);
    orientOnSphere(obj, latLonToVec3(la, lo, heightFor(b.normalize()) + h), yaw);
    g.add(obj); return obj;
  };
  // keep a clearing around the campfire (12,158) + spawn (14,156) so both stay visible
  const nearFire = (la, lo) => Math.hypot(la - 12, lo - 158) < 6 || Math.hypot(la - 14, lo - 156) < 4.5;
  for (let i = 0; i < 46; i++) {
    const la = latC + 4 + rand(-14, 14), lo = lonC + rand(-14, 14);
    if (nearFire(la, lo)) continue;
    const base = latLonToVec3(la, lo, 0);
    const o = makeTree(rand(2.4, 4.4));
    orientOnSphere(o, latLonToVec3(la, lo, heightFor(base.normalize()) + 0.05), rand(Math.PI * 2));
    g.add(o);
    addChoppableTree(o, la, lo);
  }
  for (let i = 0; i < 12; i++) {
    const la = latC - 8 + rand(-8, 8), lo = lonC + 6 + rand(-8, 8);
    if (nearFire(la, lo)) continue;
    const base = latLonToVec3(la, lo, 0);
    const o = makeTree(rand(1.8, 3));
    orientOnSphere(o, latLonToVec3(la, lo, heightFor(base.normalize()) + 0.05), rand(Math.PI * 2));
    g.add(o);
    addChoppableTree(o, la, lo);
  }
  // camp-clearing pines (shake per hit, keel over when felled)
  for (const [la, lo] of [[16, 152], [10, 153], [17, 161], [9, 162]]) {
    const tree = makeTree(3);
    put(tree, la, lo, 0, rand(3));
    addChoppableTree(tree, la, lo);
  }
  for (const [la, lo] of [[13, 161], [11, 155]]) {
    const { g: bush, berries } = makeBush();
    put(bush, la, lo, 0, rand(3));
    addNode({
      type: 'food', item: 'food', name: 'Berries', verb: 'Pick', icon: '🍎', color: 0xe04a5a, chime: 560,
      lat: la, lon: lo, kind: 'GATHER', tool: null, stock: 2, respawn: 60,
      onDeplete: () => (berries.visible = false), onRegrow: () => (berries.visible = true),
    });
  }
  // pond
  const pond = mesh(new THREE.CircleGeometry(3.2, 18).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0x4fc3d8, roughness: 0.3, flatShading: true }), 0, 0, 0, false);
  put(pond, latC - 2, lonC + 10, 0.22, 0);
  // campfire
  const fire = new THREE.Group();
  for (let i = 0; i < 7; i++) {
    const st = mesh(new THREE.DodecahedronGeometry(0.28, 0), mat(0x8d8d94), Math.cos(i) * 1.2, 0.2, Math.sin(i) * 1.2);
    fire.add(st);
  }
  for (let i = 0; i < 3; i++) {
    const log = mesh(new THREE.CylinderGeometry(0.18, 0.18, 2.0, 6), mat(0x7a5230), 0, 0.35, 0);
    log.rotation.z = Math.PI / 2; log.rotation.y = (i / 3) * Math.PI; fire.add(log);
  }
  fireCone = mesh(new THREE.ConeGeometry(0.7, 1.4, 7), new THREE.MeshStandardMaterial({ color: 0xff8c2e, emissive: 0xff5a00, emissiveIntensity: 1.2, flatShading: true }), 0, 1.0, 0, false);
  fire.add(fireCone);
  fireLight = new THREE.PointLight(0xff9a3d, 12, 14);
  fireLight.position.set(0, 1.6, 0); fire.add(fireLight);
  // seating logs
  for (let i = 0; i < 3; i++) {
    const seat = mesh(new THREE.CylinderGeometry(0.4, 0.4, 2.4, 7), mat(0x8a6238), Math.cos(i * 2.1) * 2.8, 0.4, Math.sin(i * 2.1) * 2.8);
    seat.rotation.z = Math.PI / 2; seat.rotation.y = i; fire.add(seat);
  }
  put(fire, latC - 6, lonC - 2, 0, 0);
  tickers.push((t) => {
    const s = 1 + Math.sin(t * 9) * 0.12 + Math.sin(t * 23) * 0.05;
    fireCone.scale.set(s, 1 + Math.sin(t * 11) * 0.18, s);
    fireLight.intensity = 10 + Math.sin(t * 13) * 3;
  });
  window.__fire = fire;
  // (the lighthouse now stands on Tideglass Reef; the chapel bell on Shell Cove)
  // cozy forest cabin: timber walls, checkerboard shingle roof, front deck + stairs, stone chimney, blue-glass window
  const cabin = new THREE.Group();
  const cabWood = mat(0x8f603a);
  const cabTrim = mat(0x52341e);
  const cabStone = mat(0x7c8286);
  const cabRoofM = checkerRoofM(0x345c58, 0x4c7c73, 6, 5);
  cabin.add(mesh(new THREE.BoxGeometry(3.4, 0.28, 3.0), cabStone, 0, 0.14, 0));
  cabin.add(mesh(new THREE.BoxGeometry(3.2, 0.14, 0.85), mat(0x9a6b42), 0, 0.22, 1.8));
  for (let st = 0; st < 3; st++) {
    cabin.add(mesh(new THREE.BoxGeometry(1.05, 0.1, 0.26), cabStone, -0.55, 0.05 + (2 - st) * 0.08, 2.28 + st * 0.24, false));
  }
  cabin.add(mesh(new THREE.BoxGeometry(3.15, 2.1, 2.75), cabWood, 0, 1.25, 0));
  for (const sx of [-1.54, 1.54]) for (const sz of [-1.34, 1.34])
    cabin.add(mesh(new THREE.BoxGeometry(0.22, 2.15, 0.22), cabTrim, sx, 1.26, sz, false));
  const cabGable = new THREE.Shape();
  cabGable.moveTo(-1.95, 0); cabGable.lineTo(1.95, 0); cabGable.lineTo(0, 1.55); cabGable.closePath();
  const cabRoofGeo = new THREE.ExtrudeGeometry(cabGable, { depth: 3.35, bevelEnabled: false });
  cabRoofGeo.translate(0, 0, -1.675);
  cabin.add(mesh(cabRoofGeo, cabRoofM, 0, 2.26, 0));
  cabin.add(mesh(new THREE.BoxGeometry(0.82, 1.35, 0.1), cabTrim, -0.55, 0.95, 1.38, false));
  const cabWinM = mat(0x5ca4b8, { emissive: 0x265466, emissiveIntensity: 0.25 });
  cabin.add(mesh(new THREE.BoxGeometry(0.68, 0.62, 0.1), cabTrim, 0.72, 1.35, 1.38, false));
  cabin.add(mesh(new THREE.BoxGeometry(0.54, 0.48, 0.12), cabWinM, 0.72, 1.35, 1.39, false));
  cabin.add(mesh(new THREE.BoxGeometry(0.72, 0.12, 0.2), cabTrim, 0.72, 0.98, 1.46, false));
  cabin.add(mesh(new THREE.IcosahedronGeometry(0.09, 0), mat(0x4aa854), 0.58, 1.08, 1.48, false));
  cabin.add(mesh(new THREE.IcosahedronGeometry(0.09, 0), mat(0xf27a8e), 0.84, 1.09, 1.48, false));
  cabin.add(mesh(new THREE.BoxGeometry(0.52, 1.4, 0.52), cabStone, 0.95, 3.1, -0.65));
  occluders.push(put(cabin, latC + 12, lonC - 4, 0, 0.5));
  // tent
  const tent = mesh(new THREE.ConeGeometry(1.6, 1.8, 4), mat(0xe08a3c), 0, 0.9, 0);
  put(tent, latC - 8, lonC - 6, 0, 0.7);
  // fox (trots a wander loop, sniffs, flicks its brush)
  const fox = new THREE.Group();
  {
    const foxM = furM('fox', 0xe07b2a, ['#c85f14', '#f0a04e', '#ffffff'], { n: 150, rMin: 1.2, rMax: 2.8 });
    const whiteM = mat(0xf3e9dc), darkM = mat(0x33291f);
    const body = new THREE.Group(); body.position.set(0, 0.62, 0); fox.add(body);
    const torso = mesh(new THREE.SphereGeometry(0.3, 12, 9), foxM, 0, 0, 0);
    torso.scale.set(1.65, 0.85, 0.95); body.add(torso);
    body.add(mesh(new THREE.SphereGeometry(0.24, 10, 8), whiteM, 0.3, -0.12, 0, false)); // white bib
    const head = new THREE.Group(); head.position.set(0.62, 0.12, 0); body.add(head);
    head.add(mesh(new THREE.SphereGeometry(0.24, 12, 9), foxM, 0, 0.05, 0));
    const snout = mesh(new THREE.ConeGeometry(0.13, 0.36, 7), foxM, 0.24, -0.02, 0, false);
    snout.rotation.z = -Math.PI / 2; head.add(snout);
    head.add(mesh(new THREE.SphereGeometry(0.055, 7, 6), darkM, 0.42, -0.03, 0, false));
    for (const sx of [-1, 1]) {
      const ear = mesh(new THREE.ConeGeometry(0.1, 0.3, 4), foxM, -0.04, 0.28, sx * 0.13, false);
      ear.rotation.z = -0.18; ear.rotation.x = -sx * 0.24; head.add(ear);
      const inner = mesh(new THREE.ConeGeometry(0.05, 0.16, 4), darkM, -0.02, 0.25, sx * 0.13, false);
      inner.rotation.z = -0.18; inner.rotation.x = -sx * 0.24; head.add(inner);
      head.add(mesh(new THREE.SphereGeometry(0.035, 6, 5), mat(0x1a1512), 0.15, 0.07, sx * 0.11, false));
    }
    const tail = new THREE.Group(); tail.position.set(-0.52, -0.05, 0); body.add(tail);
    const t1 = mesh(new THREE.ConeGeometry(0.16, 0.42, 7), foxM, -0.16, 0, 0, false);
    t1.rotation.z = Math.PI / 2; tail.add(t1);
    const tip = mesh(new THREE.ConeGeometry(0.12, 0.36, 7), whiteM, -0.46, 0.03, 0, false);
    tip.rotation.z = Math.PI / 2; tail.add(tip);
    const legs = [];
    for (const [lx, lz] of [[0.3, -0.16], [0.3, 0.16], [-0.3, -0.16], [-0.3, 0.16]]) {
      const hip = new THREE.Group(); hip.position.set(lx, 0.46, lz);
      hip.add(mesh(new THREE.BoxGeometry(0.1, 0.36, 0.1), foxM, 0, -0.18, 0, false));
      hip.add(mesh(new THREE.BoxGeometry(0.11, 0.09, 0.14), darkM, 0, -0.34, 0.02, false)); // black sock
      fox.add(hip); legs.push(hip);
    }
    fox.userData.anim = {
      legs, head, tail, body, legAxis: 'z', headAxis: 'z',
      bodyBob: 0.03, cadence: 10, amp: 0.55, graze: 0.3, grazeSpeed: 1.1, headDrop: 0.05, tailAmp: 0.45, tailSpeed: 3,
    };
  }
  put(fox, latC - 1, lonC - 8, 0.2, 1.5);
  const foxHome = fox.position.clone();
  tickers.push((t, dt) => {
    // wander loop: figure-eight drift with a little bounce, nose into the turn
    fox.position.copy(foxHome).add(V3(Math.sin(t * 0.7) * 0.8, Math.abs(Math.sin(t * 4)) * 0.15, Math.cos(t * 0.5) * 0.8));
    const vx = Math.cos(t * 0.7) * 0.56, vz = -Math.sin(t * 0.5) * 0.4;
    fox.rotation.y = Math.atan2(-vz, vx);
    animateAnimal(fox, t, 1, dt);
  });
  // ancient sprout (unique plant)
  const sprout = new THREE.Group();
  sprout.add(mesh(new THREE.CylinderGeometry(0.12, 0.16, 1.4, 6), mat(0x3f9a4c), 0, 0.7, 0));
  sprout.add(mesh(new THREE.IcosahedronGeometry(0.55, 0), mat(0x63d66f), 0, 1.6, 0));
  sprout.add(mesh(new THREE.IcosahedronGeometry(0.35, 0), mat(0x9df0a8), 0.4, 1.2, 0.2, false));
  put(sprout, latC + 10, lonC + 6, 0, 0);
  window.__sprout = sprout;
  steppingStones([[22, 150], [20, 154], [18, 158], [16, 162], [14, 166], [12, 170], [10, 150], [12, 155]], 0xe8d9a8, 0.45);
}

// ---------- CRYSTAL TUNDRA ----------
let bearBig, fishHolePos;
const bears = []; // combat entities: { mesh, pos, home, facing, hp, maxHp, adult, dead, ... }
function spawnBear(la, lon, scale, cub, parent) {
  const mesh = makeBear(scale, cub);
  const b0 = latLonToVec3(la, lon, 0);
  const n0 = b0.clone().normalize();
  const pos = n0.clone().multiplyScalar(R + heightFor(n0) + 0.1);
  mesh.position.copy(pos);
  parent.add(mesh);
  const bear = {
    mesh, pos: pos.clone(), home: pos.clone(),
    facing: V3(1, 0, 0), hp: cub ? 40 : 100, maxHp: cub ? 40 : 100,
    adult: !cub && scale >= 0.9, cub,
    dead: false, attackT: 0, attackCd: 0, hitFlash: 0, wanderT: rand(2, 5),
    target: null, speedNow: 0, phase: rand(Math.PI * 2),
    biome: 'arctic', discomfort: 0, retreatT: 0, comfortAnnounced: false, strikeMult: 1,
  };
  // initial facing: tangent toward increasing longitude
  const n = pos.clone().normalize();
  bear.facing = V3(-n.z, 0, n.x).normalize();
  bears.push(bear);
  return bear;
}
function bearSurfaceOrient(bear) {
  const n = bear.pos.clone().normalize();
  const f = bear.facing.clone().addScaledVector(n, -bear.facing.dot(n));
  if (f.lengthSq() < 1e-6) return;
  f.normalize();
  // model faces +X: build basis X=forward, Y=up, Z=X×Y
  const xA = f, yA = n, zA = new THREE.Vector3().crossVectors(xA, yA).normalize();
  const m = new THREE.Matrix4().makeBasis(xA, yA, zA);
  bear.mesh.quaternion.setFromRotationMatrix(m);
}
// Turn the bear's heading toward a target at a capped angular speed (rad/s).
// Lerping unit vectors straight to a new target snapped ~180° turns at up to
// 10 rad/s, which read as jitter; a capped pivot looks like a real heavy bear.
function bearTurnToward(b, dir, dt, maxRate) {
  const n = b.pos.clone().normalize();
  const cur = b.facing.clone().addScaledVector(n, -b.facing.dot(n));
  const tgt = dir.clone().addScaledVector(n, -dir.dot(n));
  if (cur.lengthSq() < 1e-6 || tgt.lengthSq() < 1e-6) return;
  cur.normalize(); tgt.normalize();
  const sin = new THREE.Vector3().crossVectors(cur, tgt).dot(n);
  const cos = THREE.MathUtils.clamp(cur.dot(tgt), -1, 1);
  let ang = Math.atan2(sin, cos);
  const cap = maxRate * dt;
  if (ang > cap) ang = cap; else if (ang < -cap) ang = -cap;
  b.facing.copy(cur).applyAxisAngle(n, ang);
  b.facing.addScaledVector(n, -b.facing.dot(n));
  if (b.facing.lengthSq() > 1e-6) b.facing.normalize();
}
{
  const g = new THREE.Group(); scene.add(g);
  const put = (obj, la, lo, h = 0.05, yaw = 0) => {
    const b = latLonToVec3(la, lo, 0);
    orientOnSphere(obj, latLonToVec3(la, lo, heightFor(b.normalize()) + h), yaw);
    g.add(obj); return obj;
  };
  scatterOnSphere(g, 58, 108, 9, 16, () => makeCrystal(rand(0.8, 1.8)));
  put(makeCrystal(2.2), 62, 110, 0, 1);
  put(makeCrystal(1.6), 60, 95, 0, 2);
  // igloo: domed snow-block lodge with arched tunnel entrance & warm interior glow
  const ig = new THREE.Group();
  const snowM = furM('igloo-snow', 0xf3fafd, ['#dcecf5', '#ffffff', '#e4f2f9'], { pattern: 'stone', n: 80, roughness: 0.86 });
  ig.add(mesh(new THREE.SphereGeometry(2.05, 18, 12, 0, Math.PI * 2, 0, Math.PI / 2), snowM, 0, 0, 0));
  for (let r = 0; r < 3; r++) {
    const ry = 0.48 + r * 0.52;
    const rad = Math.sqrt(Math.max(0.1, 2.05 * 2.05 - ry * ry));
    ig.add(mesh(new THREE.TorusGeometry(rad, 0.032, 6, 20).rotateX(Math.PI / 2), smat(0xcfe4f0), 0, ry, 0, false));
  }
  const tun = mesh(new THREE.CylinderGeometry(0.72, 0.78, 1.45, 12, 1, false, 0, Math.PI), snowM, 0, 0, 1.85);
  tun.rotation.z = Math.PI / 2; tun.rotation.y = Math.PI / 2; ig.add(tun);
  ig.add(mesh(new THREE.CircleGeometry(0.56, 12, 0, Math.PI), smat(0xffcf7a, { emissive: 0xffa63a, emissiveIntensity: 0.85 }), 0, 0.02, 2.48, false));
  occluders.push(put(ig, 58, 125, 0, -0.6));
  // orange A-frame tent + colorful crates on sled
  const nTent = new THREE.Group();
  const nTentS = new THREE.Shape();
  nTentS.moveTo(-1.15, 0); nTentS.lineTo(1.15, 0); nTentS.lineTo(0, 1.55); nTentS.closePath();
  const nTentGeo = new THREE.ExtrudeGeometry(nTentS, { depth: 2.1, bevelEnabled: false });
  nTentGeo.translate(0, 0, -1.05);
  nTent.add(mesh(nTentGeo, mat(0xd88844), 0, 0, 0));
  nTent.add(mesh(new THREE.BoxGeometry(0.75, 0.95, 0.08), mat(0x281e18), 0, 0.48, 1.04, false));
  nTent.add(mesh(new THREE.BoxGeometry(0.14, 0.46, 0.06), mat(0xf5efe4), 0.72, 0.78, 0.4, false));
  nTent.add(mesh(new THREE.BoxGeometry(0.42, 0.14, 0.06), mat(0xf5efe4), 0.72, 0.78, 0.4, false));
  put(nTent, 50, 118, 0, 0.4);
  const sled = new THREE.Group();
  sled.add(mesh(new THREE.BoxGeometry(2.0, 0.22, 1.0), mat(0x7a5230), 0, 0.42, 0));
  sled.add(mesh(new THREE.BoxGeometry(2.2, 0.12, 0.12), mat(0x5a3d22), 0, 0.18, 0.5));
  sled.add(mesh(new THREE.BoxGeometry(2.2, 0.12, 0.12), mat(0x5a3d22), 0, 0.18, -0.5));
  sled.add(mesh(new THREE.BoxGeometry(0.55, 0.48, 0.55), mat(0xd85a42), -0.45, 0.77, 0.1, false));
  sled.add(mesh(new THREE.BoxGeometry(0.48, 0.42, 0.48), mat(0x4a8cb8), 0.25, 0.74, -0.15, false));
  sled.add(mesh(new THREE.BoxGeometry(0.42, 0.36, 0.42), mat(0xe0b84c), 0.35, 0.71, 0.28, false));
  put(sled, 49, 122, 0, 1.1);
  // bears (animated combat entities — adults defend their ground, cubs scamper)
  const bigBear = spawnBear(56, 105, 1.15, false, g);
  bearBig = bigBear.mesh;
  spawnBear(55, 108, 0.55, true, g);
  spawnBear(60, 132, 1.0, false, g);
  window.__bear = bearBig;
  // seals on 6-sided hexagonal snow floes
  for (let i = 0; i < 4; i++) {
    const floe = mesh(new THREE.CylinderGeometry(1.55, 1.65, 0.3, 6), mat(0xf2f7f0), 0, 0, 0);
    const la = 54 + rand(-4, 4), lo = 88 + rand(-6, 6);
    put(floe, la, lo, 0.15, 0);
    const s = makeSeal();
    s.position.copy(floe.position); s.quaternion.copy(floe.quaternion); s.translateY(0.4);
    g.add(s);
    const sBaseY = s.position.y;
    tickers.push((t) => { s.position.y = sBaseY + Math.sin(t * 2 + i * 3) * 0.03; });
  }
  // fishing hole
  const hole = new THREE.Group();
  const rim = mesh(new THREE.CylinderGeometry(2.6, 2.6, 0.5, 12), mat(0xe8f4fa), 0, 0, 0);
  hole.add(rim);
  const water = mesh(new THREE.CircleGeometry(1.1, 14), new THREE.MeshStandardMaterial({ color: 0x14425e, roughness: 0.2 }), 0, 0.28, 0, false);
  water.rotation.x = -Math.PI / 2; hole.add(water);
  const rod = mesh(new THREE.CylinderGeometry(0.04, 0.04, 3.2, 5), mat(0x7a5230), 0.8, 1.6, 0);
  rod.rotation.z = -0.5; hole.add(rod);
  put(hole, 57, 118, 0.1, 0);
  fishHolePos = hole.position.clone();
  // fisherman NPC
  const fm = new THREE.Group();
  fm.add(mesh(new THREE.CapsuleGeometry(0.45, 0.8, 3, 8), mat(0xe8a33d), 0, 1.1, 0));
  fm.add(mesh(new THREE.SphereGeometry(0.38, 8, 7), mat(0xf2c49b), 0, 2.05, 0));
  fm.add(mesh(new THREE.SphereGeometry(0.42, 8, 6, 0, Math.PI * 2, 0, Math.PI / 2), mat(0xc93a3a), 0, 2.15, 0, false));
  put(fm, 57.5, 120, 0, -1.2);
  // pines at border
  scatterOnSphere(g, 49, 135, 5, 22, () => makeTree(rand(2, 3.4)), addChoppableTree);
  steppingStones([[52, 92], [54, 96], [55, 100], [56, 104], [57, 108], [58, 112]], 0xdceef7, 0.4);
}

// ---------- SHELL COVE ----------
let lagoonCenter;
const shellMeshes = [];
{
  const g = new THREE.Group(); scene.add(g);
  const put = (obj, la, lo, h = 0.05, yaw = 0) => {
    const b = latLonToVec3(la, lo, 0);
    orientOnSphere(obj, latLonToVec3(la, lo, heightFor(b.normalize()) + h), yaw);
    g.add(obj); return obj;
  };
  // palms, but keep a clearing around the dune bell (14,279) + spawn view (13,277)
  for (let i = 0, placed = 0; i < 70 && placed < 20; i++) {
    const la = 14 + rand(-12, 12), lo = 285 + rand(-12, 12);
    if (Math.hypot(la - 14, lo - 279) < 6 || Math.hypot(la - 13, lo - 277) < 4) continue;
    const base = latLonToVec3(la, lo, 0);
    const o = makePalm();
    orientOnSphere(o, latLonToVec3(la, lo, heightFor(base.normalize()) + 0.05), rand(Math.PI * 2));
    g.add(o); placed++;
    addChoppableTree(o, la, lo, 'Palm', 0x2f9e5f);
  }
  // camp-clearing palms (shake per hit, keel over when felled)
  for (const [la, lo] of [[11, 281], [16, 283], [9, 276]]) {
    const palm = makePalm();
    put(palm, la, lo, 0, rand(3));
    addChoppableTree(palm, la, lo, 'Palm', 0x2f9e5f);
  }
  // lifeguard tower: cross-braced stilts, deck railing, pitched roof & ladder
  const tower = new THREE.Group();
  const twWood = furM('tw-wood', 0x8b6239, ['#6d4a28', '#a3774a'], { pattern: 'wood', n: 90 });
  const twRed = smat(0xe05d42, { roughness: 0.72 }), twCream = smat(0xf5ecdf, { roughness: 0.8 });
  for (const [lx, lz] of [[-1.05, -1.05], [1.05, -1.05], [-1.05, 1.05], [1.05, 1.05]])
    tower.add(mesh(new THREE.CylinderGeometry(0.11, 0.14, 3.5, 8), twWood, lx, 1.75, lz));
  tower.add(mesh(new THREE.BoxGeometry(3.2, 0.16, 2.8), twWood, 0, 3.45, 0)); // deck
  for (const sz of [-1.32, 1.32]) tower.add(mesh(new THREE.BoxGeometry(3.2, 0.1, 0.1), twCream, 0, 4.15, sz, false));
  for (const sx of [-1.52, 1.52]) tower.add(mesh(new THREE.BoxGeometry(0.1, 0.1, 2.7), twCream, sx, 4.15, 0, false));
  tower.add(mesh(new THREE.BoxGeometry(2.45, 1.65, 2.05), twRed, 0, 4.35, -0.1));
  tower.add(mesh(new THREE.BoxGeometry(2.55, 0.55, 1.6), smat(0x284354, { roughness: 0.2, metalness: 0.25 }), 0, 4.55, -0.1, false)); // panoramic window
  const twRoof = mesh(new THREE.ConeGeometry(2.3, 1.05, 4), twCream, 0, 5.68, -0.1);
  twRoof.rotation.y = Math.PI / 4; tower.add(twRoof);
  // Ladder on the front
  for (const sx of [-0.28, 0.28]) tower.add(mesh(new THREE.CylinderGeometry(0.04, 0.04, 3.6, 6), twWood, sx, 1.72, 1.48, false));
  for (let r = 0; r < 7; r++) tower.add(mesh(new THREE.BoxGeometry(0.58, 0.05, 0.06), twWood, 0, 0.4 + r * 0.48, 1.48, false));
  occluders.push(put(tower, 12, 292, 0, 0.5));
  // chapel bell: timber A-frame belfry with pitched shingle hood & flared lathe bronze bell
  bellGroup = new THREE.Group();
  {
    const wood = furM('bell-wood', 0x764e2c, ['#58371c', '#8f623a'], { pattern: 'wood', n: 90 });
    bellGroup.add(mesh(new THREE.BoxGeometry(2.7, 0.26, 1.2), smat(0x8c8e92, { roughness: 0.92 }), 0, 0.13, 0));
    bellGroup.add(mesh(new THREE.BoxGeometry(0.28, 2.8, 0.28), wood, -1.02, 1.5, 0));
    bellGroup.add(mesh(new THREE.BoxGeometry(0.28, 2.8, 0.28), wood, 1.02, 1.5, 0));
    bellGroup.add(mesh(new THREE.BoxGeometry(2.5, 0.28, 0.3), wood, 0, 2.85, 0));
    const hoodS = new THREE.Shape();
    hoodS.moveTo(-1.45, 0); hoodS.lineTo(1.45, 0); hoodS.lineTo(0, 0.78); hoodS.closePath();
    const hoodGeo = new THREE.ExtrudeGeometry(hoodS, { depth: 1.0, bevelEnabled: false });
    hoodGeo.translate(0, 0, -0.5);
    bellGroup.add(mesh(hoodGeo, smat(0x475c58, { roughness: 0.85 }), 0, 2.95, 0));
    const bPts = [
      new THREE.Vector2(0.0, 0.56), new THREE.Vector2(0.18, 0.52), new THREE.Vector2(0.32, 0.34),
      new THREE.Vector2(0.42, 0.02), new THREE.Vector2(0.62, -0.36), new THREE.Vector2(0.66, -0.44),
      new THREE.Vector2(0.54, -0.44),
    ];
    const bellGeo = new THREE.LatheGeometry(bPts, 18);
    const bellMesh = mesh(bellGeo, smat(0xe5bf42, { metalness: 0.72, roughness: 0.26 }), 0, 2.15, 0);
    bellMesh.add(mesh(new THREE.SphereGeometry(0.11, 8, 6), smat(0x6e4e24, { metalness: 0.6 }), 0, -0.44, 0, false)); // clapper
    bellMesh.name = 'bell'; bellGroup.add(bellMesh);
  }
  occluders.push(put(bellGroup, 14, 279, 0, 0.8));
  // dock
  const dock = new THREE.Group();
  for (let i = 0; i < 6; i++) dock.add(mesh(new THREE.BoxGeometry(1.6, 0.15, 0.5), mat(0x9a6b42), 0, 0, -i * 0.6));
  put(dock, -2, 288, 0.4, 3.1);
  // boats
  const boat = (sailC) => {
    const b = new THREE.Group();
    b.add(mesh(new THREE.BoxGeometry(2.2, 0.7, 1.0), mat(0xf3e9dc), 0, 0.35, 0));
    b.add(mesh(new THREE.CylinderGeometry(0.06, 0.06, 2.6, 5), mat(0x7a5230), 0, 1.8, 0));
    const sailShape = new THREE.Shape([new THREE.Vector2(0, 0), new THREE.Vector2(0, 1.8), new THREE.Vector2(1.2, 0)]);
    b.add(mesh(new THREE.ShapeGeometry(sailShape), mat(sailC, { side: THREE.DoubleSide }), 0.05, 1.0, 0, false));
    return b;
  };
  put(boat(0xff8c5a), -6, 286, 0.5, 0.6);
  const kayakM = mat(0xff5a6e);
  const ky = mesh(new THREE.CapsuleGeometry(0.4, 2.0, 3, 6), kayakM, 0, 0, 0);
  ky.rotation.z = Math.PI / 2; put(ky, -7, 290, 0.5, 1.2);
  const ky2 = mesh(new THREE.CapsuleGeometry(0.4, 2.0, 3, 6), mat(0xffd23d), 0, 0, 0);
  ky2.rotation.z = Math.PI / 2; put(ky2, -6, 293, 0.5, -0.4);
  tickers.push((t) => { ky.position.y += Math.sin(t * 2) * 0.002; ky2.position.y += Math.cos(t * 2) * 0.002; });
  // 8-wedge striped origami umbrellas + angled slatted lounge chairs + origami sandcastle
  for (let i = 0; i < 3; i++) {
    const um = new THREE.Group();
    um.add(mesh(new THREE.CylinderGeometry(0.06, 0.06, 2.5, 6), mat(0x8a6238), 0, 1.25, 0));
    const colA = mat(i % 2 ? 0xe85a48 : 0x4ca8cc, { side: THREE.DoubleSide });
    const colB = mat(0xf5efe4, { side: THREE.DoubleSide });
    for (let w = 0; w < 8; w++) {
      const a0 = (w / 8) * Math.PI * 2, a1 = ((w + 1) / 8) * Math.PI * 2;
      const wg = new THREE.BufferGeometry();
      const r = 1.45, topY = 2.85, rimY = 2.25;
      wg.setAttribute('position', new THREE.Float32BufferAttribute([
        0, topY, 0,
        Math.cos(a0) * r, rimY, Math.sin(a0) * r,
        Math.cos(a1) * r, rimY, Math.sin(a1) * r,
      ], 3));
      wg.computeVertexNormals();
      um.add(mesh(wg, w % 2 ? colB : colA, 0, 0, 0));
    }
    put(um, 6 + i * 3, 280 + i * 2, 0, rand(3));
    const chair = new THREE.Group();
    const stripeA = mat(i % 2 ? 0xe85a48 : 0x4ca8cc);
    const stripeB = mat(0xf5efe4);
    for (let s = 0; s < 5; s++) {
      chair.add(mesh(new THREE.BoxGeometry(0.22, 0.08, 0.62), s % 2 ? stripeB : stripeA, -0.45 + s * 0.24, 0.28, 0, false));
    }
    const back = new THREE.Group(); back.position.set(-0.56, 0.3, 0); back.rotation.z = 0.55;
    for (let s = 0; s < 3; s++) {
      back.add(mesh(new THREE.BoxGeometry(0.22, 0.08, 0.62), s % 2 ? stripeA : stripeB, -0.18 - s * 0.22, 0, 0, false));
    }
    chair.add(back);
    put(chair, 5 + i * 3, 281 + i * 2, 0.08, rand(3));
  }
  {
    const sc = new THREE.Group();
    const sandM = mat(0xe6c88a);
    sc.add(mesh(new THREE.BoxGeometry(1.4, 0.55, 1.4), sandM, 0, 0.27, 0));
    sc.add(mesh(new THREE.CylinderGeometry(0.32, 0.36, 0.95, 6), sandM, 0, 0.72, 0));
    sc.add(mesh(new THREE.ConeGeometry(0.38, 0.38, 6), mat(0xd8b472), 0, 1.38, 0, false));
    for (const sx of [-0.62, 0.62]) for (const sz of [-0.62, 0.62]) {
      sc.add(mesh(new THREE.CylinderGeometry(0.2, 0.24, 0.72, 6), sandM, sx, 0.36, sz, false));
      sc.add(mesh(new THREE.ConeGeometry(0.25, 0.26, 6), mat(0xd8b472), sx, 0.85, sz, false));
    }
    sc.add(mesh(new THREE.CylinderGeometry(0.02, 0.02, 0.45, 4), mat(0x7a5230), 0, 1.72, 0, false));
    sc.add(mesh(new THREE.ConeGeometry(0.14, 0.24, 3).rotateZ(-Math.PI / 2), mat(0xe84a3c), 0.12, 1.88, 0, false));
    put(sc, 10.5, 284.5, 0.05, 0.4);
  }
  // shells (collectibles)
  const shellCols = [0xf7c8c8, 0xfbe8c8, 0xf3d8f7];
  [[4, 284], [2, 287], [8, 290]].forEach(([la, lo], i) => {
    const sh = mesh(new THREE.SphereGeometry(0.4, 7, 5, 0, Math.PI), mat(shellCols[i]), 0, 0, 0);
    sh.scale.set(1, 0.6, 0.8);
    put(sh, la, lo, 0.3, rand(3));
    shellMeshes.push(sh);
    tickers.push((t) => { sh.position.y += Math.sin(t * 3 + i * 2) * 0.001; sh.rotation.y += 0.005; });
  });
  // crabs (scuttle sideways, snap pincers, wiggle eye stalks)
  for (let i = 0; i < 3; i++) {
    const crab = new THREE.Group();
    const crabM = furM('crab', 0xe04a3a, ['#c23a2c', '#f06a52'], { n: 130, rMin: 1, rMax: 2.6 });
    const crabDark = mat(0xa83226);
    const shell = mesh(new THREE.SphereGeometry(0.34, 12, 9), crabM, 0, 0.24, 0);
    shell.scale.set(1.15, 0.62, 1.0); crab.add(shell);
    const belly = mesh(new THREE.SphereGeometry(0.24, 10, 8), crabDark, 0, 0.18, 0.26);
    belly.scale.set(0.9, 0.5, 1.3); crab.add(belly);
    const stalks = [];
    for (const sx of [-1, 1]) {
      const st = new THREE.Group(); st.position.set(sx * 0.12, 0.34, 0.22);
      st.rotation.z = -sx * 0.25;
      st.add(mesh(new THREE.CylinderGeometry(0.02, 0.02, 0.16, 5), crabM, 0, 0.08, 0, false));
      st.add(mesh(new THREE.SphereGeometry(0.05, 8, 6), mat(0x241d1a), 0, 0.17, 0, false));
      crab.add(st); stalks.push({ st, sx });
    }
    // four jointed legs per side
    const legs = [];
    for (const sx of [-1, 1]) for (let k = 0; k < 4; k++) {
      const hip = new THREE.Group();
      hip.position.set(sx * 0.16, 0.2, 0.18 - k * 0.13);
      hip.rotation.z = -sx * 0.9;
      hip.add(mesh(new THREE.BoxGeometry(0.26, 0.05, 0.05), crabM, sx * 0.13, 0, 0, false));
      const knee = new THREE.Group(); knee.position.x = sx * 0.26; knee.rotation.z = -sx * 0.85; hip.add(knee);
      knee.add(mesh(new THREE.BoxGeometry(0.22, 0.04, 0.04), crabM, sx * 0.11, 0, 0, false));
      knee.add(mesh(new THREE.ConeGeometry(0.03, 0.12, 5), crabDark, sx * 0.26, -0.02, 0, false));
      crab.add(hip); legs.push({ hip, sx, ph: k * 1.4 });
    }
    // two hinged pincers up front
    const claws = [];
    for (const sx of [-1, 1]) {
      const arm = new THREE.Group(); arm.position.set(sx * 0.2, 0.2, 0.34);
      arm.rotation.z = -sx * 0.5; arm.rotation.y = -sx * 0.5;
      arm.add(mesh(new THREE.BoxGeometry(0.2, 0.06, 0.06), crabM, sx * 0.1, 0, 0, false));
      const pincer = new THREE.Group(); pincer.position.x = sx * 0.2; arm.add(pincer);
      const tg = new THREE.Group(); tg.position.set(sx * 0.02, 0.03, 0);
      tg.add(mesh(new THREE.BoxGeometry(0.18, 0.05, 0.1), crabM, sx * 0.09, 0, 0, false));
      const bg = new THREE.Group(); bg.position.set(sx * 0.02, -0.03, 0);
      bg.add(mesh(new THREE.BoxGeometry(0.18, 0.05, 0.1), crabDark, sx * 0.09, 0, 0, false));
      pincer.add(tg, bg);
      crab.add(arm); claws.push({ tg, bg, pincer, sx });
    }
    put(crab, rand(-2, 6), rand(282, 292), 0.15, rand(3));
    const home = crab.position.clone();
    const legsFixed = legs.map((L) => ({ ...L, z: L.hip.rotation.z }));
    tickers.push((t) => {
      crab.position.copy(home).add(V3(Math.sin(t + i * 2) * 0.5, Math.abs(Math.sin(t * 6 + i)) * 0.06, 0));
      for (const L of legsFixed) { // sideways gait ripple
        L.hip.rotation.y = Math.sin(t * 9 + L.ph + i * 2) * 0.3;
        L.hip.rotation.z = L.z - L.sx * Math.abs(Math.cos(t * 9 + L.ph + i * 2)) * 0.1;
      }
      const snap = Math.pow(Math.max(0, Math.sin(t * 1.6 + i * 3)), 10);
      for (const c of claws) {
        c.tg.rotation.z = c.sx * snap * 0.45;
        c.bg.rotation.z = -c.sx * snap * 0.45;
        c.pincer.rotation.y = Math.sin(t * 1.6 + i) * 0.2;
      }
      for (const s of stalks) s.st.rotation.x = Math.sin(t * 3 + i * 2 + s.sx) * 0.18;
    });
  }
  lagoonCenter = latLonToVec3(-14, 288, 0.4);
  // trail from the beach to the southern shore where the sea skiff is moored
  steppingStones([[10, 282], [8, 284], [6, 286], [4, 288], [0, 288], [-4, 288], [-8, 288], [-12, 288], [-16, 288]], 0xffffff, 0.35);
}

// ---------- SEA SKIFF: a usable boat on the southern shore ----------
const SKIFF_SPAWN = { lat: -20.2, lon: 290 };
const SKIFF_SPAWN_N = latLonToVec3(SKIFF_SPAWN.lat, SKIFF_SPAWN.lon, 0).normalize();
const SKIFF_SPAWN_HEADING = latLonToVec3(-23, SKIFF_SPAWN.lon, 0)
  .sub(latLonToVec3(SKIFF_SPAWN.lat, SKIFF_SPAWN.lon, 0));
SKIFF_SPAWN_HEADING.addScaledVector(SKIFF_SPAWN_N, -SKIFF_SPAWN_HEADING.dot(SKIFF_SPAWN_N)).normalize();
let boatN = SKIFF_SPAWN_N.clone();
let boatHeading = SKIFF_SPAWN_HEADING.clone();
let skiffParkN = SKIFF_SPAWN_N.clone();
let skiffParkHeading = SKIFF_SPAWN_HEADING.clone();
let craftMode = 'skiff'; // 'skiff' | 'dock'
let dockCraftG = null, dockCraftKind = null, dockMoorN = null, dockMoorHeading = null;
let dockInteract = null;
let inBoat = false;
const boatGroup = makeSkiff();
boatGroup.name = 'sea-skiff';
scene.add(boatGroup);
{
  // wooden pier + sign guiding the player off the beach and onto the water
  const dock = new THREE.Group();
  const dockM = mat(0x9a6b42), dockDark = mat(0x6e4e2c);
  for (let i = 0; i < 5; i++)
    dock.add(mesh(new THREE.BoxGeometry(1.5, 0.12, 0.62), dockM, 0, 0, i * 0.68));
  for (const sx of [-0.58, 0.58]) for (let i = 0; i < 5; i += 2)
    dock.add(mesh(new THREE.BoxGeometry(0.14, 1.0, 0.14), dockDark, sx, -0.42, i * 0.68 + 0.15, false));
  const dockN = latLonToVec3(-18.4, 288, 0).normalize();
  const dockPos = dockN.clone().multiplyScalar(R + 0.34);
  const dockDir = latLonToVec3(-22, 288, 0).sub(latLonToVec3(-18.4, 288, 0));
  faceAlong(dock, dockPos, dockDir.normalize());
  dock.position.copy(dockPos);
  scene.add(dock);

  const sign = new THREE.Group();
  const cv = document.createElement('canvas'); cv.width = 256; cv.height = 112;
  const cx = cv.getContext('2d');
  cx.fillStyle = '#6e4e2c'; cx.fillRect(0, 0, 256, 112);
  cx.strokeStyle = '#3d2a18'; cx.lineWidth = 10; cx.strokeRect(5, 5, 246, 102);
  cx.fillStyle = '#f3e9dc'; cx.font = 'bold 31px Georgia, serif';
  cx.textAlign = 'center'; cx.textBaseline = 'middle';
  cx.fillText('SEA SKIFF', 128, 42); cx.font = 'bold 22px Inter, sans-serif'; cx.fillText('SOUTH SHORE', 128, 80);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  sign.add(mesh(new THREE.CylinderGeometry(0.08, 0.1, 1.7, 6), dockDark, 0, 0.85, 0));
  sign.add(mesh(new THREE.BoxGeometry(2.1, 0.95, 0.1), new THREE.MeshStandardMaterial({ map: tex, roughness: 0.9 }), 0, 1.65, 0, false));
  const signN = latLonToVec3(-15.2, 288, 0).normalize();
  const signPos = signN.clone().multiplyScalar(R + heightFor(signN) + 0.08);
  const signDir = latLonToVec3(-14, 288, 0).sub(latLonToVec3(-15.2, 288, 0));
  faceAlong(sign, signPos, signDir.normalize());
  sign.position.copy(signPos);
  scene.add(sign);
}

function nearestLand(posN, reach = 6.5) {
  const n = posN.clone().normalize();
  const east = V3(-n.z, 0, n.x);
  if (east.lengthSq() < 1e-6) east.set(1, 0, 0);
  east.normalize();
  const north = new THREE.Vector3().crossVectors(n, east).normalize();
  let best = null, bestD = reach / R;
  for (let i = 0; i < 20; i++) {
    const a = (i / 20) * Math.PI * 2;
    const dir = east.clone().multiplyScalar(Math.cos(a)).addScaledVector(north, Math.sin(a));
    const p = n.clone().addScaledVector(dir, reach / R).normalize();
    if (heightFor(p) >= 0.12) {
      const d = n.angleTo(p);
      if (d < bestD) { bestD = d; best = p; }
    }
  }
  if (!best) return null;
  return best.multiplyScalar(R + heightFor(best) + 0.1);
}
function boatBob(t) {
  return Math.sin(t * 1.3) * 0.045 + Math.sin(t * 0.7 + 1) * 0.02;
}
function animateCraftVisual(g, pos, heading, t, fishing) {
  if (!g) return;
  g.position.copy(pos);
  faceAlong(g, pos, heading);
  g.rotateZ(Math.sin(t * 1.1) * 0.025);
  g.rotateX(Math.sin(t * 0.9 + 1) * 0.012);
  const u = g.userData || {};
  if (u.rig) {
    u.rig.visible = !!fishing;
    if (fishing) {
      const bobber = u.bobberHome.clone();
      bobber.y += Math.sin(t * 5) * 0.04 - 0.02;
      u.bobber.position.copy(bobber);
      const a = u.rodTip, b = bobber;
      u.line.position.copy(a).lerp(b, 0.5);
      u.line.scale.y = Math.max(0.01, a.distanceTo(b));
      u.line.quaternion.setFromUnitVectors(UP, b.clone().sub(a).normalize());
    }
  }
  if (u.sail) u.sail.scale.x = 1 + Math.sin(t * 2.2) * 0.03;
  if (u.flag) u.flag.rotation.y = Math.sin(t * 3.2) * 0.16;
}
function updateBoatVisual(t) {
  const bob = boatBob(t);
  const skiffActive = inBoat && craftMode === 'skiff';
  const skiffNNow = skiffActive ? boatN : skiffParkN;
  const skiffHNow = skiffActive ? boatHeading : skiffParkHeading;
  const skiffPos = skiffNNow.clone().multiplyScalar(R + 0.02 + bob);
  animateCraftVisual(boatGroup, skiffPos, skiffHNow, t, skiffActive && fishStage === 1);
  if (skiffActive) { skiffParkN.copy(boatN); skiffParkHeading.copy(boatHeading); }
  boatInteract.pos.copy(boatGroup.position);
  if (dockCraftG && dockMoorN) {
    const dockActive = inBoat && craftMode === 'dock';
    const nNow = dockActive ? boatN : dockMoorN;
    const hNow = dockActive ? boatHeading : dockMoorHeading;
    const pos = nNow.clone().multiplyScalar(R + 0.02 + bob);
    animateCraftVisual(dockCraftG, pos, hNow, t, dockActive && fishStage === 1);
  }
}
function boardBoat(mode = 'skiff') {
  if (inBoat || playerDead) return false;
  if (mode === 'dock') {
    if (!Home.dock || (!Home.raft && !Home.boat) || !dockMoorN || !dockCraftG) {
      toast('⚓ Build a raft at your dock first (H).');
      return false;
    }
    boatN.copy(dockMoorN);
    boatHeading.copy(dockMoorHeading);
  } else {
    boatN.copy(skiffParkN);
    boatHeading.copy(skiffParkHeading);
  }
  craftMode = mode;
  inBoat = true;
  fishStage = 0;
  player.visible = false;
  player.position.copy(boatN).multiplyScalar(R + 0.64 + boatBob(clock.elapsedTime));
  playerPos.copy(player.position);
  facing.copy(boatHeading);
  moveDirSmooth.copy(boatHeading);
  lastBehind.copy(boatHeading);
  moveTargetN = null;
  playerVel = 0; hopH = 0;
  burst(player.position.clone(), 0x9fdcff, 12, 1.5);
  chime(520);
  const rescued = meters.energy < 25;
  toast(rescued ? '⛵ Pulled yourself aboard just in time!' : (mode === 'dock' ? `⛵ Aboard the ${Home.boat ? 'boat' : 'raft'} — WASD to sail, E to fish or dock.` : '⛵ Aboard the skiff — WASD to sail, Q to trim, E to fish or dock.'));
  return true;
}
function leaveBoat() {
  if (!inBoat) return;
  const land = nearestLand(boatN);
  if (!land) return toast('🌊 Too deep — sail closer to shore to step off.');
  const mode = craftMode;
  const craftPos = mode === 'dock' && dockCraftG ? dockCraftG.position : boatGroup.position;
  inBoat = false;
  fishStage = 0;
  player.visible = true;
  const n = land.clone().normalize();
  playerPos.copy(n).multiplyScalar(R + heightFor(n) + 0.1);
  player.position.copy(playerPos);
  const dir = land.clone().sub(craftPos);
  dir.addScaledVector(n, -dir.dot(n));
  if (dir.lengthSq() > 1e-6) { facing.copy(dir.normalize()); moveDirSmooth.copy(facing); lastBehind.copy(facing); }
  moveTargetN = null;
  if (mode === 'skiff') {
    skiffParkN.copy(boatN);
    skiffParkHeading.copy(boatHeading);
  } else if (dockMoorN) {
    boatN.copy(dockMoorN);
    boatHeading.copy(dockMoorHeading);
  }
  burst(player.position.clone(), 0x9fdcff, 10, 1.2);
  chime(500);
  toast(mode === 'dock' ? '⛵ Tied up at the dock. The raft waits for you.' : '⛵ Tied up. The skiff waits by the shore.');
}
function boatUse(mode = 'skiff') {
  if (playerDead) return;
  if (!inBoat) return boardBoat(mode);
  if (fishStage === 1) return fishFrom('sea');
  if (nearestLand(boatN)) return leaveBoat();
  fishFrom('sea');
}
function restoreBoatState(b) {
  const wantDock = !!(b && b.craft === 'dock' && Home.dock && (Home.raft || Home.boat) && dockMoorN);
  craftMode = wantDock ? 'dock' : 'skiff';
  boatN.copy(wantDock ? dockMoorN : SKIFF_SPAWN_N);
  boatHeading.copy(wantDock ? dockMoorHeading : SKIFF_SPAWN_HEADING);
  skiffParkN.copy(SKIFF_SPAWN_N);
  skiffParkHeading.copy(SKIFF_SPAWN_HEADING);
  if (b && Array.isArray(b.pos)) {
    const n = V3().fromArray(b.pos);
    if (Number.isFinite(n.x) && n.lengthSq() > 0.5) {
      n.normalize();
      if (heightFor(n) < 0.12) boatN.copy(n);
    }
  }
  if (b && Array.isArray(b.heading)) {
    const h = V3().fromArray(b.heading);
    h.addScaledVector(boatN, -h.dot(boatN));
    if (h.lengthSq() > 1e-6) boatHeading.copy(h.normalize());
  }
  if (!wantDock) { skiffParkN.copy(boatN); skiffParkHeading.copy(boatHeading); }
  inBoat = !!(b && b.inBoat);
  if (b && b.fishSource) fishSource = b.fishSource;
  player.visible = !inBoat;
  if (inBoat) {
    player.position.copy(boatN).multiplyScalar(R + 0.64 + boatBob(clock.elapsedTime));
    playerPos.copy(player.position);
    facing.copy(boatHeading); moveDirSmooth.copy(boatHeading); lastBehind.copy(boatHeading);
  }
}
const boatInteract = {
  id: 'skiff', pos: boatGroup.position.clone(), radius: 6.0, kind: '⛵ SEA SKIFF',
  label: () => {
    if (!inBoat) return 'Board the sea skiff';
    if (fishStage === 1) return 'Reel in the line';
    return nearestLand(boatN) ? 'Step ashore' : 'Cast a line';
  },
  onUse: () => boatUse('skiff'),
};
addInteract(boatInteract);

// ---------- SUNSTONE OASIS ----------
let oasisPond;
let oasisCamelEntry = null;
const sunstoneMats = [];
{
  const g = new THREE.Group(); scene.add(g);
  const latC = 10, lonC = 110;
  const put = (obj, la, lo, h = 0.05, yaw = 0) => {
    const b = latLonToVec3(la, lo, 0);
    orientOnSphere(obj, latLonToVec3(la, lo, heightFor(b.normalize()) + h), yaw);
    g.add(obj); return obj;
  };
  const sandstone = mat(0xdab986);
  const sandDark = mat(0xb8925c);
  // 7-block curved wedge-stone desert arch
  const arch = new THREE.Group();
  for (const sx of [-1.8, 1.8]) {
    arch.add(mesh(new THREE.BoxGeometry(1.18, 0.45, 1.18), sandDark, sx, 0.22, 0));
    arch.add(mesh(new THREE.BoxGeometry(0.95, 2.55, 0.95), sandstone, sx, 1.72, 0));
  }
  for (let k = 0; k < 7; k++) {
    const a = (k / 6) * Math.PI;
    const bx = Math.cos(a) * 1.8, by = 3.0 + Math.sin(a) * 1.65;
    const block = mesh(new THREE.BoxGeometry(0.92, 0.86, 1.05), k % 2 ? sandDark : sandstone, bx, by, 0);
    block.rotation.z = a - Math.PI / 2;
    arch.add(block);
  }
  occluders.push(put(arch, latC + 4, lonC, 0, 0.3));
  // 2 tall tapered faceted obelisks
  for (const [ola, olo, oh] of [[latC, lonC - 4, 3.6], [latC + 6, lonC + 4, 2.9]]) {
    const ob = new THREE.Group();
    ob.add(mesh(new THREE.BoxGeometry(1.1, 0.36, 1.1), sandDark, 0, 0.18, 0));
    ob.add(mesh(new THREE.CylinderGeometry(0.22, 0.48, oh, 4), sandstone, 0, 0.36 + oh / 2, 0));
    ob.add(mesh(new THREE.ConeGeometry(0.3, 0.55, 4), mat(0xe6c88a), 0, 0.36 + oh + 0.27, 0));
    ob.rotation.y = Math.PI / 4;
    put(ob, ola, olo, 0, 0.4);
  }
  // 6-sided ribbed cacti with pink origami flower tops
  const cactusM = mat(0x3f9a4c);
  const cactusFlowerM = mat(0xf26b8a);
  for (let i = 0; i < 8; i++) {
    const c = new THREE.Group();
    const h = rand(1.4, 2.5);
    c.add(mesh(new THREE.CylinderGeometry(0.24, 0.28, h, 6), cactusM, 0, h / 2, 0));
    c.add(mesh(new THREE.IcosahedronGeometry(0.22, 0), cactusM, 0, h, 0, false));
    c.add(mesh(new THREE.IcosahedronGeometry(0.15, 0), cactusFlowerM, 0, h + 0.22, 0, false));
    const arm = mesh(new THREE.CylinderGeometry(0.14, 0.16, 0.72, 6), cactusM, 0.38, h * 0.55, 0);
    arm.rotation.z = -0.6;
    c.add(arm);
    put(c, latC + rand(-8, 8), lonC + rand(-15, 15), 0, rand(3));
  }
  // heat-hardy acacias around the green secret
  for (const [la, lo] of [[16, 100], [13, 121], [7, 98], [5, 122], [17, 112], [2, 103]]) {
    const tree = makeAcacia(rand(2.8, 4.0));
    put(tree, la, lo, 0, rand(3));
    addChoppableTree(tree, la, lo, 'Acacia', 0xd9b166);
  }
  // red A-frame origami tent
  {
    const rt = new THREE.Group();
    const rts = new THREE.Shape();
    rts.moveTo(-1.3, 0); rts.lineTo(1.3, 0); rts.lineTo(0, 1.75); rts.closePath();
    const rtGeo = new THREE.ExtrudeGeometry(rts, { depth: 2.2, bevelEnabled: false });
    rtGeo.translate(0, 0, -1.1);
    rt.add(mesh(rtGeo, mat(0xc94836), 0, 0, 0));
    rt.add(mesh(new THREE.BoxGeometry(0.85, 1.05, 0.08), mat(0x281e18), 0, 0.52, 1.08, false));
    put(rt, latC + 2, lonC + 7, 0, 0.4);
  }
  // camel (origami facets + diamond pyramid hump)
  const camel = new THREE.Group();
  camel.name = 'camel';
  const camelM = mat(0xd9a95e);
  const camelPale = mat(0xe8d2a8);
  const camelDark = mat(0x7d5730);
  const camelBlanket = mat(0xb7432f);
  const camelTrim = mat(0x2f8f7c);
  const camelTorso = new THREE.Group(); camel.add(camelTorso);
  const camelBody = mesh(new THREE.IcosahedronGeometry(1, 1), camelM, 0, 1.42, 0);
  camelBody.scale.set(0.95, 0.5, 0.44);
  camelTorso.add(camelBody);
  const camelChest = mesh(new THREE.IcosahedronGeometry(0.5, 1), camelM, 0.68, 1.32, 0);
  camelChest.scale.set(0.9, 0.95, 0.85); camelTorso.add(camelChest);
  const camelRump = mesh(new THREE.IcosahedronGeometry(0.47, 1), camelM, -0.74, 1.38, 0);
  camelRump.scale.set(0.92, 0.9, 0.82); camelTorso.add(camelRump);
  camelTorso.add(mesh(new THREE.IcosahedronGeometry(0.32, 0), camelPale, 0.1, 1.12, 0, false));
  // crisp diamond pyramid dromedary hump
  const camelHump = mesh(new THREE.ConeGeometry(0.54, 0.72, 4), camelM, -0.15, 2.02, 0);
  camelHump.rotation.y = Math.PI / 4;
  camelTorso.add(camelHump);
  const camelBlanketMesh = mesh(new THREE.ConeGeometry(0.56, 0.36, 4), camelBlanket, -0.15, 2.15, 0, false);
  camelBlanketMesh.rotation.y = Math.PI / 4;
  camelTorso.add(camelBlanketMesh);
  const camelGirth = mesh(new THREE.TorusGeometry(0.36, 0.03, 5, 8), camelTrim, -0.15, 1.94, 0, false);
  camelGirth.rotation.x = Math.PI / 2; camelGirth.scale.set(1.02, 0.66, 1); camelTorso.add(camelGirth);
  const camelNeck = new THREE.Group();
  camelNeck.position.set(0.98, 1.72, 0);
  camelTorso.add(camelNeck);
  camelNeck.add(mesh(new THREE.CylinderGeometry(0.21, 0.27, 0.78, 6), camelM, 0, 0.39, 0));
  camelNeck.add(mesh(new THREE.IcosahedronGeometry(0.22, 0), camelM, 0, 0.02, 0, false));
  const shag = mesh(new THREE.ConeGeometry(0.13, 0.34, 5), camelPale, 0.02, 0.18, 0, false);
  shag.rotation.z = Math.PI;
  camelNeck.add(shag);
  const camelNeckUp = new THREE.Group();
  camelNeckUp.position.set(0, 0.76, 0);
  camelNeckUp.rotation.z = -0.45;
  camelNeck.add(camelNeckUp);
  camelNeckUp.add(mesh(new THREE.CylinderGeometry(0.15, 0.2, 0.56, 6), camelM, 0, 0.28, 0));
  const camelHead = new THREE.Group();
  camelHead.position.set(0, 0.56, 0);
  camelHead.rotation.z = 0.75;
  camelHead.scale.setScalar(1.12);
  camelNeckUp.add(camelHead);
  const camelSkull = mesh(new THREE.IcosahedronGeometry(0.24, 1), camelM, 0.02, 0.02, 0);
  camelSkull.scale.set(1.35, 1.05, 0.95); camelHead.add(camelSkull);
  camelHead.add(mesh(new THREE.BoxGeometry(0.4, 0.22, 0.24), camelM, 0.32, -0.04, 0));
  camelHead.add(mesh(new THREE.BoxGeometry(0.34, 0.08, 0.22), camelPale, 0.35, -0.15, 0, false));
  camelHead.add(mesh(new THREE.IcosahedronGeometry(0.13, 0), camelM, 0.5, -0.02, 0, false));
  camelHead.add(mesh(new THREE.BoxGeometry(0.05, 0.28, 0.28), camelTrim, 0.36, -0.02, 0, false));
  const camelEyes = [];
  const camelEars = [];
  for (const sz of [-1, 1]) {
    camelHead.add(mesh(new THREE.IcosahedronGeometry(0.024, 0), camelDark, 0.57, 0.0, sz * 0.11, false));
    const eye = mesh(new THREE.IcosahedronGeometry(0.05, 0), camelDark, 0.12, 0.13, sz * 0.2, false);
    camelHead.add(eye); camelEyes.push(eye);
    camelHead.add(mesh(new THREE.IcosahedronGeometry(0.065, 0), camelM, 0.12, 0.19, sz * 0.2, false));
    const ear = mesh(new THREE.ConeGeometry(0.06, 0.19, 6), camelM, -0.17, 0.26, sz * 0.16, false);
    ear.rotation.z = sz * 0.3; ear.rotation.x = sz * 0.35;
    camelHead.add(ear); camelEars.push(ear);
  }
  // jointed legs: thigh, knee callus, cannon, fetlock and a broad two-toed foot
  const camelLegs = [];
  for (const [lx, lz] of [[0.68, 0.27], [-0.68, 0.27], [0.68, -0.27], [-0.68, -0.27]]) {
    const hip = new THREE.Group();
    hip.position.set(lx, 1.3, lz);
    hip.add(mesh(new THREE.CylinderGeometry(0.13, 0.1, 0.6, 7), camelM, 0, -0.3, 0));
    hip.add(mesh(new THREE.SphereGeometry(0.14, 8, 6), camelM, 0, -0.03, 0, false)); // haunch
    const knee = new THREE.Group();
    knee.position.set(0, -0.6, 0);
    hip.add(knee);
    knee.add(mesh(new THREE.SphereGeometry(0.085, 7, 5), camelDark, 0, 0, 0, false)); // knee callus
    knee.add(mesh(new THREE.CylinderGeometry(0.075, 0.06, 0.58, 6), camelM, 0, -0.29, 0));
    const ankle = new THREE.Group();
    ankle.position.set(0, -0.58, 0);
    knee.add(ankle);
    ankle.add(mesh(new THREE.SphereGeometry(0.06, 6, 5), camelM, 0, 0, 0, false));
    for (const s of [-1, 1]) {
      ankle.add(mesh(new THREE.SphereGeometry(0.075, 7, 5), camelDark, 0.04, -0.06, s * 0.055, false));
    }
    camel.add(hip);
    hip.userData = { camelLeg: true, side: lz > 0 ? 0 : 1, knee, ankle };
    camelLegs.push({ hip, knee, ankle, side: lz > 0 ? 0 : 1 });
  }
  const camelTail = new THREE.Group();
  camelTail.position.set(-0.98, 1.6, 0);
  camelTorso.add(camelTail);
  camelTail.add(mesh(new THREE.CylinderGeometry(0.04, 0.055, 0.62, 6), camelM, 0, -0.3, 0, false));
  camelTail.add(mesh(new THREE.SphereGeometry(0.075, 7, 5), camelDark, 0, -0.64, 0, false)); // tuft
  const camelBodyScale = camelBody.scale.clone();
  put(camel, latC - 2, lonC - 6, 0, 1.2);
  oasisCamelEntry = { mesh: camel, parent: g, kindTag: 'ambient', dead: false, hp: 90, maxHp: 90, hunt: { name: 'Camel', icon: '🐪', hp: 90, meat: 6 }, fleeT: 0 };
  ambientWanderers.push(oasisCamelEntry);
  attachAmbientHunt(oasisCamelEntry);
  window.__camel = camel;
  // slow looping amble around the oasis
  const camelHome = camel.position.clone();
  const camelA = V3(1, 0, 0).applyQuaternion(camel.quaternion).normalize();
  const camelB = V3(0, 0, 1).applyQuaternion(camel.quaternion).normalize();
  const camelM4 = new THREE.Matrix4();
  const camelPh = rand(Math.PI * 2);
  const camelEyeBase = camelEyes.map((e) => e.scale.y);
  const camelEarBase = camelEars.map((e) => e.rotation.z);
  tickers.push((t) => {
    if (oasisCamelEntry?.dead) return;
    const a = t * 0.42;
    const sa = Math.sin(a), ca = Math.cos(a);
    const n = camelHome.clone()
      .addScaledVector(camelA, sa * 1.15)
      .addScaledVector(camelB, (1 - ca) * 1.15)
      .normalize();
    camel.position.copy(n).multiplyScalar(R + heightFor(n) + 0.05);
    if (oasisCamelEntry?.interact) oasisCamelEntry.interact.pos.copy(camel.position);
    const fwd = camelA.clone().multiplyScalar(ca).addScaledVector(camelB, sa);
    fwd.addScaledVector(n, -fwd.dot(n));
    if (fwd.lengthSq() > 1e-6) {
      fwd.normalize();
      const side = V3().crossVectors(fwd, n).normalize();
      camelM4.makeBasis(fwd, n, side);
      camel.quaternion.setFromRotationMatrix(camelM4);
    }
    const gait = a * 11;
    for (const L of camelLegs) {
      const ph = gait + (L.side ? Math.PI : 0);
      const stride = Math.sin(ph);
      const swing = Math.max(0, Math.cos(ph));
      // rotate about Z: the hoof strides forward along +X, never out sideways
      L.hip.rotation.z = stride * 0.34;
      L.knee.rotation.z = -swing * 0.55;
      L.ankle.rotation.z = swing * 0.3;
    }
    camelTorso.position.y = Math.abs(Math.sin(gait)) * 0.035;
    camelTorso.rotation.x = Math.sin(gait) * 0.022; // gentle roll with the pace
    camelBody.scale.set(camelBodyScale.x, camelBodyScale.y * (1 + Math.sin(t * 1.4 + camelPh) * 0.02), camelBodyScale.z);
    camelNeck.rotation.z = -0.5 + Math.sin(t * 0.9 + camelPh) * 0.05;
    camelNeck.rotation.y = Math.sin(t * 0.55 + camelPh) * 0.14;
    camelHead.rotation.y = Math.sin(t * 0.7 + camelPh * 1.7) * 0.2;
    camelHead.rotation.z = 0.75 + Math.sin(t * 2.2 + camelPh) * 0.03;
    const blink = ((t * 0.35 + camelPh) % 1) < 0.035 ? 0.12 : 1;
    camelEyes.forEach((e, i) => (e.scale.y = camelEyeBase[i] * blink));
    camelEars.forEach((e, i) => (e.rotation.z = camelEarBase[i] + Math.max(0, Math.sin(t * 1.7 + camelPh + i * 2)) * 0.2));
    camelTail.rotation.z = Math.sin(t * 2.1 + camelPh) * 0.4;
    camelTail.rotation.x = Math.sin(t * 1.3 + camelPh) * 0.16;
  });
  // oasis pond + palms (the pond grows as the oasis wakes)
  oasisPond = mesh(new THREE.CircleGeometry(2.6, 18).rotateX(-Math.PI / 2),
    new THREE.MeshStandardMaterial({ color: 0x4fc3d8, roughness: 0.25, flatShading: true }), 0, 0, 0, false);
  oasisPond.scale.setScalar(0.65);
  put(oasisPond, latC - 6, lonC + 2, 0.2, 0);
  for (const [dla, dlo] of [[-3.5, -1], [-8, 4], [-4, 5]]) {
    const p = makePalm();
    put(p, latC + dla, lonC + dlo, 0, rand(3));
    addChoppableTree(p, latC + dla, lonC + dlo, 'Palm', 0x2f9e5f);
  }
  // three sunstones on pedestals around the pond
  [[-6, -2], [-6, 2], [-6, 6]].forEach(([dla, dlo], i) => {
    put(mesh(new THREE.CylinderGeometry(0.5, 0.65, 0.9, 7), sandDark, 0, 0.45, 0), latC + dla, lonC + dlo, 0, 0);
    const sm = new THREE.MeshStandardMaterial({ color: 0xffc93d, emissive: 0xa86a00, emissiveIntensity: 0.25, flatShading: true, roughness: 0.3 });
    const stone = mesh(new THREE.OctahedronGeometry(0.55, 0), sm, 0, 0, 0, false);
    put(stone, latC + dla, lonC + dlo, 1.2, rand(3));
    sunstoneMats.push(sm);
    tickers.push((t) => { stone.rotation.y += 0.004 + i * 0.001; stone.position.y += Math.sin(t * 2 + i * 2) * 0.0012; });
  });
  // scattered dune rocks
  for (let i = 0; i < 7; i++)
    put(mesh(new THREE.DodecahedronGeometry(rand(0.3, 0.7), 0), sandDark, 0, 0.2, 0), latC + rand(-10, 10), lonC + rand(-16, 16), 0.1, rand(3));
  steppingStones([[16, 100], [14, 104], [12, 108], [10, 112], [8, 116], [2, 110], [-2, 110]], 0xf0d68a, 0.45);
}

// ---------- TIDEGlass REEF ----------
let reefPivot, reefBeamM, reefLampM, reefLight;
{
  const g = new THREE.Group(); scene.add(g);
  const put = (obj, la, lo, h = 0.05, yaw = 0) => {
    const b = latLonToVec3(la, lo, 0);
    orientOnSphere(obj, latLonToVec3(la, lo, heightFor(b.normalize()) + h), yaw);
    g.add(obj); return obj;
  };
  // rock pillar rising from the island (occluder) — mesh at origin, lift via h
  const pillar = mesh(new THREE.DodecahedronGeometry(2.2, 0), mat(0x98a3ad), 0, 0, 0);
  pillar.scale.set(1.2, 1.4, 1.2);
  occluders.push(put(pillar, 2, 230, 1.0, 0));
  // lighthouse on top — faceted 8-sided origami tower, gallery balcony, lantern room & cupola
  const lh = new THREE.Group();
  const lhWhite = mat(0xf3eee3);
  const lhRed = mat(0xc93a36);
  const lhIron = mat(0x2d3a46);
  const lhGlass = mat(0xdcf4ff, { transparent: true, opacity: 0.42 });
  lh.add(mesh(new THREE.CylinderGeometry(1.18, 1.32, 0.55, 8), mat(0x7c8690), 0, 0.25, 0));
  lh.add(mesh(new THREE.CylinderGeometry(0.80, 1.14, 4.35, 8), lhWhite, 0, 2.45, 0));
  lh.add(mesh(new THREE.CylinderGeometry(0.94, 1.01, 0.85, 8), lhRed, 0, 1.85, 0));
  lh.add(mesh(new THREE.CylinderGeometry(0.84, 0.91, 0.82, 8), lhRed, 0, 3.35, 0));
  lh.add(mesh(new THREE.CylinderGeometry(1.14, 0.92, 0.22, 8), lhIron, 0, 4.62, 0));
  lh.add(mesh(new THREE.TorusGeometry(1.06, 0.035, 5, 8).rotateX(Math.PI / 2), lhIron, 0, 5.02, 0, false));
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    lh.add(mesh(new THREE.CylinderGeometry(0.025, 0.025, 0.4, 5), lhIron, Math.cos(a) * 1.06, 4.82, Math.sin(a) * 1.06, false));
  }
  lh.add(mesh(new THREE.CylinderGeometry(0.68, 0.68, 0.95, 8), lhGlass, 0, 5.18, 0, false));
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2;
    lh.add(mesh(new THREE.CylinderGeometry(0.024, 0.024, 0.98, 5), lhIron, Math.cos(a) * 0.68, 5.18, Math.sin(a) * 0.68, false));
  }
  reefLampM = new THREE.MeshStandardMaterial({ color: 0xffe9a3, emissive: 0xffc93d, emissiveIntensity: 0.25, flatShading: true, roughness: 0.85 });
  lh.add(mesh(new THREE.IcosahedronGeometry(0.46, 0), reefLampM, 0, 5.18, 0, false));
  lh.add(mesh(new THREE.ConeGeometry(0.76, 0.72, 8), lhRed, 0, 5.98, 0, false));
  lh.add(mesh(new THREE.CylinderGeometry(0.02, 0.045, 0.55, 5), mat(0xe2bc46), 0, 6.52, 0, false));
  occluders.push(put(lh, 2, 230, 3.2, 0.3));
  // rotating light beam (dark until the lighthouse is lit)
  reefPivot = new THREE.Group();
  reefBeamM = new THREE.MeshBasicMaterial({ color: 0xffe9a3, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide });
  reefPivot.add(mesh(new THREE.ConeGeometry(2.0, 15, 12, 1, true).rotateZ(-Math.PI / 2), reefBeamM, -7.5, 0, 0, false));
  put(reefPivot, 2, 230, 8.0, 0);
  reefLight = new THREE.PointLight(0xffc93d, 0, 30);
  put(reefLight, 2, 230, 8.0, 0);
  tickers.push((t, dt) => { if (reefLampM.emissiveIntensity > 1) reefPivot.rotation.y += dt * 0.8; });
  // coral heads breaking the surface — keep the island + spawn view clear
  const coralCols = [0xff8fb3, 0xff9a5a, 0xc49df0, 0xffe08a];
  for (let i = 0, placed = 0; i < 30 && placed < 10; i++) {
    const cla = rand(-6, 6), clo = rand(200, 250);
    if (Math.hypot(cla - 2, clo - 230) < 7 || Math.hypot(cla + 1, clo - 224) < 5) continue;
    const c = new THREE.Group();
    for (let k = 0; k < 3; k++) {
      const h = rand(1.2, 2.2);
      const branch = mesh(new THREE.ConeGeometry(0.32, h, 6), mat(coralCols[(Math.random() * coralCols.length) | 0]), rand(-0.5, 0.5), h / 2 - 0.2, rand(-0.5, 0.5), false);
      branch.rotation.z = rand(-0.25, 0.25);
      c.add(branch);
    }
    put(c, cla, clo, 0, rand(3)); placed++;
  }
  // buoys — southwest of the island so the spawn view stays open
  for (let i = 0; i < 3; i++) {
    const b = new THREE.Group();
    b.add(mesh(new THREE.SphereGeometry(0.5, 8, 7), mat(0xe04a3a), 0, 0.4, 0, false));
    b.add(mesh(new THREE.CylinderGeometry(0.52, 0.52, 0.25, 8), mat(0xf3e9dc), 0, 0.4, 0, false));
    b.add(mesh(new THREE.CylinderGeometry(0.06, 0.06, 1.4, 5), mat(0x7a5230), 0, 1.2, 0, false));
    put(b, -6 + i * 1.5, 210 + i * 4, 0.3, rand(3));
    const home = b.position.clone();
    tickers.push((t) => { b.position.copy(home); b.position.y += Math.sin(t * 2 + i * 2.5) * 0.08; b.rotation.z = Math.sin(t * 1.6 + i) * 0.12; });
  }
  // little red rowboat
  const rb = new THREE.Group();
  rb.add(mesh(new THREE.BoxGeometry(2.4, 0.6, 1.1), mat(0xc0392b), 0, 0.3, 0));
  rb.add(mesh(new THREE.BoxGeometry(2.0, 0.15, 0.8), mat(0x7a5230), 0, 0.62, 0, false));
  put(rb, -6, 220, 0.35, 0.7);
  const rbHome = rb.position.clone();
  tickers.push((t) => { rb.position.copy(rbHome); rb.position.y += Math.sin(t * 1.8) * 0.07; rb.rotation.x = Math.sin(t * 1.4) * 0.05; });
  // salt-tolerant palms on the lighthouse island
  for (const [la, lo] of [[6, 226], [0, 236], [-3, 228], [5, 232]]) {
    const palm = makePalm();
    put(palm, la, lo, 0, rand(3));
    addChoppableTree(palm, la, lo, 'Palm', 0x2f9e5f);
  }
  // pale sandbar stones
  for (let i = 0; i < 5; i++)
    put(mesh(new THREE.DodecahedronGeometry(rand(0.3, 0.6), 0), mat(0xefe0ae), 0, 0.15, 0, false), rand(5, 9), rand(205, 248), 0.1, rand(3));
}

// ---------- EMBER HEIGHTS ----------
const CINDER_SHOP = { lat: 20.8, lon: 326.8 };
{
  const g = new THREE.Group(); scene.add(g);
  const put = (obj, la, lo, h = 0.05, yaw = 0) => {
    const b = latLonToVec3(la, lo, 0);
    orientOnSphere(obj, latLonToVec3(la, lo, heightFor(b.normalize()) + h), yaw);
    g.add(obj); return obj;
  };
  const basalt = mat(0x5a4a3c, { emissive: 0x2a1408, emissiveIntensity: 0.4 }), darkRock = mat(0x3a332c, { emissive: 0x1a0d06, emissiveIntensity: 0.3 });
// volcano cone with glowing crater (occluder) — compact so the viewpoint frames it
const lavaMats = []; // {m, base} — pulsed every frame for living lava
const lavaVeinM = new THREE.MeshStandardMaterial({ color: 0xff5a1a, emissive: 0xff5a00, emissiveIntensity: 1.6, roughness: 0.6 });
const lavaPoolM = new THREE.MeshStandardMaterial({ color: 0xff6a1a, emissive: 0xff6a1a, emissiveIntensity: 1.4, roughness: 0.5 });
const lavaCoreM = new THREE.MeshStandardMaterial({ color: 0xffd23d, emissive: 0xffd23d, emissiveIntensity: 1.6, roughness: 0.4 });
lavaMats.push({ m: lavaVeinM, base: 1.6 }, { m: lavaPoolM, base: 1.4 }, { m: lavaCoreM, base: 1.6 });
const cone = new THREE.Group();
// stratified slopes: 3 stacked frustums, alternating basalt tints
const strata = [
  [3.4, 2.9, 1.9, 0x5a4a3c], [2.9, 2.35, 1.9, 0x4a3d32], [2.35, 1.8, 1.7, 0x5a4a3c],
];
strata.forEach(([r0, r1, hh, col], i) => {
  cone.add(mesh(new THREE.CylinderGeometry(r1, r0, hh, 9),
    mat(col, { emissive: 0x2a1408, emissiveIntensity: 0.4 }), 0, 0.95 + i * 1.85, 0));
});
cone.add(mesh(new THREE.CylinderGeometry(1.9, 1.9, 0.8, 9), darkRock, 0, 5.6, 0)); // crater rim wall
const rim = mesh(new THREE.TorusGeometry(1.85, 0.22, 6, 14).rotateX(Math.PI / 2), darkRock, 0, 6.0, 0, false);
cone.add(rim);
for (let i = 0; i < 8; i++) { // jagged rim boulders
  const a = (i / 8) * Math.PI * 2 + rand(0.3);
  cone.add(mesh(new THREE.DodecahedronGeometry(rand(0.25, 0.45), 0), darkRock,
    Math.cos(a) * 1.85, 6.0 + rand(-0.1, 0.25), Math.sin(a) * 1.85, false));
}
cone.add(mesh(new THREE.CircleGeometry(1.4, 12).rotateX(-Math.PI / 2),
  new THREE.MeshBasicMaterial({ color: 0xff6a1a }), 0, 5.85, 0, false));
cone.add(mesh(new THREE.CircleGeometry(0.75, 10).rotateX(-Math.PI / 2), lavaCoreM, 0, 5.9, 0, false));
// glowing cracks running down the upper slopes (hug the surface via lookAt)
for (let k = 0; k < 4; k++) {
  const a = (k / 4) * Math.PI * 2 + 0.5;
  const holder = new THREE.Group();
  holder.position.set(Math.cos(a) * 2.45, 3.1, Math.sin(a) * 2.45);
  holder.lookAt(V3(Math.cos(a) * 12, 5.8, Math.sin(a) * 12));
  holder.add(mesh(new THREE.BoxGeometry(0.24, 3.0, 0.1), lavaVeinM, 0, 0, 0, false));
  cone.add(holder);
}
// short glowing cracks on the crater rim wall
for (let k = 0; k < 3; k++) {
  const a = (k / 3) * Math.PI * 2 + 1.2;
  cone.add(mesh(new THREE.BoxGeometry(0.16, 0.7, 0.08), lavaVeinM,
    Math.cos(a) * 1.92, 5.6, Math.sin(a) * 1.92, false));
}
const craterGlow = new THREE.PointLight(0xff7a2a, 30, 22);
craterGlow.position.set(0, 6.5, 0); cone.add(craterGlow);
occluders.push(put(cone, 27, 332, 0, 0.5));
const craterTop = cone.position.clone().add(cone.position.clone().normalize().multiplyScalar(6.4));
// parasitic cinder cone with its own faint glow
{
  const cin = new THREE.Group();
  cin.add(mesh(new THREE.CylinderGeometry(0.7, 1.6, 2.2, 8), darkRock, 0, 1.1, 0));
  cin.add(mesh(new THREE.CircleGeometry(0.45, 10).rotateX(-Math.PI / 2), lavaPoolM, 0, 2.22, 0, false));
  cin.add(mesh(new THREE.TorusGeometry(0.62, 0.14, 5, 10).rotateX(Math.PI / 2), darkRock, 0, 2.15, 0, false));
  for (let i = 0; i < 3; i++)
    cin.add(mesh(new THREE.DodecahedronGeometry(rand(0.2, 0.35), 0), darkRock,
      rand(-1, 1), 0.2, rand(-1, 1), false));
  put(cin, 22.5, 336, 0, 1.1);
}
// smoke column (drifts downwind) + crater flicker + rising embers
const smokeM = new THREE.MeshBasicMaterial({ color: 0x8a8f96, transparent: true, opacity: 0.55 });
const puffs = [];
for (let i = 0; i < 8; i++) {
  const p = mesh(new THREE.DodecahedronGeometry(rand(0.7, 1.2), 0), smokeM, rand(-1, 1), 0, rand(-1, 1), false);
  cone.add(p);
  puffs.push({ m: p, off: i * 1.3, bx: p.position.x, bz: p.position.z });
}
let emberT = 2;
tickers.push((t, dt) => {
  for (const p of puffs) {
    const k = ((t * 0.9 + p.off) % 9) / 9;
    p.m.position.y = 6.2 + k * 7;
    p.m.position.x = p.bx + Math.sin(t * 0.6 + p.off) * (0.5 + k * 1.6); // wind drift grows aloft
    p.m.position.z = p.bz + Math.cos(t * 0.5 + p.off) * (0.5 + k * 1.2);
    p.m.scale.setScalar(0.7 + k * 1.8);
  }
  craterGlow.intensity = 28 + Math.sin(t * 7) * 4 + Math.sin(t * 13) * 2; // breathing glow
  lavaMats.forEach((e, i) => { e.m.emissiveIntensity = e.base + Math.sin(t * 3 + i * 1.7) * 0.3; });
  emberT -= dt;
  if (emberT <= 0) {
    emberT = 0.4;
    burst(Math.random() < 0.7 ? craterTop : lavaPoolTop, Math.random() < 0.5 ? 0xff7a2a : 0xffd23d, 2, 1.0);
  }
});
// gather nodes: mineable basalt clusters (rubble while regrowing) — clear of the scan tripod view
for (const [la, lo] of [[13, 324], [14, 320], [11, 318]]) {
  const rock = new THREE.Group();
  rock.add(mesh(new THREE.DodecahedronGeometry(rand(0.6, 0.9), 0), basalt, 0, 0.35, 0));
  rock.add(mesh(new THREE.ConeGeometry(0.3, rand(0.7, 1.1), 5), basalt, 0.55, 0.4, 0.2, false));
  rock.add(mesh(new THREE.ConeGeometry(0.22, rand(0.5, 0.8), 5), darkRock, -0.5, 0.3, -0.25, false));
  for (const [ex, ez] of [[0.3, 0.45], [-0.35, 0.3]]) // cooling ember dots in the cracks
    rock.add(mesh(new THREE.SphereGeometry(0.08, 6, 5), lavaVeinM, ex, 0.12, ez, false));
  put(rock, la, lo, 0.2, rand(3));
    addNode({
      type: 'stone', item: 'stone', name: 'Basalt', verb: 'Mine', icon: '🪨', color: 0x9aa0a6, chime: 240,
      lat: la, lon: lo, kind: 'GATHER', tool: 'pick', stock: 2, respawn: 75,
      onDeplete: () => rock.scale.setScalar(0.45), onRegrow: () => rock.scale.setScalar(1),
    });
  }
  // lava flow field: glowing channel with cooled crust plates, ending in a pool
  const lavaFlowG = new THREE.Group(); scene.add(lavaFlowG);
  const flowW = (la, lo) => {
    const b = latLonToVec3(la, lo, 0).normalize();
    return b.clone().multiplyScalar(R + heightFor(b) + 0.28);
  };
  const flowPts = [[24, 331], [20, 330.5], [16.5, 331], [14.5, 332.5]];
  for (let i = 0; i < flowPts.length - 1; i++) {
    const p1 = flowW(flowPts[i][0], flowPts[i][1]);
    const p2 = flowW(flowPts[i + 1][0], flowPts[i + 1][1]);
    const len = p1.distanceTo(p2) + 0.7; // overlap the joints
    const seg = mesh(new THREE.BoxGeometry(1.25, 0.18, len), lavaPoolM, 0, 0, 0, false);
    seg.position.copy(p1).lerp(p2, 0.5);
    seg.lookAt(p2);
    lavaFlowG.add(seg);
    const crust = mesh(new THREE.BoxGeometry(0.85, 0.1, len * 0.45), darkRock, 0, 0, 0, false);
    crust.position.copy(p1).lerp(p2, 0.52);
    crust.position.y += 0.12;
    crust.lookAt(p2);
    lavaFlowG.add(crust);
  }
  const poolN = latLonToVec3(14.5, 332.5, 0).normalize();
  const poolP = poolN.clone().multiplyScalar(R + heightFor(poolN) + 0.3);
  const pool = mesh(new THREE.CircleGeometry(1.3, 14), lavaPoolM, 0, 0, 0, false);
  pool.position.copy(poolP);
  pool.lookAt(poolP.clone().add(poolN));
  lavaFlowG.add(pool);
  for (let i = 0; i < 6; i++) { // dark rim boulders around the pool
    const a = (i / 6) * Math.PI * 2 + 0.3;
    const rp = poolP.clone().add(V3(Math.cos(a) * 1.6, 0, Math.sin(a) * 1.6));
    const rn = rp.clone().normalize();
    const rk = mesh(new THREE.DodecahedronGeometry(rand(0.25, 0.45), 0), darkRock, 0, 0, 0, false);
    rk.position.copy(rn).multiplyScalar(R + heightFor(rn) + 0.2);
    lavaFlowG.add(rk);
  }
  const poolLight = new THREE.PointLight(0xff7a2a, 5, 9);
  poolLight.position.copy(poolP).addScaledVector(poolN, 1);
  lavaFlowG.add(poolLight);
  const lavaPoolTop = poolP.clone();
  // cooling rocks, columnar basalt organ-pipes, glassy obsidian shards
  const nearCinderShop = (la, lo) => Math.hypot(la - CINDER_SHOP.lat, (lo - CINDER_SHOP.lon) * Math.cos(la * DEG)) < 3.4;
  for (let i = 0; i < 12; i++) {
    const glowing = i < 4;
    let la, lo;
    do { la = rand(6, 22); lo = rand(312, 348); } while (nearCinderShop(la, lo));
    put(mesh(new THREE.DodecahedronGeometry(rand(0.3, 0.8), 0),
      glowing ? lavaVeinM : darkRock, 0, 0.2, 0, false),
      la, lo, 0.1, rand(3));
  }
  {
    const cg = new THREE.Group();
    for (const [ox, oz, hh] of [[0, 0, 2.0], [0.62, 0, 1.4], [-0.62, 0, 1.6], [0.31, 0.55, 1.1], [-0.31, 0.55, 1.8], [0.31, -0.55, 1.2], [-0.31, -0.55, 0.9]])
      cg.add(mesh(new THREE.CylinderGeometry(0.3, 0.34, hh, 6), darkRock, ox, hh / 2, oz));
    put(cg, 10, 315, 0, 0.7);
  }
  const obsidianM = new THREE.MeshStandardMaterial({ color: 0x14141c, roughness: 0.3, metalness: 0.6, flatShading: true });
  for (let i = 0; i < 8; i++) {
    const sh = mesh(new THREE.ConeGeometry(0.18, rand(0.5, 1.0), 5), obsidianM, 0, 0, 0, false);
    let la, lo;
    do { la = rand(6, 22); lo = rand(312, 348); } while (nearCinderShop(la, lo));
    put(sh, la, lo, 0.25, rand(3));
    sh.rotateX(rand(-0.35, 0.35)); sh.rotateZ(rand(-0.35, 0.35)); // lean after grounding
  }
  // survey tripod viewpoint — braced legs, plumb line, glinting scope, field crate
  const tri = new THREE.Group();
  const triWood = mat(0x7a5230);
  for (let i = 0; i < 3; i++) {
    const pivot = new THREE.Group();
    pivot.rotation.y = (i / 3) * Math.PI * 2;
    const leg = mesh(new THREE.CylinderGeometry(0.09, 0.07, 2.0, 6), triWood, 0, 0, 0);
    leg.position.set(0.55, 0.85, 0);
    leg.rotation.z = 0.5; // splayed stance
    pivot.add(leg);
    tri.add(pivot);
  }
  for (let i = 0; i < 3; i++) { // spreader bars between legs
    const a = (i / 3) * Math.PI * 2 + Math.PI / 3;
    const bar = mesh(new THREE.BoxGeometry(1.0, 0.06, 0.06), triWood, Math.cos(a) * 0.62, 0.55, Math.sin(a) * 0.62, false);
    bar.rotation.y = -a + Math.PI / 2;
    tri.add(bar);
  }
  tri.add(mesh(new THREE.CylinderGeometry(0.3, 0.3, 0.14, 8), triWood, 0, 1.8, 0)); // head platform
  tri.add(mesh(new THREE.BoxGeometry(0.5, 0.35, 0.5), mat(0x33414e), 0, 2.0, 0));
  const scope = mesh(new THREE.CylinderGeometry(0.12, 0.16, 0.9, 7), mat(0xe8c33d, { metalness: 0.4, roughness: 0.4 }), 0, 2.32, 0);
  scope.rotation.x = -0.9; tri.add(scope);
  tri.add(mesh(new THREE.CircleGeometry(0.09, 8),
    mat(0xbfe9ff, { emissive: 0x7ec8ff, emissiveIntensity: 1.2 }), 0, 2.5, 0.28, false)); // lens glint
  tri.add(mesh(new THREE.CylinderGeometry(0.015, 0.015, 0.9, 4), mat(0x3a3330), 0, 1.3, 0, false)); // plumb line
  const bob = mesh(new THREE.ConeGeometry(0.07, 0.18, 6), mat(0xe8c33d, { metalness: 0.5, roughness: 0.4 }), 0, 0.82, 0, false);
  tri.add(bob);
  tri.add(mesh(new THREE.BoxGeometry(0.55, 0.55, 0.55), mat(0x9a6b42), 1.1, 0.28, 0.4, false)); // field crate
  put(tri, 8, 328, 0, -0.6);
  tickers.push((t) => { bob.rotation.z = Math.sin(t * 1.7) * 0.12; }); // plumb sway
  // ridge-tent camp: poled canvas, guy ropes, bedroll, crate
  {
    const camp = new THREE.Group();
    const canvasM = mat(0xd9c9a8);
    for (const s of [-1, 1]) {
      const sheet = mesh(new THREE.BoxGeometry(1.9, 0.08, 2.2), canvasM, 0, 0, 0);
      sheet.position.set(s * 0.48, 0.75, 0);
      sheet.rotation.z = s * -0.62;
      camp.add(sheet);
    }
    camp.add(mesh(new THREE.BoxGeometry(0.5, 1.5, 1.9), mat(0x2a2320), 0, 0.4, -0.15, false)); // dark interior
    for (const [px, pz] of [[0, 1.05], [0, -1.05]])
      camp.add(mesh(new THREE.CylinderGeometry(0.06, 0.07, 1.6, 6), triWood, px, 0.8, pz, false)); // ridge poles
    const ropeGeo = new THREE.CylinderGeometry(0.02, 0.02, 1.35, 4).rotateX(Math.PI / 2);
    for (const [rx, rz] of [[-1.5, 1.2], [1.5, 1.2], [-1.5, -1.2], [1.5, -1.2]]) { // guy ropes + stakes
      const rope = mesh(ropeGeo, mat(0x3a3330), (rx * 0.55 + rx) / 2, (1.15 + 0.15) / 2, (rz * 0.55 + rz) / 2, false);
      rope.lookAt(rx, 0.15, rz);
      camp.add(rope);
      camp.add(mesh(new THREE.BoxGeometry(0.1, 0.3, 0.1), triWood, rx, 0.15, rz, false));
    }
    const roll = mesh(new THREE.CylinderGeometry(0.16, 0.16, 0.9, 7), mat(0x2e8b8b), 1.6, 0.16, 0.3, false);
    roll.rotation.z = Math.PI / 2; camp.add(roll); // bedroll
    camp.add(mesh(new THREE.BoxGeometry(0.5, 0.5, 0.5), mat(0x9a6b42), -1.5, 0.25, -0.6, false)); // supply crate
    put(camp, 6, 320, 0, 0.9);
  }
  // Cinder's blacksmith shop: an open basalt forge at the volcano's foot.
  // The first axe is traded here for wild fruit, so the shop is a landmark
  // rather than scenery: glowing hearth, anvil, tool rack and painted sign.
  {
    const shop = new THREE.Group();
    const smithWood = furM('smith-wood', 0x7a5230, ['#5e3c20', '#96683e', '#6d4728'], { pattern: 'wood', n: 90, roughness: 0.86 });
    const smithWoodDark = smat(0x4f321c, { roughness: 0.9 });
    const steel = smat(0x5f6670, { metalness: 0.62, roughness: 0.42 });
    const soot = smat(0x2c2826, { roughness: 0.9 });
    // stone plinth + back and side walls
    shop.add(mesh(new THREE.BoxGeometry(3.8, 0.28, 3.2), basalt, 0, 0.14, 0));
    shop.add(mesh(new THREE.BoxGeometry(3.5, 1.95, 0.38), basalt, 0, 1.2, -1.32));
    for (const sx of [-1, 1]) shop.add(mesh(new THREE.BoxGeometry(0.38, 1.95, 2.8), darkRock, sx * 1.56, 1.2, -0.05));
    // corner posts and roof beams
    for (const sx of [-1, 1]) for (const sz of [-1, 1])
      shop.add(mesh(new THREE.CylinderGeometry(0.11, 0.14, 2.3, 6), smithWood, sx * 1.62, 1.15, sz * 1.28));
    shop.add(mesh(new THREE.BoxGeometry(4.15, 0.18, 3.5), smithWoodDark, 0, 2.36, 0));
    for (const s of [-1, 1]) {
      const roof = mesh(new THREE.BoxGeometry(4.5, 0.16, 2.05), smat(0x3e4a4c, { roughness: 0.86 }), 0, 2.78, s * 0.83);
      roof.rotation.x = s * 0.55;
      shop.add(roof);
    }
    shop.add(mesh(new THREE.BoxGeometry(4.55, 0.16, 0.2), smithWoodDark, 0, 3.32, 0)); // ridge
    // chimney
    shop.add(mesh(new THREE.CylinderGeometry(0.38, 0.48, 3.6, 8), furM('smith-chimney', 0x6d6158, ['#544a43', '#84776c'], { pattern: 'stone', n: 70 }), -1.15, 1.8, -1.02));
    shop.add(mesh(new THREE.BoxGeometry(1.15, 0.22, 1.1), soot, -1.15, 3.64, -1.02, false));
    // forge hearth with living coals
    shop.add(mesh(new THREE.BoxGeometry(1.55, 0.72, 1.05), basalt, -0.86, 0.64, -0.55));
    const coals = mesh(new THREE.BoxGeometry(1.15, 0.14, 0.72), lavaVeinM, -0.86, 1.04, -0.55, false);
    shop.add(coals);
    for (let i = 0; i < 5; i++)
      shop.add(mesh(new THREE.SphereGeometry(0.07 + rand(0.03), 6, 5), lavaCoreM,
        -0.86 + rand(-0.45, 0.45), 1.12, -0.55 + rand(-0.28, 0.28), false));
    shop.add(mesh(new THREE.CylinderGeometry(0.82, 0.62, 0.24, 8), darkRock, -0.86, 2.4, -0.55, false)); // hood
    shop.add(mesh(new THREE.CylinderGeometry(0.26, 0.32, 0.72, 7), darkRock, -0.86, 2.07, -0.55, false)); // flue
    const forgeLight = new THREE.PointLight(0xff7a2a, 7.5, 11);
    forgeLight.position.set(-0.86, 1.35, -0.35);
    shop.add(forgeLight);
    tickers.push((t) => { forgeLight.intensity = 6.4 + Math.sin(t * 9) * 1.4 + Math.sin(t * 17.3) * 0.7; });
    // anvil, quench barrel, workbench and tool rack
    const anvil = new THREE.Group(); anvil.position.set(0.82, 0.42, 0.12); shop.add(anvil);
    anvil.add(mesh(new THREE.CylinderGeometry(0.23, 0.3, 0.48, 8), soot, 0, 0.06, 0, false));
    anvil.add(mesh(new THREE.BoxGeometry(0.92, 0.24, 0.38), steel, 0, 0.36, 0, false));
    const horn = mesh(new THREE.ConeGeometry(0.17, 0.42, 6), steel, 0.6, 0.4, 0, false);
    horn.rotation.z = -Math.PI / 2;
    anvil.add(horn);
    const quench = mesh(new THREE.CylinderGeometry(0.34, 0.4, 0.62, 9), smithWoodDark, 1.45, 0.45, 1.12);
    shop.add(quench);
    shop.add(mesh(new THREE.CylinderGeometry(0.3, 0.3, 0.04, 9).rotateX(Math.PI / 2), smat(0x1f6278, { roughness: 0.2 }), 1.45, 0.52, 0.93, false));
    shop.add(mesh(new THREE.BoxGeometry(1.5, 0.14, 0.7), smithWood, 1.0, 1.02, -1.1, false));
    for (const sx of [-0.55, 0.55]) shop.add(mesh(new THREE.BoxGeometry(0.1, 0.9, 0.1), smithWoodDark, 1.0 + sx, 0.55, -1.1, false));
    const rack = new THREE.Group(); rack.position.set(1.15, 0.35, 1.15); shop.add(rack);
    for (const sx of [-0.55, 0.55]) rack.add(mesh(new THREE.CylinderGeometry(0.055, 0.065, 1.8, 5), smithWood, sx, 0.9, 0));
    rack.add(mesh(new THREE.BoxGeometry(1.25, 0.08, 0.09), smithWood, 0, 1.6, 0, false));
    for (let i = 0; i < 3; i++) {
      const hx = -0.36 + i * 0.36;
      rack.add(mesh(new THREE.CylinderGeometry(0.035, 0.045, 0.82, 5), smithWood, hx, 1.18, 0.03, false));
      rack.add(mesh(new THREE.BoxGeometry(0.24, 0.16, 0.05), steel, hx + 0.1, 1.48, 0.03, false));
    }
    // painted sign over the open front
    const cv = document.createElement('canvas'); cv.width = 512; cv.height = 220;
    const cx = cv.getContext('2d');
    cx.fillStyle = '#4f321c'; cx.fillRect(0, 0, 512, 220);
    cx.strokeStyle = '#2a1a0d'; cx.lineWidth = 16; cx.strokeRect(8, 8, 496, 204);
    cx.fillStyle = '#ffd97a'; cx.font = 'bold 54px Georgia, serif'; cx.textAlign = 'center'; cx.textBaseline = 'middle';
    cx.fillText("CINDER'S FORGE", 256, 82);
    cx.fillStyle = '#f3e9dc'; cx.font = 'bold 30px Inter, sans-serif';
    cx.fillText('HAND AXES  ·  FRUIT TRADE', 256, 154);
    const signTex = new THREE.CanvasTexture(cv);
    signTex.colorSpace = THREE.SRGBColorSpace;
    shop.add(mesh(new THREE.BoxGeometry(2.65, 1.15, 0.12), new THREE.MeshStandardMaterial({ map: signTex, roughness: 0.9 }), 0, 2.95, 1.55, false));
    shop.add(mesh(new THREE.BoxGeometry(2.85, 0.1, 0.1), smithWoodDark, 0, 2.34, 1.58, false));
    for (const sx of [-1, 1]) shop.add(mesh(new THREE.CylinderGeometry(0.055, 0.06, 0.65, 5), smithWood, sx * 1.15, 2.68, 1.58, false));
    put(shop, CINDER_SHOP.lat, CINDER_SHOP.lon, 0.03, -0.35);
    occluders.push(shop);
  }
  // charred ember trees cling to the volcano's lower slopes
  for (const [la, lo] of [[8, 318], [17, 312], [20, 344], [9, 345], [5, 325], [15, 306]]) {
    const tree = makeEmberTree(rand(2.8, 4.2));
    put(tree, la, lo, 0, rand(3));
    addChoppableTree(tree, la, lo, 'Ember Tree', 0xd96a2f);
  }
  steppingStones([[2, 328], [5, 328], [8, 328], [11, 328], [14, 329]], 0x8a7a6a, 0.4);
}

// ---------- NORTHLIGHT: stone circle + waking aurora ----------
const aurora = { target: 0, mats: [], light: null };
{
  const g = new THREE.Group(); scene.add(g);
  const put = (obj, la, lo, h = 0.05, yaw = 0) => {
    const b = latLonToVec3(la, lo, 0);
    orientOnSphere(obj, latLonToVec3(la, lo, heightFor(b.normalize()) + h), yaw);
    g.add(obj); return obj;
  };
  // standing-stone circle
  const circle = new THREE.Group();
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2;
    circle.add(mesh(new THREE.BoxGeometry(0.7, rand(1.8, 2.4), 0.5), mat(0x8fa3b8), Math.cos(a) * 2.5, 1.0, Math.sin(a) * 2.5));
    circle.children[i].rotation.y = -a;
  }
  circle.add(mesh(new THREE.BoxGeometry(1.6, 0.4, 1.1), mat(0x6b7f96), 0, 0.2, 0));
  put(circle, 60, 140, 0, 0.4);
  // aurora curtains high above the pole (invisible until woken)
  const cv = document.createElement('canvas');
  cv.width = 256; cv.height = 64;
  const ctx = cv.getContext('2d');
  const grad = ctx.createLinearGradient(0, 0, 0, 64);
  grad.addColorStop(0, 'rgba(80,255,170,0)');
  grad.addColorStop(0.45, 'rgba(80,255,170,0.85)');
  grad.addColorStop(0.75, 'rgba(90,200,255,0.5)');
  grad.addColorStop(1, 'rgba(90,120,255,0)');
  ctx.fillStyle = grad; ctx.fillRect(0, 0, 256, 64);
  const tex = new THREE.CanvasTexture(cv);
  tex.wrapS = THREE.RepeatWrapping;
  for (let i = 0; i < 3; i++) {
    const geo = new THREE.PlaneGeometry(38, 22, 32, 1);
    const pp = geo.attributes.position;
    for (let k = 0; k < pp.count; k++) {
      const x = pp.getX(k);
      pp.setZ(k, Math.sin(x * 0.3 + i * 2) * 3);
    }
    const m = new THREE.MeshBasicMaterial({ map: tex.clone(), transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide });
    m.map.needsUpdate = true;
    const curtain = new THREE.Mesh(geo, m);
    // beyond the pole so the curtains hang over the far limb, inside the follow-camera frame
    orientOnSphere(curtain, latLonToVec3(80, 105 + i * 22, 12 + i * 2), i * 0.5);
    scene.add(curtain);
    aurora.mats.push(m);
  }
  aurora.light = new THREE.PointLight(0x50ffaa, 0, 34);
  put(aurora.light, 60, 140, 6, 0);
  tickers.push((t, dt) => {
    for (let i = 0; i < aurora.mats.length; i++) {
      const m = aurora.mats[i];
      m.opacity += (aurora.target * 0.9 - m.opacity) * Math.min(1, dt * 1.5);
      m.map.offset.x = (t * 0.02 * (1 + i * 0.3)) % 1;
    }
    aurora.light.intensity += (aurora.target * 30 - aurora.light.intensity) * Math.min(1, dt * 1.5);
  });
}

// ---------- fracture bridges (removed floating bridge props; state kept for save compatibility) ----------
const bridges = [];
function repairBridge(i) {
  const b = bridges[i];
  if (!b || b.fixed) return;
  b.fixed = true;
  toast(`✨ Landmass reconnected — ${b.label}!`);
  chime(660);
}

// ---------- clouds ----------
{
  const cm = mat(0xeef6f4, { roughness: 0.94, transparent: true, opacity: 0.9 });
  cm.userData.isPaperCloud = true;
  for (let i = 0; i < 7; i++) {
    const c = new THREE.Group();
    c.userData.noPaperOutline = true;
    for (let k = 0; k < 4; k++) {
      const s = new THREE.Mesh(new THREE.IcosahedronGeometry(rand(1.35, 2.35), 1), cm);
      s.position.set(k * 1.6 - 2.4, rand(-0.25, 0.55), rand(-0.5, 0.5));
      s.scale.set(rand(1.0, 1.35), rand(0.62, 0.88), rand(0.85, 1.15));
      s.castShadow = false; s.receiveShadow = false;
      s.userData.noPaperOutline = true;
      c.add(s);
    }
    const a = rand(Math.PI * 2), rr = R + rand(18, 28);
    c.position.set(Math.cos(a) * rr, rand(46, 72), Math.sin(a) * rr);
    scene.add(c);
    const sp = rand(0.1, 0.35);
    tickers.push((t, dt) => { c.rotation.y += dt * sp * 0.2; c.position.applyAxisAngle(UP, dt * sp * 0.05); });
  }
}

// ---------- gulls (ambient seabirds circling the reef/cove waters) ----------
{
  for (let i = 0; i < 3; i++) {
    const { g: gull, body, wl, wr } = makeBirdMesh(1, 0xf4f7fa, 0xe9eff4, ['#dde5ea', '#ffffff']);
    scene.add(gull);
    const r = R + rand(9, 13), sp = rand(0.15, 0.3) * (i % 2 ? 1 : -1), ph = rand(Math.PI * 2);
    const loC = rand(210, 290);
    const posAt = (aa) => latLonToVec3(4 + Math.cos(aa * 0.7) * 6, loC + Math.sin(aa) * 18, 0).normalize();
    const hAt = (aa) => { // travel direction as a tangent-plane unit vector
      const p0 = posAt(aa), p1 = posAt(aa + 0.06 * Math.sign(sp));
      return p1.addScaledVector(p0, -p1.dot(p0)).normalize();
    };
    tickers.push((t) => {
      const a = ph + t * sp;
      const nrm = posAt(a);
      gull.position.copy(nrm).multiplyScalar(r + Math.sin(t * 2 + ph) * 0.5);
      const h0 = hAt(a), h1 = hAt(a + 0.06 * Math.sign(sp));
      const m = new THREE.Matrix4().lookAt(V3(0, 0, 0), h0.clone().negate(), nrm);
      gull.quaternion.setFromRotationMatrix(m);
      // bank into the turn (signed turn rate about the bird's up)
      const turn = Math.atan2(new THREE.Vector3().crossVectors(h0, h1).dot(nrm), h0.dot(h1));
      gull.rotateZ(THREE.MathUtils.clamp(-turn * 4, -0.45, 0.45));
      const glide = 0.45 + 0.55 * Math.sin(t * 0.6 + ph); // long glides between flurries
      const flap = Math.sin(t * 9 + ph) * 0.75 * glide;
      wingFlap(wl, flap); wingFlap(wr, flap);
      body.position.y = Math.sin(t * 1.3 + ph) * 0.02;
    });
  }
}

// ---------- ground detail (instanced: grass, flowers, rocks, bushes, ice shards) ----------
function randomLandSpot(biomes, laMin = -18, laMax = 55, minH = 0.2) {
  for (let k = 0; k < 36; k++) {
    const la = rand(laMin, laMax), lo = rand(0, 360);
    const nrm = latLonToVec3(la, lo, 0).normalize();
    if (biomes.includes(biomeAt(nrm)) && heightFor(nrm) > minH) return [la, lo, nrm];
  }
  return [10, 40, latLonToVec3(10, 40, 0).normalize()];
}
const _dummy = new THREE.Object3D();
function scatterInstanced(geo, material, count, biomes, sMin, sMax, colors, opts = {}) {
  const m = new THREE.InstancedMesh(geo, material, count);
  m.frustumCulled = false; // instances span the planet; single bounds would cull wrongly
  m.castShadow = !!opts.shadow;
  m.receiveShadow = true;
  const col = new THREE.Color();
  const clear = opts.clear || [];
  for (let i = 0; i < count; i++) {
    let la, lo, nrm, tries = 0;
    do {
      [la, lo, nrm] = randomLandSpot(biomes, opts.latRange?.[0], opts.latRange?.[1], opts.minHeight);
      tries++;
    } while (tries < 16 && clear.some(([cla, clo, cr]) => {
      let dLon = Math.abs(lo - clo);
      if (dLon > 180) dLon = 360 - dLon;
      return Math.hypot(la - cla, dLon) < cr;
    }));
    _dummy.position.copy(nrm).multiplyScalar(R + heightFor(nrm) + (opts.lift || 0.05));
    _dummy.quaternion.setFromUnitVectors(UP, nrm);
    _dummy.rotateY(rand(Math.PI * 2));
    const s = rand(sMin, sMax);
    _dummy.scale.set(s, s * (opts.squash || 1), s);
    _dummy.updateMatrix();
    m.setMatrixAt(i, _dummy.matrix);
    col.setHex(colors[(Math.random() * colors.length) | 0]).offsetHSL(0, 0, rand(-0.03, 0.03));
    m.setColorAt(i, col);
  }
  m.instanceMatrix.needsUpdate = true;
  if (m.instanceColor) m.instanceColor.needsUpdate = true;
  scene.add(m);
  return m;
}
// Grass and flowers grow in tight, bushy clumps (one merged geometry per
// clump) instead of single stems sprinkled evenly over the whole planet.
function makeGrassBushGeometry(blades = 9) {
  const parts = [];
  for (let i = 0; i < blades; i++) {
    const h = rand(0.58, 1.12);
    const blade = new THREE.ConeGeometry(rand(0.06, 0.1), h, 3).toNonIndexed();
    blade.translate(0, h * 0.5, 0);
    blade.rotateZ(rand(0.14, 0.48));
    const a = (i / blades) * Math.PI * 2 + rand(-0.35, 0.35);
    blade.rotateY(a);
    const r = rand(0.05, 0.33);
    blade.translate(Math.cos(a) * r, rand(-0.02, 0.02), Math.sin(a) * r);
    parts.push(blade);
  }
  return mergeGeometries(parts, false);
}
function makeFlowerBushGeometry(blooms = 6) {
  const parts = [];
  for (let i = 0; i < blooms; i++) {
    const bx = rand(-0.32, 0.32), by = rand(0.16, 0.4), bz = rand(-0.32, 0.32);
    const stem = new THREE.CylinderGeometry(0.015, 0.018, by, 4).toNonIndexed();
    stem.translate(bx, by * 0.5, bz);
    parts.push(stem);
    const bud = new THREE.IcosahedronGeometry(0.042, 0);
    bud.translate(bx, by + 0.01, bz);
    parts.push(bud);
    for (let p = 0; p < 5; p++) {
      const pa = (p / 5) * Math.PI * 2;
      const petal = new THREE.ConeGeometry(0.045, 0.095, 3).toNonIndexed();
      petal.rotateX(Math.PI * 0.44);
      petal.rotateY(pa);
      petal.translate(bx + Math.sin(pa) * 0.065, by + 0.01, bz + Math.cos(pa) * 0.065);
      parts.push(petal);
    }
  }
  return mergeGeometries(parts, false);
}
// Pick a random clump centre from a custom rule, then pack many clumps around
// it so the result reads as a wild grass/flower patch rather than a lawn.
function scatterBushClumps(geo, material, clusters, perMin, perMax, colors, pick, opts = {}) {
  const capacity = clusters * perMax;
  const m = new THREE.InstancedMesh(geo, material, capacity);
  m.frustumCulled = false;
  m.castShadow = !!opts.shadow;
  m.receiveShadow = true;
  const col = new THREE.Color();
  let idx = 0;
  for (let ci = 0; ci < clusters && idx < capacity; ci++) {
    let spot = null;
    for (let k = 0; k < 60 && !spot; k++) spot = pick();
    if (!spot) continue;
    const up = spot[2].clone().normalize();
    const east = V3(-up.z, 0, up.x);
    if (east.lengthSq() < 1e-6) east.set(1, 0, 0);
    east.normalize();
    const north = new THREE.Vector3().crossVectors(up, east).normalize();
    const count = perMin + ((Math.random() * (perMax - perMin + 1)) | 0);
    for (let j = 0; j < count && idx < capacity; j++) {
      const a = rand(0, Math.PI * 2);
      const rr = Math.sqrt(Math.random()) * (opts.spread || 2.2);
      const p = up.clone().multiplyScalar(R)
        .addScaledVector(east, Math.cos(a) * rr)
        .addScaledVector(north, Math.sin(a) * rr)
        .normalize();
      const h = heightFor(p);
      if (h < (opts.minHeight ?? 0.18)) continue;
      if (opts.keepBiomes && !opts.keepBiomes.includes(biomeAt(p))) continue;
      _dummy.position.copy(p).multiplyScalar(R + h + (opts.lift ?? 0.02));
      _dummy.quaternion.setFromUnitVectors(UP, p);
      _dummy.rotateY(rand(Math.PI * 2));
      const s = rand(opts.sMin ?? 0.7, opts.sMax ?? 1.4);
      _dummy.scale.set(s, s * rand(0.85, 1.22), s);
      _dummy.updateMatrix();
      m.setMatrixAt(idx, _dummy.matrix);
      col.setHex(colors[(Math.random() * colors.length) | 0]).offsetHSL(0, rand(-0.03, 0.03), rand(-0.04, 0.04));
      m.setColorAt(idx, col);
      idx++;
    }
  }
  m.count = idx;
  m.instanceMatrix.needsUpdate = true;
  if (m.instanceColor) m.instanceColor.needsUpdate = true;
  scene.add(m);
  return m;
}
// Green land: Clover Fields, Fernwood and the grassy upper Shell Cove.
function pickGreenBushSpot() {
  for (let k = 0; k < 60; k++) {
    const la = rand(-18, 46), lo = rand(0, 360);
    const n = latLonToVec3(la, lo, 0).normalize();
    const b = biomeAt(n);
    if (b !== 'farm' && b !== 'forest' && !(b === 'cove' && la > 20)) continue;
    if (heightFor(n) > 0.2) return [la, lo, n];
  }
  return null;
}
// The Great River's curving grassy banks (follows riverCenterLon + riverHalfWidth).
function pickRiverBankSpot() {
  for (let k = 0; k < 80; k++) {
    const la = rand(-45, 39);
    const rc = riverCenterLon(la), rw = riverHalfWidth(la);
    if (rw < 0.4) continue;
    const side = Math.random() < 0.5 ? -1 : 1;
    const lo = rc + side * (rw + rand(1.1, 3.6));
    const n = latLonToVec3(la, lo, 0).normalize();
    if (biomeAt(n) === 'river') continue;
    if (heightFor(n) > 0.12) return [la, lo, n];
  }
  return null;
}
function pickSavannahBushSpot() {
  for (let k = 0; k < 70; k++) {
    const la = rand(-66, -24), lo = rand(66, 162);
    const n = latLonToVec3(la, lo, 0).normalize();
    if (biomeAt(n) === 'savannah' && heightFor(n) > 0.2) return [la, lo, n];
  }
  return null;
}
function pickMangroveBushSpot() {
  for (let k = 0; k < 70; k++) {
    const la = rand(-50, -15), lo = rand(6, 54);
    const n = latLonToVec3(la, lo, 0).normalize();
    if (biomeAt(n) === 'mangrove' && heightFor(n) > 0.1) return [la, lo, n];
  }
  return null;
}
const bushGrassMat = mat(0xffffff, { roughness: 1 });
const bushFlowerMat = mat(0xffffff, { roughness: 0.68 });
bushGrassMat.userData.noPaperOutline = true;
bushFlowerMat.userData.noPaperOutline = true;
const grassBushGeo = makeGrassBushGeometry(9);
const flowerBushGeo = makeFlowerBushGeometry(6);
// Dense mixed grass patches through the green biomes.
scatterBushClumps(grassBushGeo, bushGrassMat, 250, 5, 10,
  [0x3f8a4a, 0x4da855, 0x5cb85a, 0x2f9e5f, 0x6b9a4a], pickGreenBushSpot, { spread: 2.4 }).userData.noPaperOutline = true;
// Wildflower patches tucked into those same green meadows.
scatterBushClumps(flowerBushGeo, bushFlowerMat, 130, 3, 7,
  [0xffd94a, 0xff8fb3, 0x74c8ff, 0xc792ff, 0xfff4d2], pickGreenBushSpot, { spread: 2.8, lift: 0.03 }).userData.noPaperOutline = true;
// Thick grass bushes and flowers along the Great River's banks.
scatterBushClumps(grassBushGeo, bushGrassMat, 90, 4, 9,
  [0x3f7a4a, 0x4f9a52, 0x5b8a4a, 0x7aa85c], pickRiverBankSpot, { spread: 1.9, sMin: 0.8, sMax: 1.5 }).userData.noPaperOutline = true;
scatterBushClumps(flowerBushGeo, bushFlowerMat, 28, 2, 5,
  [0xfff4d2, 0xffd94a, 0xff8fb3, 0xc792ff], pickRiverBankSpot, { spread: 2.0, lift: 0.03 }).userData.noPaperOutline = true;
// The savannah keeps its dry golden grass, but in natural clustered tufts.
scatterBushClumps(grassBushGeo, bushGrassMat, 85, 4, 8,
  [0xb99b52, 0xc9ad63, 0xd9b25a, 0xa58548], pickSavannahBushSpot, { spread: 2.3, sMin: 0.55, sMax: 1.05 }).userData.noPaperOutline = true;
scatterBushClumps(grassBushGeo, bushGrassMat, 62, 4, 9,
  [0x3f7a4a, 0x557a4a, 0x6b8a5a, 0x4f8a54], pickMangroveBushSpot, { spread: 2.2, sMin: 0.7, sMax: 1.3 }).userData.noPaperOutline = true;
scatterInstanced(new THREE.DodecahedronGeometry(0.42, 0), mat(0xffffff, { roughness: 1 }), 90,
  ['farm', 'oasis', 'forest', 'cove', 'volcano', 'arctic'], 0.5, 1.4, [0x9aa0a6, 0x7d848c, 0xb9c2c9, 0xdce9f2, 0x5d4a38], { shadow: true, lift: 0.1, clear: [[2, 50, 3.4]] });
scatterInstanced(new THREE.IcosahedronGeometry(0.7, 1), mat(0xffffff, { roughness: 1 }), 70,
  ['farm', 'forest'], 0.7, 1.5, [0x2f9e5f, 0x3fae4e, 0x26854a], { shadow: true, squash: 0.7, lift: 0.25, clear: [[2, 50, 3.4]] });
scatterInstanced(new THREE.OctahedronGeometry(0.5, 0),
  new THREE.MeshStandardMaterial({ color: 0xffffff, flatShading: true, roughness: 0.2, emissive: 0x0b5f8a, emissiveIntensity: 0.45 }),
  46, ['arctic'], 0.6, 1.6, [0x9fe4ff, 0x5ecdf5, 0xd6f2ff], { lift: 0.35 });
// southern continents: acacia scrub and mangrove rocks
scatterInstanced(new THREE.DodecahedronGeometry(0.42, 0), mat(0xffffff, { roughness: 1 }), 34,
  ['savannah'], 0.5, 1.2, [0x9a8a7a, 0x8a7a6a, 0xb9a28a], { latRange: [-66, -24], shadow: true, lift: 0.1 });
scatterInstanced(new THREE.DodecahedronGeometry(0.38, 0), mat(0xffffff, { roughness: 1 }), 26,
  ['mangrove'], 0.5, 1.2, [0x6b5a3f, 0x7a6a4f, 0x5a4a35], { latRange: [-50, -15], minHeight: 0.1, shadow: true, lift: 0.08 });

// ---------- player: hand-built traveler with a full joint hierarchy ----------
// hips/legs → knees → ankles, torso → chest → shoulders → elbows → wrists → axe.
// Origin stays at the soles so playerPos/camera maths are unchanged.
const player = new THREE.Group();
{
  const skin = smat(0xf0c39a, { roughness: 0.68 }), skinDark = smat(0xdfae86, { roughness: 0.72 });
  const coat = smat(0x2a4675, { roughness: 0.82 }), coatDark = smat(0x1a2c4e, { roughness: 0.86 }), coatLight = smat(0x3a5d92, { roughness: 0.78 });
  const fur = smat(0xeadfc8, { roughness: 0.96 });
  const pants = smat(0x20314f, { roughness: 0.86 }), leather = smat(0x142033, { roughness: 0.52 }), leatherL = smat(0x31456a, { roughness: 0.58 });
  const scarfM = smat(0xffd76a, { emissive: 0xff9f2e, emissiveIntensity: 1.15, roughness: 0.5 });
  const scarfDark = smat(0xe8a93a, { emissive: 0x9a5a00, emissiveIntensity: 0.9, roughness: 0.55 });
  const packM = smat(0x223a60, { roughness: 0.76 }), packDark = smat(0x13223b, { roughness: 0.8 }), bedM = smat(0xe8d9a8, { roughness: 0.9 });
  const gold = smat(0xe8c33d, { metalness: 0.7, roughness: 0.26 });
  const steel = smat(0xc8d2da, { metalness: 0.78, roughness: 0.24 });
  const steelDark = smat(0x6b747e, { metalness: 0.65, roughness: 0.38 });
  const handleM = furM('axe-wood', 0x7c5330, ['#5e3c20', '#96683e', '#6d4728'], { pattern: 'wood', n: 80, roughness: 0.84 });
  const wrapM = smat(0x3a281d, { roughness: 0.72 });
  const hairM = smat(0x1a2438, { roughness: 0.62 }), hairShine = smat(0x33476d, { roughness: 0.45 });
  const eyeW = smat(0xfdfbf5, { roughness: 0.15 }), irisM = smat(0x4fa8ff, { emissive: 0x0b4b8a, emissiveIntensity: 0.38, roughness: 0.12 }), pupilM = smat(0x0c1524, { roughness: 0.08 });
  const mouthM = smat(0x8a4a42, { roughness: 0.6 }), blushM = smat(0xef9a8a, { roughness: 0.78 });
  const capM = smat(0x1b2b4a, { roughness: 0.82 }), capDark = smat(0x101a30, { roughness: 0.85 });
  const starGold = new THREE.MeshStandardMaterial({ color: 0xffe9a3, emissive: 0xffb03a, emissiveIntensity: 1.8, metalness: 0.65, roughness: 0.22, flatShading: false });
  const starGlass = new THREE.MeshStandardMaterial({ color: 0xfff3c4, emissive: 0xffc75a, emissiveIntensity: 0.85, transparent: true, opacity: 0.24, roughness: 0.1, metalness: 0.1, flatShading: false, depthWrite: false });

  // ---- legs: tapered thigh, knee joint, shin, ankle, layered boot ----
  for (const s of [-1, 1]) {
    const hip = new THREE.Group();
    hip.position.set(s * 0.16, 1.02, 0);
    hip.add(mesh(new THREE.CylinderGeometry(0.135, 0.115, 0.44, 10), pants, 0, -0.23, 0));
    hip.add(mesh(new THREE.SphereGeometry(0.115, 10, 8), pants, 0, -0.46, 0, false)); // knee cap
    const knee = new THREE.Group();
    knee.position.y = -0.46;
    hip.add(knee);
    knee.add(mesh(new THREE.CylinderGeometry(0.10, 0.085, 0.40, 9), pants, 0, -0.21, 0));
    knee.add(mesh(new THREE.SphereGeometry(0.095, 9, 7), pants, 0, -0.05, 0.02, false)); // calf
    const ankle = new THREE.Group();
    ankle.position.y = -0.42;
    knee.add(ankle);
    ankle.add(mesh(new THREE.CylinderGeometry(0.13, 0.14, 0.14, 9), leather, 0, 0.02, 0));
    ankle.add(mesh(new THREE.BoxGeometry(0.21, 0.15, 0.30), leather, 0, -0.055, 0.03));
    ankle.add(mesh(new THREE.BoxGeometry(0.19, 0.09, 0.18), leatherL, 0, -0.07, 0.21)); // toe
    ankle.add(mesh(new THREE.BoxGeometry(0.22, 0.05, 0.36), leatherL, 0, -0.125, 0.06)); // sole
    ankle.add(mesh(new THREE.BoxGeometry(0.21, 0.04, 0.10), wrapM, 0, -0.14, -0.07)); // heel
    ankle.add(mesh(new THREE.BoxGeometry(0.05, 0.02, 0.05), gold, s * 0.07, -0.02, 0.11, false)); // eyelet
    player.add(hip);
    player.userData[s < 0 ? 'legL' : 'legR'] = hip;
    player.userData[s < 0 ? 'kneeL' : 'kneeR'] = knee;
    player.userData[s < 0 ? 'ankleL' : 'ankleR'] = ankle;
  }
  // pelvis wrap (stays with the hips; torso pivots above it)
  player.add(mesh(new THREE.CylinderGeometry(0.33, 0.35, 0.20, 10), pants, 0, 1.02, 0));
  // jacket ends at the belt; trousers stay visible below it
  player.add(mesh(new THREE.CylinderGeometry(0.355, 0.355, 0.06, 12), leather, 0, 1.13, 0));

  // ---- torso: pivots at the waist so the upper body can coil and lean ----
  const torso = new THREE.Group();
  torso.position.y = 1.02;
  player.add(torso);
  player.userData.torso = torso;
  // tapered jacket: broad chest, pinched waist, straight hem over the trousers
  torso.add(mesh(new THREE.CylinderGeometry(0.30, 0.325, 0.52, 12), coat, 0, 0.42, 0));
  torso.add(mesh(new THREE.CylinderGeometry(0.365, 0.365, 0.10, 12), leather, 0, 0.22, 0)); // belt
  torso.add(mesh(new THREE.BoxGeometry(0.14, 0.10, 0.05), gold, 0, 0.22, 0.35)); // buckle
  torso.add(mesh(new THREE.BoxGeometry(0.14, 0.15, 0.10), leatherL, 0.24, 0.15, 0.25)); // pouch
  torso.add(mesh(new THREE.BoxGeometry(0.12, 0.13, 0.09), leatherL, -0.25, 0.16, 0.21)); // pouch
  // overcoat lapels + collar in a darker tone breaks up the yellow mass
  for (const s of [-1, 1]) {
    const lapel = mesh(new THREE.BoxGeometry(0.10, 0.34, 0.03), coatDark, s * 0.12, 0.44, 0.305, false);
    lapel.rotation.z = s * 0.18;
    torso.add(lapel);
  }
  torso.add(mesh(new THREE.BoxGeometry(0.20, 0.05, 0.03), coatDark, 0, 0.27, 0.315, false)); // hem stitch
  torso.add(mesh(new THREE.BoxGeometry(0.05, 0.28, 0.02), coatDark, 0.02, 0.42, 0.312, false)); // centre seam
  for (let i = 0; i < 2; i++)
    torso.add(mesh(new THREE.SphereGeometry(0.024, 6, 5), gold, 0.02, 0.34 + i * 0.12, 0.325, false));
  torso.add(mesh(new THREE.CylinderGeometry(0.26, 0.30, 0.10, 12), coatDark, 0, 0.685, 0)); // collar
  const chest = new THREE.Group();
  torso.add(chest);
  player.userData.chest = chest;

  // ---- arms: shoulder → elbow → wrist, both jointed; axe in the right hand ----
  for (const s of [-1, 1]) {
    const arm = new THREE.Group();
    arm.position.set(s * 0.355, 0.56, 0);
    arm.rotation.z = s * 0.12;
    arm.userData.baseZ = s * 0.12;
    arm.add(mesh(new THREE.SphereGeometry(0.135, 10, 8), coat, 0, 0, 0, false)); // shoulder
    arm.add(mesh(new THREE.CylinderGeometry(0.095, 0.085, 0.32, 9), coat, 0, -0.16, 0));
    const elbow = new THREE.Group();
    elbow.position.y = -0.32;
    arm.add(elbow);
    elbow.add(mesh(new THREE.CylinderGeometry(0.082, 0.075, 0.27, 9), coat, 0, -0.135, 0));
    elbow.add(mesh(new THREE.TorusGeometry(0.082, 0.028, 5, 10).rotateX(Math.PI / 2), fur, 0, -0.03, 0, false)); // cuff
    elbow.add(mesh(new THREE.SphereGeometry(0.078, 8, 6), fur, 0, -0.28, 0, false)); // fur cuff
    const wrist = new THREE.Group();
    wrist.position.y = -0.28;
    elbow.add(wrist);
    wrist.add(mesh(new THREE.SphereGeometry(0.10, 9, 7), skin, 0, -0.02, 0.01));
    wrist.add(mesh(new THREE.BoxGeometry(0.11, 0.11, 0.14), skin, 0, -0.075, 0.045));
    wrist.add(mesh(new THREE.SphereGeometry(0.036, 6, 5), skin, s * 0.06, -0.03, 0.075, false));
    if (s > 0) {
      // trusty axe: carved ergonomic ash handle, leather grip wrap, beveled forged steel blade
      const axe = new THREE.Group();
      axe.position.set(0.03, -0.08, 0.06);
      axe.rotation.x = 0.18;
      wrist.add(axe);
      axe.add(mesh(new THREE.CylinderGeometry(0.03, 0.042, 0.82, 10), handleM, 0, -0.40, 0));
      axe.add(mesh(new THREE.CylinderGeometry(0.046, 0.046, 0.18, 10), wrapM, 0, -0.16, 0));
      axe.add(mesh(new THREE.TorusGeometry(0.044, 0.012, 6, 12).rotateX(Math.PI / 2), gold, 0, -0.25, 0, false));
      axe.add(mesh(new THREE.CylinderGeometry(0.048, 0.043, 0.05, 10), gold, 0, -0.81, 0));
      const sh = new THREE.Shape();
      sh.moveTo(-0.05, -0.10); sh.quadraticCurveTo(0.09, -0.145, 0.26, -0.07);
      sh.quadraticCurveTo(0.33, 0.04, 0.22, 0.16); sh.quadraticCurveTo(0.07, 0.13, -0.05, 0.04); sh.closePath();
      const headGeo = new THREE.ExtrudeGeometry(sh, { depth: 0.055, bevelEnabled: true, bevelThickness: 0.018, bevelSize: 0.012, bevelSegments: 2 });
      headGeo.translate(0, 0, -0.0275);
      headGeo.rotateY(-Math.PI / 2);
      headGeo.computeVertexNormals();
      const axeHead = mesh(headGeo, steel, 0, -0.75, 0);
      axe.add(axeHead);
      axe.add(mesh(new THREE.BoxGeometry(0.09, 0.155, 0.095), steelDark, 0, -0.74, -0.05, false));
      axe.add(mesh(new THREE.TorusGeometry(0.048, 0.01, 6, 12).rotateX(Math.PI / 2), gold, 0, -0.62, 0, false));
      player.userData.axe = axe;
      player.userData.wristR = wrist;
    } else {
      player.userData.wristL = wrist;
    }
    torso.add(arm);
    player.userData[s < 0 ? 'armL' : 'armR'] = arm;
    player.userData[s < 0 ? 'elbowL' : 'elbowR'] = elbow;
  }

  // ---- scarf: collar + three springy tail segments ----
  const scarfRoot = new THREE.Group();
  scarfRoot.position.set(0, 0.66, 0.02);
  torso.add(scarfRoot);
  const collarS = mesh(new THREE.TorusGeometry(0.225, 0.055, 6, 12), scarfM, 0, 0.02, 0, false);
  collarS.rotation.x = Math.PI / 2;
  scarfRoot.add(collarS);
  scarfRoot.add(mesh(new THREE.SphereGeometry(0.075, 7, 6), scarfDark, 0.10, -0.02, 0.19, false)); // knot
  const frontTail = mesh(new THREE.BoxGeometry(0.14, 0.40, 0.035), scarfM, 0.13, -0.22, 0.305, false);
  frontTail.rotation.z = 0.18;
  scarfRoot.add(frontTail);
  for (let i = -1; i <= 1; i++)
    scarfRoot.add(mesh(new THREE.BoxGeometry(0.03, 0.08, 0.03), scarfDark, 0.13 + i * 0.045, -0.44, 0.305, false));
  const sc1 = new THREE.Group(); sc1.position.set(0.09, -0.02, -0.15); sc1.rotation.x = 0.25; scarfRoot.add(sc1);
  sc1.add(mesh(new THREE.BoxGeometry(0.16, 0.30, 0.05), scarfM, 0, -0.15, 0, false));
  const sc2 = new THREE.Group(); sc2.position.set(0, -0.30, 0.015); sc2.rotation.x = 0.12; sc1.add(sc2);
  sc2.add(mesh(new THREE.BoxGeometry(0.14, 0.24, 0.045), scarfDark, 0, -0.12, 0, false));
  const sc3 = new THREE.Group(); sc3.position.set(0, -0.24, 0.01); sc2.add(sc3);
  sc3.add(mesh(new THREE.BoxGeometry(0.12, 0.18, 0.04), scarfM, 0, -0.09, 0, false));
  for (let i = -1; i <= 1; i++)
    sc3.add(mesh(new THREE.BoxGeometry(0.028, 0.07, 0.03), scarfDark, i * 0.035, -0.21, 0, false));
  player.userData.scarf = [sc1, sc2, sc3];

  // ---- neck + head: shaped skull, ears, eyes with highlights, brows, nose, mouth, cap ----
  const neck = new THREE.Group();
  neck.position.set(0, 0.64, 0);
  torso.add(neck);
  neck.add(mesh(new THREE.CylinderGeometry(0.09, 0.105, 0.14, 9), skin, 0, 0.05, 0));
  const head = new THREE.Group();
  head.position.y = 0.14;
  head.scale.setScalar(0.80); // ~6-head proportions: less toy, more traveler
  neck.add(head);
  player.userData.head = head;
  head.add(mesh(new THREE.SphereGeometry(0.245, 12, 10), skin, 0, 0.16, 0));
  head.add(mesh(new THREE.SphereGeometry(0.185, 10, 8), skin, 0, 0.06, 0.035)); // jaw
  const face = { eyes: [], glints: [], brows: [], mouth: null };
  for (const s of [-1, 1]) {
    head.add(mesh(new THREE.SphereGeometry(0.055, 8, 6), skinDark, s * 0.235, 0.16, 0, false)); // ears
    const eyeG = new THREE.Group();
    eyeG.position.set(s * 0.095, 0.19, 0.222);
    const iris = mesh(new THREE.SphereGeometry(0.045, 8, 6), irisM, 0, 0, 0, false);
    iris.scale.set(1, 1.15, 0.5);
    eyeG.add(iris);
    const pupil = mesh(new THREE.SphereGeometry(0.027, 7, 6), pupilM, 0, 0, 0.026, false);
    pupil.scale.set(1, 1.18, 0.45);
    eyeG.add(pupil);
    const glint = mesh(new THREE.SphereGeometry(0.012, 6, 5), eyeW, -0.014, 0.018, 0.048, false);
    eyeG.add(glint);
    head.add(eyeG);
    face.eyes.push(eyeG);
    face.glints.push(glint);
    const brow = mesh(new THREE.BoxGeometry(0.085, 0.022, 0.02), hairM, s * 0.095, 0.262, 0.225, false);
    brow.rotation.z = s * -0.14;
    brow.userData.baseZ = brow.rotation.z;
    brow.userData.noMerge = true; // expression rig
    head.add(brow);
    face.brows.push(brow);
    head.add(mesh(new THREE.SphereGeometry(0.036, 6, 5), blushM, s * 0.155, 0.055, 0.195, false));
    for (let i = 0; i < 3; i++)
      head.add(mesh(new THREE.SphereGeometry(0.008, 5, 4), skinDark, s * (0.115 + i * 0.022), 0.095 - i * 0.012, 0.228, false)); // freckles
  }
  head.add(mesh(new THREE.SphereGeometry(0.045, 8, 6), skinDark, 0, 0.135, 0.245, false)); // nose
  const mouthG = new THREE.Group();
  mouthG.position.set(0, 0.05, 0.232);
  mouthG.add(mesh(new THREE.BoxGeometry(0.075, 0.012, 0.02), mouthM, 0, 0, 0, false));
  mouthG.add(mesh(new THREE.BoxGeometry(0.022, 0.03, 0.02), mouthM, -0.05, 0.008, -0.005, false));
  head.add(mouthG);
  face.mouth = mouthG;
  head.userData.face = face;
  // hair fringe under the cap
  for (let i = -2; i <= 2; i++) {
    const tuff = mesh(new THREE.ConeGeometry(0.045, 0.12, 5), hairM, i * 0.075, 0.315, 0.17 + Math.abs(i) * 0.012, false);
    tuff.rotation.x = 2.6;
    head.add(tuff);
  }
  // Nova's tousled night-blue hair and star clip
  const hairCap = mesh(new THREE.SphereGeometry(0.258, 14, 10, 0, Math.PI * 2, 0, Math.PI * 0.42), hairM, 0, 0.23, 0, false);
  hairCap.scale.set(1.04, 0.94, 1.04);
  head.add(hairCap);
  for (const [hx, hy, hz, hrx, hrz] of [
    [-0.19, 0.30, 0.08, 0.35, -0.55], [0.19, 0.31, 0.05, 0.2, 0.5],
    [-0.12, 0.34, -0.08, -0.4, -0.25], [0.10, 0.35, -0.10, -0.5, 0.2],
    [-0.22, 0.23, -0.02, 0.1, -0.9], [0.22, 0.24, 0.02, 0.1, 0.9],
  ]) {
    const tuff = mesh(new THREE.ConeGeometry(0.055, 0.16, 5), hairM, 0, 0, 0, false);
    // (position set below so the tuple stays readable)
    tuff.position.set(hx, hy, hz);
    tuff.rotation.set(hrx, 0, hrz);
    head.add(tuff);
  }
  for (const [hx, hz, hrz] of [[-0.07, 0.16, 0.18], [0.07, 0.18, -0.18]]) {
    const shine = mesh(new THREE.ConeGeometry(0.038, 0.14, 5), hairShine, hx, 0.35, hz, false);
    shine.rotation.set(2.4, 0, hrz);
    head.add(shine);
  }
  for (const [hx, hy, hz, hrx, hrz] of [
    [-0.16, 0.38, 0.02, 0.5, -0.55], [0.15, 0.39, -0.01, 0.4, 0.55],
    [0.00, 0.42, 0.03, 0.2, 0.05], [-0.07, 0.37, -0.13, -0.35, -0.2],
  ]) {
    const spike = mesh(new THREE.ConeGeometry(0.055, 0.18, 5), hairM, 0, 0, 0, false);
    spike.position.set(hx, hy, hz);
    spike.rotation.set(hrx, 0, hrz);
    head.add(spike);
  }
  const starClip = new THREE.Mesh(starShapeGeometry(0.085, 0.036, 0.02), starGold);
  starClip.position.set(0.175, 0.305, 0.235);
  starClip.rotation.set(-0.08, -0.25, -0.16);
  head.add(starClip);
  player.userData.starClip = starClip;
  // stitched cap + brim + feather
  const cap = mesh(new THREE.SphereGeometry(0.25, 12, 8, 0, Math.PI * 2, 0, Math.PI * 0.52), capM, 0, 0.26, 0, false);
  head.add(cap);
  head.add(mesh(new THREE.CylinderGeometry(0.248, 0.254, 0.055, 12), capDark, 0, 0.265, 0, false));
  const brim = mesh(new THREE.BoxGeometry(0.28, 0.028, 0.13), capDark, 0, 0.258, 0.23, false);
  brim.rotation.x = -0.12;
  head.add(brim);
  const feather = mesh(new THREE.ConeGeometry(0.03, 0.22, 5), mat(0xf3e9dc), 0.15, 0.36, -0.08, false);
  feather.rotation.z = -0.5;
  head.add(feather);
  player.userData.capParts = [cap, brim, feather];
  for (const p of player.userData.capParts) {
    p.userData.noMerge = true;
    head.remove(p); // Nova wears hair, not the old expedition cap
  }

  // ---- backpack: frame, pockets, bedroll, canteen ----
  const pack = new THREE.Group();
  pack.position.set(0, 0.38, -0.37);
  torso.add(pack);
  pack.add(mesh(new THREE.BoxGeometry(0.42, 0.50, 0.24), packM, 0, 0, 0));
  pack.add(mesh(new THREE.BoxGeometry(0.44, 0.15, 0.26), packDark, 0, 0.22, 0));
  pack.add(mesh(new THREE.BoxGeometry(0.13, 0.16, 0.08), packDark, 0.27, -0.02, 0.02));
  pack.add(mesh(new THREE.BoxGeometry(0.13, 0.16, 0.08), packDark, -0.27, -0.02, 0.02));
  const roll = mesh(new THREE.CylinderGeometry(0.09, 0.09, 0.48, 8), bedM, 0, 0.34, 0, false);
  roll.rotation.z = Math.PI / 2;
  pack.add(roll);
  const canteen = mesh(new THREE.CylinderGeometry(0.06, 0.06, 0.16, 8), steelDark, 0.30, -0.20, 0.05, false);
  canteen.rotation.z = 0.2;
  pack.add(canteen);
  // Nova's hood and backpack straps
  const hood = mesh(new THREE.SphereGeometry(0.33, 12, 8, 0, Math.PI * 2, 0, Math.PI / 2), coat, 0, 0.54, -0.30, false);
  hood.scale.set(1.02, 0.28, 0.62);
  torso.add(hood);
  for (const s of [-1, 1]) {
    const strap = mesh(new THREE.BoxGeometry(0.075, 0.48, 0.035), leather, s * 0.20, 0.38, 0.275, false);
    strap.rotation.z = s * 0.06;
    torso.add(strap);
  }

  scene.add(player);

  // ---- life-journey gear layers: soft hat, satchel, goggles, rifle, elder beard ----
  const headG = player.userData.head, torsoG = player.userData.torso;
  const hatG = new THREE.Group();
  hatG.position.set(0, 0.33, 0);
  const hatBrim = mesh(new THREE.CylinderGeometry(0.40, 0.44, 0.035, 14), mat(0x8a6b3a), 0, 0, 0, false);
  hatG.add(hatBrim);
  hatG.add(mesh(new THREE.CylinderGeometry(0.20, 0.23, 0.16, 12), mat(0x9a7a42), 0, 0.09, 0, false));
  hatG.add(mesh(new THREE.TorusGeometry(0.205, 0.022, 5, 12).rotateX(Math.PI / 2), mat(0x5a3e2b), 0, 0.03, 0, false));
  head.add(hatG);
  head.remove(hatG); // Nova keeps the tousled hair silhouette; the old hat stays as legacy gear
  const satchel = new THREE.Group();
  satchel.position.set(0.34, 0.14, 0.12);
  satchel.add(mesh(new THREE.BoxGeometry(0.24, 0.26, 0.12), mat(0x6b4a2f), 0, -0.08, 0));
  satchel.add(mesh(new THREE.BoxGeometry(0.24, 0.08, 0.13), mat(0x8a6238), 0, 0.07, 0, false));
  satchel.add(mesh(new THREE.BoxGeometry(0.04, 0.55, 0.02), mat(0x4a3320), 0, 0.25, 0.05, false));
  torsoG.add(satchel);
  const goggles = new THREE.Group();
  goggles.position.set(0, 0.24, 0.22);
  for (const sx of [-1, 1]) goggles.add(mesh(new THREE.TorusGeometry(0.07, 0.022, 5, 10).rotateY(Math.PI / 2), mat(0x33414e, { metalness: 0.5 }), sx * 0.09, 0, 0, false));
  goggles.add(mesh(new THREE.BoxGeometry(0.16, 0.02, 0.02), mat(0x33414e), 0, 0, 0, false));
  head.add(goggles);
  const rifleG = new THREE.Group();
  rifleG.position.set(-0.05, 0.32, -0.46);
  rifleG.rotation.z = -0.45;
  rifleG.add(mesh(new THREE.CylinderGeometry(0.028, 0.032, 1.15, 6), mat(0x5a3e2b), 0, 0, 0, false));
  rifleG.add(mesh(new THREE.CylinderGeometry(0.02, 0.022, 0.55, 6), mat(0x8e9aa3, { metalness: 0.6 }), 0, 0.78, 0, false));
  rifleG.add(mesh(new THREE.BoxGeometry(0.07, 0.18, 0.08), mat(0x4a3320), 0, -0.25, 0.03, false));
  rifleG.add(mesh(new THREE.BoxGeometry(0.05, 0.05, 0.32), mat(0x8e9aa3), 0, 0.95, 0, false));
  torsoG.add(rifleG);
  const beard = new THREE.Group();
  beard.position.set(0, 0.02, 0.19);
  beard.add(mesh(new THREE.ConeGeometry(0.17, 0.28, 7), mat(0xd9d2c4), 0, -0.13, 0, false));
  head.add(beard);
  const greyHair = new THREE.Group();
  for (let i = -2; i <= 2; i++) {
    const tuff = mesh(new THREE.ConeGeometry(0.05, 0.14, 5), mat(0xd9d2c4), i * 0.08, 0.27, 0.12, false);
    tuff.rotation.x = 2.5;
    greyHair.add(tuff);
  }
  head.add(greyHair);
  // ---- five gear variants: bindle, apron, wedding band + lantern, bandolier, staff ----
  const bindle = new THREE.Group();
  bindle.position.set(0.30, 0.58, -0.44);
  bindle.rotation.z = -0.35;
  bindle.rotation.x = 0.15;
  bindle.scale.setScalar(0.58);
  bindle.add(mesh(new THREE.CylinderGeometry(0.022, 0.022, 1.1, 5), mat(0x263653), 0, 0, 0, false));
  bindle.add(mesh(new THREE.SphereGeometry(0.18, 7, 6), mat(0xe8c33d, { emissive: 0x8a5a00, emissiveIntensity: 0.35 }), 0.05, -0.42, 0));
  bindle.add(mesh(new THREE.TorusGeometry(0.06, 0.014, 4, 8), mat(0x101a30), 0.05, -0.24, 0, false));
  torsoG.add(bindle);
  const apron = new THREE.Group();
  apron.position.set(0, 0.12, 0.3);
  apron.add(mesh(new THREE.BoxGeometry(0.5, 0.66, 0.03), mat(0x8a6a48), 0, -0.16, 0));
  apron.add(mesh(new THREE.BoxGeometry(0.44, 0.1, 0.035), mat(0x6b4a2f), 0, 0.16, 0, false));
  apron.add(mesh(new THREE.BoxGeometry(0.16, 0.12, 0.05), mat(0x5a3e2b), 0.12, -0.05, 0.03, false)); // pocket
  torsoG.add(apron);
  const band = new THREE.Group();
  band.position.set(0.24, 0.02, 0.24);
  band.add(mesh(new THREE.TorusGeometry(0.032, 0.008, 4, 8).rotateX(Math.PI / 2), mat(0xd9b34a, { metalness: 0.7 }), 0, 0, 0, false));
  torsoG.add(band);
  const lantern = new THREE.Group();
  lantern.position.set(-0.34, -0.02, 0.22);
  lantern.add(mesh(new THREE.BoxGeometry(0.1, 0.16, 0.1), mat(0x5a3e2b), 0, 0, 0, false));
  lantern.add(mesh(new THREE.BoxGeometry(0.07, 0.09, 0.07), mat(0xffd97a, { emissive: 0xffb03a, emissiveIntensity: 1.1 }), 0, 0, 0, false));
  lantern.add(mesh(new THREE.TorusGeometry(0.04, 0.008, 4, 8), mat(0x8a8f96), 0, 0.1, 0, false));
  torsoG.add(lantern);
  const bandolier = new THREE.Group();
  bandolier.position.set(0, 0.28, 0.05);
  bandolier.rotation.z = 0.7;
  bandolier.add(mesh(new THREE.BoxGeometry(0.09, 0.78, 0.05), mat(0x5a3e2b), 0, 0, 0.26, false));
  for (let i = -2; i <= 2; i++) bandolier.add(mesh(new THREE.CylinderGeometry(0.02, 0.024, 0.09, 5), mat(0xd9b34a, { metalness: 0.5 }), i * 0.1, i * 0.13, 0.29, false));
  torsoG.add(bandolier);
  const staff = new THREE.Group();
  staff.position.set(-0.42, 0.05, 0.1);
  staff.add(mesh(new THREE.CylinderGeometry(0.028, 0.034, 1.5, 6), mat(0x6b4a2f), 0, -0.4, 0, false));
  staff.add(mesh(new THREE.SphereGeometry(0.07, 6, 5), mat(0x8e9aa3, { metalness: 0.6 }), 0, 0.36, 0, false));
  torsoG.add(staff);
  // tool-tier visuals: fishing rod, carpenter saw, mechanical drill
  const rod = new THREE.Group();
  rod.position.set(0.28, 0.5, -0.38);
  rod.rotation.z = 0.5;
  rod.add(mesh(new THREE.CylinderGeometry(0.016, 0.022, 1.25, 5), mat(0x7a5230), 0, 0, 0, false));
  torsoG.add(rod);
  const sawTool = new THREE.Group();
  sawTool.position.set(0.34, 0.02, 0.05);
  sawTool.rotation.z = -0.25;
  sawTool.add(mesh(new THREE.BoxGeometry(0.05, 0.05, 0.5), mat(0x8e9aa3, { metalness: 0.6 }), 0, 0, 0, false));
  sawTool.add(mesh(new THREE.BoxGeometry(0.06, 0.16, 0.1), mat(0x5a3e2b), 0, 0, -0.28, false));
  torsoG.add(sawTool);
  const drillTool = new THREE.Group();
  drillTool.position.set(-0.36, 0.05, 0.02);
  drillTool.add(mesh(new THREE.BoxGeometry(0.12, 0.12, 0.34), mat(0x4a5d5a), 0, 0, 0, false));
  drillTool.add(mesh(new THREE.CylinderGeometry(0.02, 0.025, 0.3, 5), mat(0x9aa0a6, { metalness: 0.7 }), 0, 0, 0.3, false));
  torsoG.add(drillTool);
  const holster = new THREE.Group();
  holster.position.set(-0.3, -0.02, 0.02);
  holster.add(mesh(new THREE.BoxGeometry(0.1, 0.22, 0.14), mat(0x4a3320), 0, 0, 0, false));
  holster.add(mesh(new THREE.BoxGeometry(0.03, 0.5, 0.03), mat(0x5a3e2b), 0.03, 0.18, 0, false));
  torsoG.add(holster);
  const heatCloak = new THREE.Group();
  heatCloak.position.set(0, 0.1, 0.02);
  const cloakM = mat(0x8a4a2a, { emissive: 0x3a1200, emissiveIntensity: 0.2 });
  heatCloak.add(mesh(new THREE.CylinderGeometry(0.46, 0.56, 0.62, 12, 1, true), cloakM, 0, 0, 0, false));
  heatCloak.add(mesh(new THREE.TorusGeometry(0.42, 0.05, 5, 12).rotateX(Math.PI / 2), mat(0xc9a227, { metalness: 0.5 }), 0, 0.3, 0, false)); // brass collar
  heatCloak.visible = false; // only shown when heat-gear is researched
  torsoG.add(heatCloak);
  player.userData.gear = {
    hatG, satchel, goggles, rifleG, beard, greyHair,
    bindle, apron, band, lantern, bandolier, staff, rod, sawTool, drillTool, holster, heatCloak,
    lodDetails: [bindle, apron, band, lantern, bandolier, staff, rod, sawTool, drillTool, holster, goggles, beard, greyHair],
  };
  player.userData.heroMats = { coat, coatDark, coatLight, capM, capDark, scarfM, fur, leather, leatherL, starGold, starGlass, pants, packM, hairM };
  player.userData.starMats = { starGold, starGlass };

  // ---- Nova's star lantern: held in the free left hand, lit only after dark ----
  {
    const wr = player.userData.wristL;
    const lantern = new THREE.Group();
    lantern.position.set(0.02, -0.10, 0.10);
    lantern.add(mesh(new THREE.TorusGeometry(0.075, 0.014, 5, 10), gold, 0, 0.04, 0, false)); // handle
    lantern.add(mesh(new THREE.ConeGeometry(0.135, 0.08, 6), gold, 0, -0.06, 0, false)); // roof
    lantern.add(mesh(new THREE.CylinderGeometry(0.085, 0.09, 0.03, 6), gold, 0, -0.105, 0, false));
    for (const sx of [-1, 1]) for (const sz of [-1, 1])
      lantern.add(mesh(new THREE.BoxGeometry(0.014, 0.28, 0.014), gold, sx * 0.075, -0.255, sz * 0.075, false));
    lantern.add(mesh(new THREE.CylinderGeometry(0.12, 0.135, 0.04, 6), gold, 0, -0.405, 0, false)); // base
    const star = new THREE.Mesh(starShapeGeometry(0.085, 0.036, 0.02), starGold);
    star.position.set(0, -0.255, 0.005);
    lantern.add(star);
    lantern.add(mesh(new THREE.BoxGeometry(0.135, 0.24, 0.135), starGlass, 0, -0.255, 0, false)); // glass
    const light = new THREE.PointLight(0xffcf6a, 0, 8.5, 2);
    light.position.set(0, -0.24, 0.02);
    lantern.add(light);
    lantern.visible = false;
    wr.add(lantern);
    player.userData.starLantern = lantern;
    player.userData.lanternLight = light;
    player.userData.lanternStar = star;
    const scarfLight = new THREE.PointLight(0xffb35a, 0, 3.2);
    scarfLight.position.set(0, 0.62, 0.14);
    player.userData.torso.add(scarfLight);
    player.userData.scarfLight = scarfLight;
  }

  // ---- build hammer: held in the right hand only while raising a structure ----
  {
    const wr = player.userData.wristR;
    const hammer = new THREE.Group();
    hammer.position.set(0.03, -0.08, 0.06);
    hammer.rotation.x = 0.22;
    hammer.add(mesh(new THREE.CylinderGeometry(0.032, 0.04, 0.52, 7), mat(0x7a5230), 0, -0.26, 0, false));
    hammer.add(mesh(new THREE.CylinderGeometry(0.043, 0.043, 0.13, 7), mat(0x5a3e2b), 0, -0.06, 0, false));
    hammer.add(mesh(new THREE.BoxGeometry(0.13, 0.15, 0.3), mat(0x9aa0a6, { metalness: 0.55, roughness: 0.38 }), 0, -0.52, 0.02, false));
    hammer.add(mesh(new THREE.BoxGeometry(0.15, 0.06, 0.12), mat(0x6b6f73, { metalness: 0.4 }), 0, -0.52, -0.13, false));
    hammer.visible = false;
    wr.add(hammer);
    player.userData.hammer = hammer;
  }

  // ---- animation: walk (knees/ankles), idle breathing, scarf lag, chop, slash ----
  const P = player.userData;
  let phase = 0, strideInit = false;
  const last = new THREE.Vector3();
  let idleT = 0;
  // Phase 0: the Blender-authored GLB replaces the procedural visuals when it
  // loads; the hand-built rig stays as the offline/fallback path.
  P.heroGlb = {
    loaded: false, failed: false, error: null, source: 'procedural',
    root: null, mixer: null, actions: {}, clips: [], bones: {},
    state: '', meshCount: 0, procedural: [], axeParent: '', lanternParent: '',
  };
  tickers.push((t, dt) => {
    if (!strideInit) {
      if (player.position.lengthSq() < 1) return;
      last.copy(player.position);
      strideInit = true;
    }
    const sp = Math.min(player.position.distanceTo(last) / Math.max(dt, 1e-4), 30);
    last.copy(player.position);
    const moving = sp > 1.0;
    const runF = THREE.MathUtils.clamp((sp - 6.5) / 4, 0, 1);
    if (moving) phase += dt * (4.0 + Math.min(sp, 12) * 0.95);
    idleT += dt;
    const s = Math.sin(phase), c = Math.cos(phase);
    const k = 1 - Math.exp(-16 * dt);
    const waterH = heightFor(playerPos.clone().normalize());
    const waterDepth = 0.12 - waterH;
    const swimmingNow = !inBoat && waterDepth > 0.38;
    const wading = !inBoat && waterDepth > 0.02 && !swimmingNow;
    wadeBlend += ((wading ? 1 : 0) - wadeBlend) * Math.min(1, 4 * dt);
    swimBlend += ((swimmingNow ? 1 : 0) - swimBlend) * Math.min(1, 5 * dt);
    if (inBoat) swimBlend = 0;
    swimPhase += dt * (moving ? 6.5 : 1.2);
    const amp = moving ? (0.50 + runF * 0.28) * (1 + 0.45 * wadeBlend) : 0;

    const cp = currentChopPose();
    const ap = currentAttackPose();
    const pose = cp.active ? cp : (ap ? { ..._idlePose, active: true, grip: 1, yaw: ap.yaw, shR: ap.shR, shL: ap.shL, elR: ap.elR, wrist: ap.wrist } : null);
    // fast pose joints follow the keyframes directly; only idle/walk is smoothed
    const kPose = pose ? 1 : k;
    const hopF = THREE.MathUtils.clamp(hopH * 2.4, 0, 1);
    const dashF = dashT > 0 ? 1 : 0;
    // Nova's lantern: night only, stowed whenever a tool, ranged weapon or action pose is active.
    huntVisualT = Math.max(0, huntVisualT - dt);
    const hunting = huntVisualT > 0;
    const rangedMode = hunting || !!(WeaponState.mode === 'ranged' && Loadout.ranged && WEAPONS[Loadout.ranged]);
    const lanternLit = (lampHeld || isNight()) && !cp.active && !ap && !heroBuildHold && !rangedMode && !swimmingNow && !inBoat && !playerDead && fishStage === 0;
    if (P.starLantern) {
      P.starLantern.visible = lanternLit;
      P.starLantern.rotation.z = Math.sin(phase * 0.55) * 0.12;
      if (P.lanternLight) P.lanternLight.intensity = lanternLit ? (isNight() ? 7.2 + Math.sin(t * 7.3) * 0.7 : 2.2) : 0;
      if (P.scarfLight) P.scarfLight.intensity = lanternLit && isNight() ? 1.35 : 0;
      if (P.lanternStar) P.lanternStar.rotation.z = t * 0.9;
    }
    P.lanternOn = lanternLit && isNight();
    if (lanternLit && isNight() && !P._lanternSeen) {
      P._lanternSeen = true;
      toast('✨ Nova’s star lantern wakes — hidden sparkles glow nearby.');
    }

    // legs stride (forward = negative rotation.x) with knee lift + ankle roll
    const swingL = s * amp, swingR = -s * amp;
    P.legL.rotation.x += (-swingL - P.legL.rotation.x) * k;
    P.legR.rotation.x += (-swingR - P.legR.rotation.x) * k;
    const kneeL = Math.max(0, Math.sin(phase + 0.9)) * amp * 1.5 + hopF * 0.85;
    const kneeR = Math.max(0, Math.sin(phase + Math.PI + 0.9)) * amp * 1.5 + hopF * 0.7;
    P.kneeL.rotation.x += (kneeL - P.kneeL.rotation.x) * k;
    P.kneeR.rotation.x += (kneeR - P.kneeR.rotation.x) * k;
    P.ankleL.rotation.x += ((-P.legL.rotation.x - P.kneeL.rotation.x) * 0.55 + hopF * 0.2 - P.ankleL.rotation.x) * k;
    P.ankleR.rotation.x += ((-P.legR.rotation.x - P.kneeR.rotation.x) * 0.55 + hopF * 0.2 - P.ankleR.rotation.x) * k;
    if (swimBlend > 0.02) {
      const kick = Math.sin(swimPhase) * 0.5 * swimBlend;
      P.legL.rotation.x += (kick - P.legL.rotation.x) * k;
      P.legR.rotation.x += (-kick - P.legR.rotation.x) * k;
      P.kneeL.rotation.x += ((0.25 + Math.max(0, kick)) - P.kneeL.rotation.x) * k;
      P.kneeR.rotation.x += ((0.25 + Math.max(0, -kick)) - P.kneeR.rotation.x) * k;
    }

    // torso: bob, speed lean, walk twist, chop coil/roll, idle breathing
    const idleF = 1 - Math.min(1, sp / 2);
    const bob = moving ? Math.abs(c) * 0.032 * (0.7 + runF) : Math.sin(idleT * 1.6) * 0.006;
    let hunch = 0, headTilt = 0;
    try {
      const codes = Weather.active.map((h) => h.id);
      if (codes.includes('blizzard')) hunch += 0.15;            // lean into the wind
      if (codes.includes('eruption')) { hunch += 0.05; headTilt += 0.09; } // ash haze, chin down
      if (codes.includes('thunder') || codes.includes('hail')) hunch += 0.05;
      if (codes.includes('drought') || codes.includes('wildfire')) headTilt -= 0.03;
    } catch { /* weather not ready */ }
    const ageF = Math.min(1, Math.max(0, ((Life.age || 20) - 50) / 20));
    P.torso.position.y = 1.02 + bob - ageF * 0.02 - (pose ? (pose.crouch || 0) * 0.42 : 0) - swimBlend * 0.25;
    P.torso.position.z = pose ? pose.lunge : 0;
    P.torso.rotation.x += (((moving ? -0.045 - runF * 0.12 : 0) + (pose ? pose.pitch : 0) + hopF * 0.06 + dashF * 0.16 + ageF * 0.06 + hunch + swimBlend * 1.05) - P.torso.rotation.x) * kPose;
    P.torso.rotation.y += (((moving ? s * 0.10 : Math.sin(idleT * 0.45) * 0.02) + (pose ? pose.yaw : 0)) - P.torso.rotation.y) * kPose;
    P.torso.rotation.z += (((moving ? s * 0.02 : 0) + (pose ? pose.roll : 0) + dashF * 0.12) - P.torso.rotation.z) * kPose;
    P.chest.scale.y = 1 + Math.sin(idleT * (1.9 - ageF * 0.6)) * 0.012 * idleF;

    // head: counter the torso, look around when idle, track the chop, weather tilt
    P.head.rotation.y += (((moving ? -P.torso.rotation.y * 0.75 : Math.sin(idleT * 0.33) * 0.22) + (pose ? pose.headYaw : 0)) - P.head.rotation.y) * kPose;
    P.head.rotation.x += (((moving ? 0.04 : Math.sin(idleT * 0.5) * 0.03) + (pose ? pose.headPitch : 0) + headTilt - swimBlend * 0.75) - P.head.rotation.x) * kPose;
    P.head.rotation.z += ((moving ? -s * 0.015 : 0) - P.head.rotation.z) * k;

    // arms: big, readable human counter-swing; the chop/slash pose overrides it
    const grip = pose ? pose.grip : 0;
    const armAmp = (1 - grip) * (moving ? 0.82 + runF * 0.36 : 0);
    const armLTarget = (s * armAmp) + (pose ? pose.shL : 0);
    const armRTarget = (-s * armAmp) + (pose ? pose.shR : 0);
    P.armL.rotation.x += (armLTarget - P.armL.rotation.x) * kPose;
    P.armR.rotation.x += (armRTarget - P.armR.rotation.x) * kPose;
    P.armL.rotation.z += ((P.armL.userData.baseZ + 0.30 * grip + 0.42 * wadeBlend) - P.armL.rotation.z) * kPose;
    P.armR.rotation.z += ((P.armR.userData.baseZ - 0.30 * grip - 0.42 * wadeBlend) - P.armR.rotation.z) * kPose;
    const elbowBend = moving ? 0.18 + runF * 0.22 : 0;
    const elbL = (pose ? pose.elL : -0.30 - elbowBend - Math.max(0, -s) * (0.38 + runF * 0.22));
    const elbR = (pose ? pose.elR : -0.30 - elbowBend - Math.max(0, s) * (0.38 + runF * 0.22));
    P.elbowL.rotation.x += (elbL - P.elbowL.rotation.x) * kPose;
    P.elbowR.rotation.x += (elbR - P.elbowR.rotation.x) * kPose;
    P.wristR.rotation.x += (((pose ? pose.wrist : s * 0.12) + 0.16) - P.wristR.rotation.x) * kPose;
    P.wristL.rotation.x += ((pose ? -0.15 : -s * 0.12) - P.wristL.rotation.x) * kPose;
    if (swimBlend > 0.02) {
      const stroke = Math.sin(swimPhase) * 1.15 * swimBlend;
      P.armL.rotation.x += ((-1.25 + stroke) - P.armL.rotation.x) * k;
      P.armR.rotation.x += ((-1.25 - stroke) - P.armR.rotation.x) * k;
      P.armL.rotation.z += ((0.35) - P.armL.rotation.z) * k;
      P.armR.rotation.z += ((-0.35) - P.armR.rotation.z) * k;
      P.elbowL.rotation.x += ((-0.35 - Math.max(0, stroke) * 0.5) - P.elbowL.rotation.x) * k;
      P.elbowR.rotation.x += ((-0.35 - Math.max(0, -stroke) * 0.5) - P.elbowR.rotation.x) * k;
    }
    const heldTool = heroBuildHold ? 'hammer' : (hunting ? null : (pose ? (pose.tool || (pose.useTool === false ? null : 'axe')) : null));
    if (P.axe) P.axe.visible = hasAxe && heldTool === 'axe';
    if (P.hammer) P.hammer.visible = heldTool === 'hammer';
    if (P.gear?.rifleG) P.gear.rifleG.visible = rangedMode;

    // scarf: 3-segment spring lag with speed + turn sway
    const gust = Math.min(1, sp / 8);
    P.scarf[0].rotation.x = 0.22 + Math.sin(idleT * 1.4) * 0.05 + gust * 0.30;
    P.scarf[1].rotation.x = 0.12 + Math.sin(idleT * 1.9 + 0.6) * 0.07 + gust * 0.28;
    P.scarf[2].rotation.x = 0.08 + Math.sin(idleT * 2.4 + 1.2) * 0.09 + gust * 0.22;
    P.scarf[0].rotation.z = Math.sin(idleT * 0.9) * 0.05 + s * 0.06 * gust;
    P.scarf[1].rotation.z = Math.sin(idleT * 1.3 + 0.8) * 0.07;
    P.scarf[2].rotation.z = Math.sin(idleT * 1.7 + 1.6) * 0.09;

    // face: blink, and expressions for danger, weariness and warm days
    const face = P.head.userData.face;
    if (face) {
      if (P._blinkT === undefined) P._blinkT = 2 + Math.random() * 3;
      if (P._blinkDur === undefined) P._blinkDur = 0;
      P._blinkT -= dt;
      if (P._blinkT <= 0) { P._blinkT = 2.4 + Math.random() * 3.4; P._blinkDur = 0.13; }
      P._blinkDur = Math.max(0, P._blinkDur - dt);
      const eyeTarget = (P._blinkDur > 0 ? 0.08 : 1) * (ageF > 0.6 ? 0.82 : 1);
      for (const e of face.eyes) e.scale.y += (eyeTarget - e.scale.y) * 0.6;
      const danger = (activeTask && taskIsCombat(activeTask.interact)) || meters.health < 35;
      const tired = ageF > 0.5 || meters.energy < 22;
      const warm = !danger && !tired && (meters.morale || 0) > 75 && !isNight();
      const brow = danger ? -0.38 : tired ? -0.04 : -0.14;
      for (let bi = 0; bi < face.brows.length; bi++) {
        const b = face.brows[bi];
        const sign = bi === 0 ? -1 : 1;
        b.rotation.z += (sign * brow - b.rotation.z) * 0.2;
      }
      const mx = warm ? 1.3 : danger ? 0.82 : 1;
      const my = warm ? 1.5 : danger ? 0.7 : 1;
      face.mouth.scale.x += (mx - face.mouth.scale.x) * 0.2;
      face.mouth.scale.y += (my - face.mouth.scale.y) * 0.2;
    }

    if (wading && moving && t - (P._splashT || 0) > 0.35) {
      P._splashT = t;
      const fp = player.position.clone(); fp.y += 0.2;
      burst(fp, 0x9fdcff, 5, 1.2);
    }

    // Phase 0: drive the Blender rig from the same movement/tool state.
    if (P.heroGlb.loaded) updateHeroGlbAnimation(dt, moving, runF, sp);
  });
}
function applyHeroChapter(ch) {
  const g = player.userData.gear;
  if (!g) return;
  ch = Math.max(0, Math.min(4, ch | 0));
  // Nova keeps the same tousled hair, star clip and hood in every chapter;
  // the expedition hat/cap layers are retired so the silhouette stays Nova.
  g.hatG.visible = false;
  for (const p of player.userData.capParts || []) p.visible = false;
  g.satchel.visible = ch >= 2;
  // five complete gear variants, swappable layers on the same rig
  const allowed = {
    bindle: ch === 0, apron: ch === 1, band: ch >= 2, lantern: ch >= 2,
    bandolier: ch >= 3, staff: ch >= 4, goggles: ch >= 3, beard: ch >= 4, greyHair: ch >= 4,
  };
  for (const [key, on] of Object.entries(allowed)) {
    if (g[key]) g[key].userData.allowed = on;
  }
  const m = player.userData.heroMats;
  if (m) {
    m.coat.color.setHex([0x2a4675, 0x2d4b7e, 0x315286, 0x36598f, 0x3b6098][ch]);
    m.coatDark.color.setHex([0x1a2c4e, 0x1d3156, 0x20365d, 0x233b64, 0x26406b][ch]);
    m.coatLight.color.setHex([0x3a5d92, 0x3e639a, 0x426aa2, 0x4670aa, 0x4a76b2][ch]);
    m.capM.color.setHex(0x1b2b4a);
    m.capDark.color.setHex(0x101a30);
  }
  refreshHeroLod();
}
// LOD 2: drop small accessories once the camera pulls back; LOD 1 keeps everything.
function refreshHeroLod(forceFar) {
  const g = player.userData.gear;
  if (!g || !g.lodDetails) return;
  if (forceFar !== undefined) player.userData.lodLock = forceFar;
  const locked = player.userData.lodLock;
  const d = (typeof camera !== 'undefined' && camera && player.position) ? camera.position.distanceTo(player.position) : 0;
  const far = locked !== null && locked !== undefined ? locked : d > 24;
  // portrait/full detail is reserved for photo mode and very close inspection;
  // gameplay hides the tiniest cosmetic meshes to stay inside the 65-call budget.
  const lockPortrait = player.userData.portraitLock;
  const portrait = !far && (lockPortrait !== null && lockPortrait !== undefined ? lockPortrait : (!!(typeof photoMode !== 'undefined' && photoMode) || d < 4.2));
  for (const grp of g.lodDetails) grp.visible = !!grp.userData.allowed && !far;
  if (g.microLod) for (const m of g.microLod) m.visible = portrait;
  player.userData.lodLevel = portrait ? 0 : far ? 2 : 1;
}
function setHeroPortrait(on) {
  player.userData.portraitLock = !!on;
  refreshHeroLod();
}
function measureHeroDrawCalls() {
  const hidden = [];
  for (const c of scene.children) {
    if (c === player) continue;
    hidden.push([c, c.visible]);
    c.visible = false;
  }
  try { renderer.render(scene, camera); } catch { /* headless */ }
  const calls = renderer.info.render.calls;
  for (const [c, v] of hidden) c.visible = v;
  return calls;
}
let lastLodCheck = -9;
tickers.push((t) => {
  if (t - lastLodCheck < 0.5) return;
  lastLodCheck = t;
  refreshHeroLod();
});
function applyHeroRanged(w) {
  applyHeroToolGear();
}
function applyHeroToolGear() {
  const g = player.userData.gear;
  if (!g) return;
  if (g.rod) g.rod.userData.allowed = fishingTier() >= 1;
  if (g.sawTool) g.sawTool.userData.allowed = buildingTier() >= 1;
  if (g.drillTool) g.drillTool.userData.allowed = buildingTier() >= 2;
  if (g.holster) g.holster.userData.allowed = hasTech('holster');
  if (g.heatCloak) g.heatCloak.visible = !!Research.heatGear;
  refreshHeroLod();
}
// Merge static meshes inside each joint group by material: keeps the articulated
// rig, but collapses the many tiny details into a few draw calls (LOD pass).
function mergeGeometryList(meshes) {
  const geos = [];
  let hasUV = true;
  for (const m of meshes) {
    m.updateMatrix();
    let g = m.geometry.index ? m.geometry.toNonIndexed() : m.geometry.clone();
    g.applyMatrix4(m.matrix);
    if (!g.attributes.uv) hasUV = false;
    geos.push(g);
  }
  const total = geos.reduce((n, g) => n + g.attributes.position.count, 0);
  const pos = new Float32Array(total * 3), nor = new Float32Array(total * 3);
  const uv = hasUV ? new Float32Array(total * 2) : null;
  let o = 0;
  for (const g of geos) {
    const p = g.attributes.position, n = g.attributes.normal;
    pos.set(p.array, o * 3);
    if (n) nor.set(n.array, o * 3);
    if (uv && g.attributes.uv) uv.set(g.attributes.uv.array, o * 2);
    o += p.count;
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  if (uv) out.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  out.computeBoundingSphere();
  return out;
}
function matKey(m) {
  if (!m || Array.isArray(m)) return null;
  const col = m.color && m.color.getHexString ? m.color.getHexString() : '';
  const em = m.emissive && m.emissive.getHexString ? m.emissive.getHexString() : '';
  return [m.type || 'Mat', col, em, m.metalness ?? '', m.roughness ?? '', m.flatShading ? 1 : 0, m.map?.uuid || ''].join('|');
}
function mergeDirectMeshes(group) {
  const byMat = new Map();
  for (const c of group.children) {
    if (!c.isMesh || c.userData.noMerge || c.children.length || !c.geometry?.attributes?.position) continue;
    const key = matKey(c.material);
    if (!key) continue;
    if (!byMat.has(key)) byMat.set(key, []);
    byMat.get(key).push(c);
  }
  for (const [, list] of byMat) {
    if (list.length < 2) continue;
    const material = list[0].material;
    const merged = new THREE.Mesh(mergeGeometryList(list), material);
    merged.castShadow = list.some((m) => m.castShadow);
    merged.receiveShadow = list.some((m) => m.receiveShadow);
    for (const m of list) group.remove(m);
    group.add(merged);
  }
}
function bakeHeroLOD(root) {
  const groups = [];
  root.traverse((o) => { if (o.isGroup) groups.push(o); });
  for (const g of groups) mergeDirectMeshes(g);
  let n = 0;
  root.traverse((o) => { if (o.isMesh) n++; });
  root.userData.meshCount = n;
  // Mark the tiniest cosmetic meshes as gameplay-LOD trim (portrait keeps them).
  const protectedNodes = new Set();
  const protect = (o) => { if (o) o.traverse((x) => protectedNodes.add(x)); };
  protect(root.userData.head);
  protect(root.userData.axe);
  protect(root.userData.hammer);
  protect(root.userData.starLantern);
  protect(root.userData.starClip);
  for (const s of root.userData.scarf || []) protect(s);
  protect(root.userData.gear?.rifleG);
  const candidates = [];
  root.traverse((o) => {
    if (!o.isMesh || protectedNodes.has(o) || o.userData.noMerge) return;
    o.geometry.computeBoundingSphere?.();
    const r = o.geometry.boundingSphere?.radius || 1;
    candidates.push({ mesh: o, r });
  });
  candidates.sort((a, b) => a.r - b.r);
  root.userData.microLod = candidates.slice(0, 22).map((c) => c.mesh);
  root.userData.microLodCount = root.userData.microLod.length;
  if (root.userData.gear) root.userData.gear.microLod = root.userData.microLod;
  return n;
}
bakeHeroLOD(player);
applyHeroChapter(0);

// ---------- Phase 0: Blender-authored Nova GLB with procedural fallback ----------
// The GLB carries Idle/Walk/Run/Chop clips and a 19-bone deform rig. The
// hand-built hero stays fully intact underneath; it is only hidden after the
// GLB verifies and loads, so offline/file failures keep the old game playable.
const HERO_GLB_CLIPS = ['Idle', 'Walk', 'Run', 'Chop'];
function setHeroGlbState(name, fade = 0.2) {
  const g = player.userData.heroGlb;
  if (!g || !g.loaded || !g.actions[name] || g.state === name) return;
  const prev = g.actions[g.state];
  const next = g.actions[name];
  next.reset();
  next.enabled = true;
  next.paused = false;
  next.setLoop(THREE.LoopRepeat, Infinity);
  next.clampWhenFinished = false;
  next.setEffectiveTimeScale(1);
  next.setEffectiveWeight(1);
  next.play();
  if (prev && prev !== next) prev.crossFadeTo(next, fade, false);
  g.state = name;
}
function updateHeroGlbAnimation(dt, moving, runF, sp = 0) {
  const g = player.userData.heroGlb;
  if (!g || !g.loaded || !g.mixer) return;
  const chopping = chopT > 0;
  const attacking = attackT > 0;
  const building = heroBuildHold && !chopping && !attacking;
  const isSwim = !!player.userData.swimming && !inBoat;
  let want = 'Idle';
  if (chopping || attacking || building) want = 'Chop';
  else if (isSwim) want = 'Walk';
  else if (moving) want = runF > 0.42 ? 'Run' : 'Walk';
  setHeroGlbState(want, want === 'Chop' ? 0.08 : 0.18);
  const act = g.actions[g.state];
  if (g.state === 'Chop' && act) {
    const dur = Math.max(0.001, act.getClip().duration);
    if (chopping) {
      act.paused = true;
      act.time = Math.min(0.999, chopT) * dur;
    } else if (attacking) {
      act.paused = true;
      act.time = Math.min(0.999, attackT) * dur;
    } else {
      act.paused = false;
      act.setEffectiveTimeScale(1.1);
    }
  } else if (act && g.state === 'Walk') {
    act.setEffectiveTimeScale(isSwim ? (moving ? 1.35 : 0.65) : THREE.MathUtils.clamp(sp / 5.2, 0.6, 1.5));
  } else if (act && g.state === 'Run') {
    act.setEffectiveTimeScale(THREE.MathUtils.clamp(sp / 8, 0.8, 1.5));
  }
  if (g.root) {
    const kTilt = 1 - Math.exp(-8 * dt);
    const targetRx = isSwim ? 1.15 * swimBlend : 0;
    const targetRz = isSwim ? Math.sin(swimPhase) * 0.16 * swimBlend : 0;
    const targetPy = isSwim ? 0.32 * swimBlend : 0;
    g.root.rotation.x += (targetRx - g.root.rotation.x) * kTilt;
    g.root.rotation.z += (targetRz - g.root.rotation.z) * kTilt;
    g.root.position.y += (targetPy - g.root.position.y) * kTilt;
  }
  g.mixer.update(dt);
}
const HERO_CHARACTERS = {
  pip: {
    key: 'pip', name: 'Pip', title: 'Sprout Keeper', url: pipGlbUrl, scale: 0.95,
    hint: 'Brown hat and watering-can pack. Crops grow faster; builds and bridge repairs finish sooner.',
  },
  nova: {
    key: 'nova', name: 'Nova', title: 'Starlight Explorer', url: novaGlbUrl, scale: 1.08,
    hint: 'Navy coat and star lantern. Wakes starlight after dark.',
  },
};
let activeHeroKey = '';
// Character perks: the Sprout Keeper tends crops and raises structures faster.
const HERO_PERKS = {
  pip: { growth: 1, build: 1.35, bridge: 1.6 },
  nova: { growth: 0, build: 1, bridge: 1 },
};
function heroPerk() { return HERO_PERKS[activeHeroKey] || HERO_PERKS.pip; }
// Props (axe, lantern, rod...) are built on the hand-made rig. Their bone-local
// pose is captured once so either exported character can drive them.
function attachHeroProp(obj, bone) {
  if (!obj || !bone) return false;
  if (obj.userData.heroLocal) {
    bone.add(obj);
    obj.matrix.copy(obj.userData.heroLocal);
    obj.matrix.decompose(obj.position, obj.quaternion, obj.scale);
  } else {
    bone.attach(obj);
    obj.userData.heroLocal = obj.matrix.clone();
  }
  return true;
}
// Pip's octagonal origami felt hat with leather band, brass buckle & folded paper sprout leaves.
function makePipHat() {
  const g = new THREE.Group();
  const felt = mat(0x6f4624);
  const band = mat(0x422614);
  const buckle = mat(0xe2b942);
  const leafM = mat(0x52b658, { side: THREE.DoubleSide });
  const pts = [
    new THREE.Vector2(0.36, 0.06),
    new THREE.Vector2(0.48, 0.045),
    new THREE.Vector2(0.555, 0.02),
    new THREE.Vector2(0.54, 0.048),
    new THREE.Vector2(0.45, 0.072),
    new THREE.Vector2(0.345, 0.08),
    new THREE.Vector2(0.315, 0.12),
    new THREE.Vector2(0.285, 0.23),
    new THREE.Vector2(0.24, 0.31),
    new THREE.Vector2(0.14, 0.345),
    new THREE.Vector2(0.0, 0.35),
  ];
  const hatGeo = new THREE.LatheGeometry(pts, 8);
  const hp = hatGeo.attributes.position;
  for (let i = 0; i < hp.count; i++) {
    const x = hp.getX(i), y = hp.getY(i), z = hp.getZ(i);
    const rad = Math.hypot(x, z);
    if (rad > 0.36) {
      const dip = (rad - 0.36) * 0.22 * (Math.cos(Math.atan2(x, z) * 2));
      hp.setY(i, y - dip);
    }
  }
  hatGeo.computeVertexNormals();
  g.add(mesh(hatGeo, felt, 0, 0, 0));
  g.add(mesh(new THREE.CylinderGeometry(0.315, 0.342, 0.065, 8), band, 0, 0.105, 0, false));
  g.add(mesh(new THREE.BoxGeometry(0.07, 0.065, 0.025), buckle, 0, 0.105, 0.335, false));
  const sprig = new THREE.Group();
  sprig.position.set(0.27, 0.13, 0.18);
  sprig.rotation.set(0.2, 0.5, -0.42);
  const leaf = mesh(new THREE.ConeGeometry(0.055, 0.16, 3), leafM, 0.06, 0.09, 0, false);
  leaf.scale.set(1, 1, 0.22);
  sprig.add(leaf);
  const leaf2 = mesh(new THREE.ConeGeometry(0.045, 0.13, 3), mat(0x78d876, { side: THREE.DoubleSide }), -0.03, 0.07, 0.02, false);
  leaf2.scale.set(1, 1, 0.22); leaf2.rotation.z = 0.55;
  sprig.add(leaf2);
  g.add(sprig);
  return g;
}
function addPipHat(root, bones) {
  const hat = makePipHat();
  hat.name = 'PipBrownHat';
  hat.position.set(0, 2.02, 0.02);
  hat.traverse((o) => {
    if (!o.isMesh) return;
    o.castShadow = true;
    o.receiveShadow = false;
    o.frustumCulled = false;
  });
  root.add(hat);
  player.updateMatrixWorld(true);
  if (bones.head) bones.head.attach(hat);
  return hat;
}
function heroBindGear(bones) {
  const gear = player.userData.gear || {};
  attachHeroProp(player.userData.axe, bones.handR);
  attachHeroProp(player.userData.hammer, bones.handR);
  attachHeroProp(player.userData.starLantern, bones.handL);
  player.userData.starLantern?.scale.setScalar(0.72);
  attachHeroProp(player.userData.scarfLight, bones.chest);
  attachHeroProp(gear.rod, bones.chest);
  attachHeroProp(gear.rifleG, bones.chest);
  attachHeroProp(gear.heatCloak, bones.hips);
  attachHeroProp(gear.satchel, bones.hips);
  attachHeroProp(gear.sawTool, bones.hips);
  attachHeroProp(gear.drillTool, bones.hips);
  attachHeroProp(gear.holster, bones.hips);
}
function loadHeroCharacter(key) {
  const def = HERO_CHARACTERS[key] ? HERO_CHARACTERS[key] : HERO_CHARACTERS.pip;
  const g = player.userData.heroGlb;
  if (!g) return;
  if (!g.procedural || !g.procedural.length) g.procedural = player.children.slice();
  activeHeroKey = def.key;
  if (g.root) {
    g.mixer?.stopAllAction();
    player.remove(g.root);
    g.root.traverse((o) => { if (o.isSkinnedMesh) o.geometry?.dispose(); });
    g.root = null; g.mixer = null; g.actions = {}; g.clips = [];
  }
  g.loaded = false; g.failed = false; g.error = null; g.state = '';
  player.userData.meshCount = 0;
  new GLTFLoader().load(def.url, (gltf) => {
    let root = null;
    try {
      root = gltf.scene;
      root.name = def.name + 'Glb';
      root.scale.setScalar(def.scale);
      player.add(root);
      g.root = root;
      g.character = def.key;

      const bones = {};
      let meshCount = 0;
      root.traverse((o) => {
        if (o.isBone) bones[o.name] = o;
        if (o.isMesh) {
          meshCount++;
          o.castShadow = true;
          o.receiveShadow = true;
          o.frustumCulled = false; // skinned bounds are bind-pose only
          // plain outfit: hide any authored star decorations on the body
          if (/star/i.test(o.name || '')) o.visible = false;
          // Pip's authored leaf hat is replaced by the brown hat below.
          if (def.key === 'pip' && /^Pip (Leaf|Stem)/i.test(o.material?.name || '')) o.visible = false;
          // Force crisp flat-shaded matte cardstock look on GLB characters
          const mats = Array.isArray(o.material) ? o.material : (o.material ? [o.material] : []);
          for (const m of mats) {
            if (!m || !m.isMeshStandardMaterial) continue;
            m.flatShading = true;
            m.roughness = 0.9;
            m.metalness = 0.0;
            m.envMapIntensity = 0;
            m.needsUpdate = true;
          }
        }
      });
      if (papercraftCam && typeof patchPapercraftSubtree === 'function') patchPapercraftSubtree(root);
      g.bones = bones;
      g.meshCount = meshCount;

      // Reuse the hand-built axe, hammer and star lantern; attach them at their
      // current world pose so the GLB hand bones drive them from here on.
      player.updateMatrixWorld(true);
      heroBindGear(bones);
      if (def.key === 'pip') g.hat = addPipHat(root, bones);
      // Keep the game's functional gear visible on the GLB: fishing rod and
      // rifle on the back, heat cloak/satchel/tool-tier props on the hips.
      const gear = player.userData.gear || {};
      g.axeParent = player.userData.axe?.parent?.name || '';
      g.lanternParent = player.userData.starLantern?.parent?.name || '';
      g.gearParents = {
        rod: gear.rod?.parent?.name || '',
        rifle: gear.rifleG?.parent?.name || '',
        heatCloak: gear.heatCloak?.parent?.name || '',
        satchel: gear.satchel?.parent?.name || '',
        saw: gear.sawTool?.parent?.name || '',
        drill: gear.drillTool?.parent?.name || '',
        holster: gear.holster?.parent?.name || '',
      };

      g.mixer = new THREE.AnimationMixer(root);
      g.clips = gltf.animations.map((clip) => clip.name);
      for (const clip of gltf.animations) {
        const action = g.mixer.clipAction(clip);
        action.enabled = true;
        action.setEffectiveWeight(0);
        action.setLoop(THREE.LoopRepeat, Infinity);
        g.actions[clip.name] = action;
      }
      for (const name of HERO_GLB_CLIPS) g.actions[name]?.play();

      g.loaded = true;
      g.source = 'blender-glb';
      setHeroGlbState('Idle', 0);
      g.mixer.update(0);
      for (const child of g.procedural) child.visible = false;
      cleanHeroShadows();
      try { applyArtStyle(); } catch { /* style not ready yet */ }
      player.userData.meshCount = meshCount;
      console.info(`[hero] ${def.name} GLB active: ${meshCount} meshes, clips ${g.clips.join(', ')}`);
    } catch (err) {
      g.loaded = false;
      g.failed = true;
      g.error = String(err?.message || err);
      if (root) player.remove(root);
      for (const child of g.procedural) child.visible = true;
      console.warn('[hero] GLB integration failed; procedural fallback stays active.', err);
    }
  }, undefined, (err) => {
    g.failed = true;
    g.error = String(err?.message || err || 'load error');
    console.warn('[hero] GLB load failed; procedural fallback stays active.', err);
  });
}
let playerPos = latLonToVec3(2, 50, 0); // open path south of the farmstead, clear of buildings
let faceTarget = [12, 40]; // where the camera looks on load
// Deep links for testing/sharing worlds: #fernwood #clover #oasis #cove #reef #ember #north
{
  const spots = {
    fernwood: [14, 156, 12, 158], clover: [2, 50, 12, 40], oasis: [8, 106, 4, 112],
    cove: [13, 277, 14, 279], reef: [-1, 224, 2, 230], ember: [5, 323, 8, 328], north: [58, 136, 60, 140],
  };
  const s = spots[(location.hash || '').replace('#', '')];
  if (s) {
    playerPos = latLonToVec3(s[0], s[1], 0);
    faceTarget = [s[2], s[3]];
  }
}
playerPos = playerPos.clone().normalize().multiplyScalar(R + heightFor(playerPos.clone().normalize()) + 0.1);
let playerVel = 0, hopH = 0, facing = new THREE.Vector3(0, 0, 1);
let moveDirSmooth = new THREE.Vector3(1, 0, 0);

// ---------- particles ----------
const bursts = [];
function burst(pos, color = 0xffd97a, n = 14, spread = 2.2) {
  const g = new THREE.BufferGeometry();
  const p = new Float32Array(n * 3), v = [];
  for (let i = 0; i < n; i++) {
    p[i * 3] = pos.x; p[i * 3 + 1] = pos.y; p[i * 3 + 2] = pos.z;
    v.push(V3(rand(-1, 1), rand(0.5, 1.5), rand(-1, 1)).multiplyScalar(spread));
  }
  g.setAttribute('position', new THREE.BufferAttribute(p, 3));
  const pts = new THREE.Points(g, new THREE.PointsMaterial({ color, size: 0.35, transparent: true, opacity: 1 }));
  scene.add(pts);
  bursts.push({ pts, v, life: 1 });
}
function updateBursts(dt) {
  for (let i = bursts.length - 1; i >= 0; i--) {
    const b = bursts[i]; b.life -= dt * 1.2;
    const arr = b.pts.geometry.attributes.position;
    for (let k = 0; k < b.v.length; k++) {
      arr.array[k * 3] += b.v[k].x * dt;
      arr.array[k * 3 + 1] += b.v[k].y * dt;
      arr.array[k * 3 + 2] += b.v[k].z * dt;
      b.v[k].y -= dt * 4;
    }
    arr.needsUpdate = true;
    b.pts.material.opacity = Math.max(0, b.life);
    if (b.life <= 0) { scene.remove(b.pts); b.pts.geometry.dispose(); bursts.splice(i, 1); }
  }
}

// ---------- audio (tiny synth) ----------
let audioCtx = null, muted = false;
function ac() { if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)(); return audioCtx; }
function chime(freq = 520) {
  if (muted) return;
  try {
    const ctx = ac(), o = ctx.createOscillator(), g = ctx.createGain();
    o.type = 'sine'; o.frequency.value = freq;
    g.gain.setValueAtTime(0.18, ctx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.9);
    o.connect(g).connect(ctx.destination); o.start(); o.stop(ctx.currentTime + 0.9);
  } catch { /* no audio */ }
}
const sfxLog = [];
function logSfx(name) { sfxLog.push(name); if (sfxLog.length > 20) sfxLog.shift(); }
function noiseBurst(dur = 0.3, vol = 0.25, freq = 900, type = 'lowpass', delay = 0) {
  if (muted) return;
  try {
    const ctx = ac();
    const len = Math.max(1, Math.floor(ctx.sampleRate * dur));
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len);
    const src = ctx.createBufferSource(); src.buffer = buf;
    const f = ctx.createBiquadFilter(); f.type = type; f.frequency.value = freq;
    const g = ctx.createGain();
    const t0 = ctx.currentTime + delay;
    g.gain.setValueAtTime(vol, t0);
    g.gain.exponentialRampToValueAtTime(0.001, t0 + dur);
    src.connect(f).connect(g).connect(ctx.destination);
    src.start(t0); src.stop(t0 + dur);
  } catch { /* no audio */ }
}
function sfxShot(w) {
  if (muted) return;
  const big = (w?.tier || 0) >= 3;
  logSfx('gunshot');
  noiseBurst(big ? 0.32 : 0.18, big ? 0.42 : 0.26, big ? 620 : 1100, 'lowpass');
  if (big) noiseBurst(0.5, 0.14, 300, 'lowpass', 0.06);
  chime(big ? 150 : 260);
}
function weatherSound(id) {  if (muted) return;
  logSfx('weather:' + id);
  if (id === 'thunder') {
    noiseBurst(0.5, 0.3, 380, 'lowpass');
    noiseBurst(0.9, 0.18, 180, 'lowpass', 0.14);
    chime(70);
  } else if (id === 'blizzard') {
    noiseBurst(1.6, 0.14, 2400, 'highpass');
    noiseBurst(1.2, 0.1, 700, 'lowpass', 0.2);
  } else if (id === 'flood') {
    noiseBurst(2.0, 0.16, 1200, 'lowpass');
  } else if (id === 'hail') {
    for (let i = 0; i < 8; i++) noiseBurst(0.06, 0.12, 2600, 'highpass', i * 0.09);
  } else if (id === 'eruption') {
    noiseBurst(1.8, 0.3, 120, 'lowpass');
    noiseBurst(0.8, 0.18, 600, 'lowpass', 0.4);
  } else if (id === 'wildfire' || id === 'tornado') {
    noiseBurst(1.4, 0.2, 500, 'lowpass');
    noiseBurst(0.5, 0.12, 1800, 'bandpass', 0.3);
  }
}
function workshopClatter() {
  if (muted) return;
  logSfx('workshop');
  for (let i = 0; i < 4; i++) noiseBurst(0.07, 0.12, 2600, 'bandpass', i * 0.11);
  chime(760); setTimeout(() => chime(1040), 120);
}
// Small procedural effects keep the pocket planet alive without shipping
// large audio files. Each one is deliberately quiet and short.
function tone(freq, dur = 0.12, vol = 0.07, type = 'sine', slide = 0) {
  if (muted) return;
  try {
    const ctx = ac(), o = ctx.createOscillator(), g = ctx.createGain();
    o.type = type;
    o.frequency.setValueAtTime(Math.max(20, freq), ctx.currentTime);
    if (slide) o.frequency.exponentialRampToValueAtTime(Math.max(20, freq + slide), ctx.currentTime + dur);
    g.gain.setValueAtTime(Math.max(0.0001, vol), ctx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + dur);
    o.connect(g).connect(ctx.destination);
    o.start(); o.stop(ctx.currentTime + dur);
  } catch { /* no audio */ }
}
function sfxFootstep(surface = 'grass') {
  if (muted) return;
  const s = surface === 'water' ? 'water' : surface === 'oasis' || surface === 'cove' || surface === 'reef' ? 'sand' : surface === 'arctic' ? 'snow' : surface === 'volcano' ? 'stone' : 'grass';
  logSfx('step:' + s);
  if (s === 'water') { noiseBurst(0.12, 0.06, 950, 'bandpass'); tone(180, 0.06, 0.018, 'sine', 40); }
  else if (s === 'sand') noiseBurst(0.08, 0.035, 1700, 'highpass');
  else if (s === 'snow') { noiseBurst(0.1, 0.045, 2400, 'highpass'); tone(240, 0.05, 0.012, 'triangle', -30); }
  else if (s === 'stone') { noiseBurst(0.05, 0.045, 900, 'bandpass'); tone(125, 0.045, 0.022, 'triangle', -20); }
  else { noiseBurst(0.07, 0.035, 700 * rand(0.9, 1.08), 'lowpass'); }
}
function sfxSwim() {
  if (muted) return;
  logSfx('swim');
  noiseBurst(0.2, 0.06, 760, 'bandpass');
  tone(260, 0.12, 0.016, 'sine', 70);
}
function sfxRow() {
  if (muted) return;
  logSfx('row');
  noiseBurst(0.22, 0.07, 520, 'lowpass');
  tone(92, 0.18, 0.028, 'sine', -18);
}
function sfxSwing() {
  if (muted) return;
  logSfx('swing');
  noiseBurst(0.08, 0.045, 1500, 'bandpass');
  tone(380, 0.06, 0.022, 'sawtooth', -180);
}
function sfxHit() {
  if (muted) return;
  logSfx('hit');
  noiseBurst(0.08, 0.16, 1300, 'bandpass');
  tone(170, 0.09, 0.07, 'square', -70);
}
function sfxHurt() {
  if (muted) return;
  logSfx('hurt');
  tone(120, 0.22, 0.09, 'sawtooth', -40);
  noiseBurst(0.18, 0.08, 480, 'lowpass');
}
function sfxBird() {
  if (muted) return;
  logSfx('bird');
  const base = rand(1450, 2200);
  tone(base, 0.08, 0.025, 'sine', 260);
  setTimeout(() => tone(base * 0.82, 0.07, 0.022, 'sine', -180), 110);
  if (Math.random() < 0.45) setTimeout(() => tone(base * 1.12, 0.06, 0.02, 'sine', 120), 240);
}
function sfxOwl() {
  if (muted) return;
  logSfx('owl');
  tone(340, 0.35, 0.028, 'sine', -50);
  setTimeout(() => tone(300, 0.28, 0.022, 'sine', -40), 420);
}
function sfxCrickets() {
  if (muted) return;
  logSfx('crickets');
  for (let i = 0; i < 5; i++) noiseBurst(0.035, 0.018, 4200, 'highpass', i * 0.12);
}
function sfxWave() {
  if (muted) return;
  logSfx('wave');
  noiseBurst(1.4, 0.045, 800, 'lowpass');
}
function sfxRoar(name = '') {
  if (muted) return;
  logSfx('roar:' + name);
  const base = name === 'Tiger' ? 150 : name === 'Lion' ? 120 : 105;
  tone(base, 0.55, 0.08, 'sawtooth', -45);
  noiseBurst(0.5, 0.09, 420, 'lowpass');
  setTimeout(() => tone(base * 1.25, 0.28, 0.045, 'square', -60), 170);
}
function sfxCroc() {
  if (muted) return;
  logSfx('croc');
  noiseBurst(0.42, 0.075, 2800, 'highpass');
  tone(74, 0.28, 0.06, 'sawtooth', -18);
}
function sfxBear() {
  if (muted) return;
  logSfx('bear');
  tone(82, 0.5, 0.075, 'sawtooth', -20);
  noiseBurst(0.35, 0.06, 340, 'lowpass');
}
function sfxWolfHowl() {
  if (muted) return;
  logSfx('wolf');
  tone(420, 0.8, 0.045, 'sine', -230);
  setTimeout(() => tone(500, 0.55, 0.03, 'triangle', 180), 260);
}
function sfxWhale() {
  if (muted) return;
  logSfx('whale');
  tone(145, 1.5, 0.05, 'sine', -55);
  setTimeout(() => tone(220, 1.2, 0.035, 'sine', -80), 500);
}
function sfxDolphin() {
  if (muted) return;
  logSfx('dolphin');
  for (let i = 0; i < 4; i++) setTimeout(() => tone(rand(1600, 2600), 0.05, 0.022, 'sine', rand(-300, 350)), i * 75);
}
function sfxShark() {
  if (muted) return;
  logSfx('shark');
  noiseBurst(0.35, 0.06, 600, 'bandpass');
  tone(95, 0.3, 0.035, 'triangle', -25);
}
function sfxOrca() {
  if (muted) return;
  logSfx('orca');
  tone(260, 0.5, 0.05, 'sine', -120);
  for (let i = 0; i < 3; i++) setTimeout(() => tone(rand(900, 1500), 0.06, 0.02, 'sine', 80), 300 + i * 95);
}
function sfxTraveller() {
  if (muted) return;
  logSfx('traveller');
  tone(520, 0.16, 0.045, 'sine', 80);
  setTimeout(() => tone(700, 0.2, 0.038, 'sine', -40), 140);
}
const BIOME_MOTIFS = {
  farm: [392, 440, 523, 587], forest: [330, 392, 440, 523], oasis: [440, 523, 659, 523],
  cove: [262, 330, 392, 523], reef: [294, 392, 494, 587], volcano: [110, 131, 98],
  arctic: [880, 1047, 1319, 1568], savannah: [392, 466, 587, 698], river: [294, 349, 440],
  mangrove: [220, 262, 330, 392], lagoon: [392, 523, 659],
};
function sfxMotif(biome) {
  if (muted) return;
  logSfx('motif:' + biome);
  const notes = BIOME_MOTIFS[biome] || BIOME_MOTIFS.farm;
  const type = biome === 'arctic' ? 'sine' : biome === 'volcano' ? 'sawtooth' : 'triangle';
  notes.forEach((f, i) => setTimeout(() => tone(f, biome === 'volcano' ? 0.6 : 0.42, biome === 'volcano' ? 0.018 : 0.024, type), i * 190));
}
// A quiet layer of birds, crickets, surf and wind so each biome has a voice.
let ambientSfxT = 4;
let motifT = 14;
tickers.push((t, dt) => {
  if (muted || playerDead || !started) return;
  motifT -= dt;
  if (motifT <= 0) {
    motifT = rand(18, 30);
    sfxMotif(biomeAt(player.position.clone().normalize()));
  }
});
tickers.push((t, dt) => {
  if (muted || playerDead || !started) return;
  ambientSfxT -= dt;
  if (ambientSfxT > 0) return;
  ambientSfxT = rand(4.5, 9.5);
  const b = biomeAt(player.position.clone().normalize());
  if (isNight()) {
    if (Math.random() < 0.38) sfxOwl(); else sfxCrickets();
  } else if (b === 'forest' || b === 'farm' || b === 'oasis' || b === 'savannah' || b === 'mangrove') {
    sfxBird();
  } else if (b === 'cove' || b === 'reef') {
    sfxWave();
  } else if (b === 'arctic') {
    noiseBurst(1.8, 0.035, 1900, 'highpass');
  } else if (b === 'volcano') {
    noiseBurst(1.4, 0.03, 110, 'lowpass');
  }
});

// ---------- wonders / HUD ----------
// Seven worlds, seven small moments (mirrors the field journal).
const WORLDS = [
  { n: '01', code: 'FOREST', name: 'Fernwood', moment: 'Tend the fire', where: 'where the pines grow thick' },
  { n: '02', code: 'FARM', name: 'Clover Fields', moment: 'Till and harvest', where: 'the fields you raise yourself' },
  { n: '03', code: 'DESERT', name: 'Sunstone Oasis', moment: 'Wake the oasis', where: 'the golden dunes past the farm' },
  { n: '04', code: 'BEACH', name: 'Shell Cove', moment: 'Ring the bell', where: 'the pale sands and the dune bell' },
  { n: '05', code: 'OCEAN', name: 'Tideglass Reef', moment: 'Light the lighthouse', where: 'the shallow turquoise water' },
  { n: '06', code: 'VOLCANO', name: 'Ember Heights', moment: 'Scan the volcano', where: 'the smoking dark mountain' },
  { n: '07', code: 'ARCTIC', name: 'Northlight', moment: 'Wake the aurora', where: 'the ice cap beneath the sky' },
];
const wonders = [
  { id: 'flame', icon: '🔥', name: 'Eternal Flame', world: 0, done: false, stage: 0, hint: ['Tend the fire', 'Feed the flame', 'Nurture the blaze'] },
  { id: 'harvest', icon: '🌾', name: 'Bountiful Harvest', world: 1, done: false, stage: 0, hint: ['Till a field plot', 'Sow and water', 'Harvest!'] },
  { id: 'oasis', icon: '☀️', name: 'Wake the Oasis', world: 2, done: false, stage: 0, hint: ['Brush the sand', 'Turn the sunstones', 'Wake the oasis!'] },
  { id: 'bell', icon: '🔔', name: 'Ring the Bell', world: 3, done: false },
  { id: 'light', icon: '💡', name: 'Light the Lighthouse', world: 4, done: false },
  { id: 'scan', icon: '🌋', name: 'Scan the Volcano', world: 5, done: false, stage: 0 },
  { id: 'aurora', icon: '🌌', name: 'Wake the Aurora', world: 6, done: false },
];
// Nova's lantern reveals hidden starlight sparkles near the dark wonders.
// They only exist at night while the lantern is actually in hand.
const SPARKLE_SPOTS = [
  [12, 158.8], [10.6, 157.2], [8, 52.8], [6.6, 53.8], [4, 110.7], [2.7, 109],
  [14, 279.7], [12.4, 280.2], [2, 230.8], [0.8, 229.5], [8, 328.8], [6.5, 329.5],
  [60, 140.8], [58.7, 139.2], [28, 166.8],
];
const sparkles = [];
{
  const starM = new THREE.MeshStandardMaterial({
    color: 0xffe9a3, emissive: 0xffb03a, emissiveIntensity: 2.4,
    metalness: 0.35, roughness: 0.22, side: THREE.DoubleSide, transparent: true, opacity: 0.95,
  });
  const glowM = new THREE.SpriteMaterial({
    map: makeGlowTexture(), color: 0xffe0a0, transparent: true, opacity: 0.5,
    depthWrite: false, blending: THREE.AdditiveBlending,
  });
  for (const [la, lo] of SPARKLE_SPOTS) {
    const n = latLonToVec3(la, lo, 0).normalize();
    const base = n.clone().multiplyScalar(R + heightFor(n) + 1.15);
    const g = new THREE.Group();
    g.position.copy(base);
    const star = new THREE.Mesh(starShapeGeometry(0.13, 0.055, 0.02), starM);
    g.add(star);
    const glow = new THREE.Sprite(glowM);
    glow.scale.setScalar(0.9);
    g.add(glow);
    g.visible = false;
    scene.add(g);
    sparkles.push({ g, n, base, lat: la, lon: lo, star, glow, phase: rand(Math.PI * 2), collected: false, day: 0 });
  }
}
tickers.push((t) => {
  const lit = !!player.userData.lanternOn;
  for (const s of sparkles) {
    if (s.collected && s.day !== Life.day) s.collected = false;
    const d = player.position.distanceTo(s.base);
    const show = lit && !s.collected && d < 13;
    s.g.visible = show;
    if (!show) continue;
    s.g.position.copy(s.base).addScaledVector(s.n, Math.sin(t * 2 + s.phase) * 0.08);
    s.g.rotation.y = t * 1.4 + s.phase;
    s.star.rotation.z = t * 0.6;
    s.g.scale.setScalar(0.82 + Math.sin(t * 3.2 + s.phase) * 0.16);
    s.glow.scale.setScalar(0.75 + Math.sin(t * 2.6 + s.phase) * 0.18);
    if (d < 1.9) {
      s.collected = true;
      s.day = Life.day;
      s.g.visible = false;
      grantInsight(1);
      burst(s.base, 0xffe9a3, 20, 2.2);
      chime(1040);
      toast('✨ A hidden starlight sparkle! (+1 insight)');
      if (onPopup) onPopup(s.base, '✨ Starlight', '#ffe9a3');
    }
  }
});
let fishStage = 0; // 0 = idle, 1 = line cast / waiting to reel
let fishSource = 'ice'; // 'ice' at the arctic hole, 'sea' from the skiff
let scanTimer = null;
let scanPos = null; // assigned after anchor() is defined below
function renderCollection() {
  // Progress lives in the top-center tracker; the journal dialog lists the rest.
  document.getElementById('wonder-count').textContent = `${wonders.filter((w) => w.done).length} / 7`;
}
function legacyScoreParts() {
  const doneWonders = wonders.filter((w) => w.done).length;
  const hazardKinds = Object.keys(Life.hazardWins || {}).length;
  const hazardTotal = Object.values(Life.hazardWins || {}).reduce((a, b) => a + b, 0);
  const techs = (typeof Research !== 'undefined' && Research.unlocked) ? Research.unlocked.length : 0;
  const chapters = (Life.chapter || 0) + 1;
  const parts = [
    ['Generations', (Life.gen || 1) * 100],
    ['Chapters lived', chapters * 60],
    ['Wonders', doneWonders * 120],
    ['Hazard kinds', hazardKinds * 35],
    ['Hazards weathered', hazardTotal * 10],
    ['Technologies', techs * 15],
    ['Artifacts recovered', ArtifactState.count * 30],
    ['Life traits', (Life.traits || []).length * 25],
    ['Family', (Life.spouse ? 20 : 0) + (Life.kids || []).length * 10],
    ['Gold earned', Math.floor((Life.stats?.goldEarned || 0) / 2)],
    ['Bounties & rescues', ((Threats?.bounties || 0) + (Threats?.recovered || 0)) * 20],
    ['Reputation', ((Threats?.honest || 0) + (Threats?.feared || 0) + (Threats?.kind || 0)) * 10],
  ];
  return { total: parts.reduce((a, [, v]) => a + v, 0), parts };
}
function legacyScore() { return legacyScoreParts().total; }
function lifeStorySummary() {
  const eraName = (typeof researchEra === 'function') ? (TECH_ERAS[researchEra()] || 'Handmade') : 'Handmade';
  const doneWonders = wonders.filter((w) => w.done).length;
  const hazardKinds = Object.keys(Life.hazardWins || {});
  const kids = (Life.kids || []).length;
  const traits = (Life.traits || []).map((id) => TRAITS[id]?.name).filter(Boolean);
  const chapterName = CHAPTERS[Math.min(Life.chapter || 0, CHAPTERS.length - 1)].name;
  const spouse = Life.spouse ? `, beside ${Life.spouse}` : '';
  const kidLine = kids ? ` and ${kids} child${kids === 1 ? '' : 'ren'}` : '';
  const wonderLine = doneWonders ? `${doneWonders} of the seven wonders` : 'no wonders yet';
  const hazardLine = hazardKinds.length ? `${hazardKinds.length} kinds of hazard` : 'no great storms';
  const traitLine = traits.length ? ` Known as ${traits.join(', ')}.` : '';
  return `Generation ${Life.gen} reached the ${chapterName} chapter at age ${Math.round(Life.age || 20)}${spouse}${kidLine}, ` +
    `built ${wonderLine}, weathered ${hazardLine}, and carried technology to the ${eraName} era.${traitLine}`;
}
function renderJournal() {
  const list = document.getElementById('journal-list');
  if (!list) return;
  list.innerHTML = '';
  if (typeof journalTab === 'undefined') journalTab = 'story';
  for (const b of qsa('#journal-tabs .jtab')) b.classList.toggle('active', b.dataset.tab === journalTab);
  const addHeading = (text) => {
    const h = document.createElement('div');
    h.className = 'journal-eyebrow';
    h.style.margin = '10px 0 4px';
    h.textContent = text;
    list.appendChild(h);
  };
  const addRow = (text, icon = '✦', done = false) => {
    const d = document.createElement('div');
    d.className = 'goal-row' + (done ? ' done' : '');
    d.innerHTML = `<span class="goal-era">${icon}</span><span>${text}</span>`;
    list.appendChild(d);
  };
  if (journalTab === 'story') {
    addHeading('TRAVELERS');
    addRow('Pip the Sprout Keeper — brown hat, watering-can pack, quicker crops and repairs.', '🌱', activeHeroKey === 'pip');
    addRow('Nova the Starlight Explorer — navy coat, glowing scarf and a lantern that wakes after dark.', '⭐', activeHeroKey === 'nova');
    const ch = chapterNow();
    addHeading(`CHAPTER ${Life.chapter + 1} · ${ch.name.toUpperCase()} · AGE ${Math.round(Life.age || ch.age)}`);
    addRow(ch.blurb, ch.icon);
    addHeading('GOALS');
    for (const g of ch.goals) { let done = false; try { done = g.done(); } catch { /* noop */ } addRow(g.text, done ? '✓' : '○', done); }
    addHeading('YOUR STORY');
    for (const s of (Life.story || []).slice(-14)) addRow(`Day ${s.day} · ${s.text}`, s.icon || '✦');
    if (Life.epitaph) addRow(`EPITAPH · ${Life.epitaph}`, '🌅');
    if (Life.scars && Life.scars.length) {
      addHeading('SCARS');
      for (const s of Life.scars.slice(-5)) addRow(s, '🩹');
    }
    if (Life.chronicle.length) {
      addHeading(`HEARTH CHRONICLE · GEN ${Life.gen}`);
      for (const c of Life.chronicle.slice(-8)) addRow(c, '✦');
    }
    if (pendingTrait && pendingTrait.length) {
      const b = document.createElement('button');
      b.className = 'menu-btn menu-btn-small';
      b.style.marginTop = '10px';
      b.textContent = 'Choose a life trait 🌱';
      b.onclick = () => { toggleJournal(false); openTraitChoice(); };
      list.appendChild(b);
    }
  } else if (journalTab === 'family') {
    addHeading(`GENERATION ${Life.gen}`);
    addRow(Life.spouse ? `Married to ${Life.spouse}` : 'Not yet married', '❤️');
    addRow(`${Life.kids.length} child${Life.kids.length === 1 ? '' : 'ren'}`, '👶');
    for (const k of Life.kids) addRow(`${k.name || 'Child'} — ${['Baby', 'Child', 'Teen', 'Adult'][k.stage] || '?'}`, '🌱');
    addHeading('HANDS');
    if (!Life.workers.length) addRow('No hired hands yet', '🤝');
    for (const w of Life.workers) addRow(w.name, '🤝');
    addHeading('TRAITS');
    if (!Life.traits.length) addRow('No life traits chosen yet', '✦');
    for (const id of Life.traits) { const t = TRAITS[id]; if (t) addRow(`${t.name} — ${t.desc}`, t.icon); }
    addHeading('THREATS');
    addRow(`${Threats.robbersDrivenOff || 0} robbers driven off · ${Threats.bounties || 0} bounties · ${Threats.thefts || 0} thefts`, '⚠️');
    addRow(`Reputation ${Threats.reputation || 0} — ${repTier().label}`, repTier().icon, (Threats.reputation || 0) >= 2);
    addRow(`Honest ${Threats.honest || 0} · Feared ${Threats.feared || 0} · Kind ${Threats.kind || 0}`, '⚖️');
  } else if (journalTab === 'tech') {
    addHeading(`TECHNOLOGY · ${TECH_ERAS[researchEra()].toUpperCase()}`);
    addRow(`💡 ${Research.insight} insight · ${Research.unlocked.length} technologies`, '🔬');
    addHeading('UNLOCKED');
    if (!Research.unlocked.length) addRow('Nothing yet — build a workshop and research.', '🔧');
    for (const id of Research.unlocked) { const t = TECH.find((x) => x.id === id); if (t) addRow(`${t.name} — ${t.desc}`, '✓', true); }
    addHeading('NEXT');
    for (const t of TECH.filter((x) => !hasTech(x.id) && x.req.every(hasTech)).slice(0, 4)) addRow(`${t.name} — ${t.desc}`, '○');
    addHeading('TOOLS');
    addRow(`Axe ×${(tools.axe || 1).toFixed(2)} · Pick ×${(tools.pick || 1).toFixed(2)}`, '🛠️');
    addHeading(`RELICS · ${ArtifactState.count}/10`);
    if (typeof ARTIFACTS !== 'undefined') {
      for (const a of ARTIFACTS) {
        const got = !!ArtifactState.claimed[a.id];
        addRow(`${a.icon} ${a.name} — ${got ? 'claimed' : (a.taskHint || 'still guarded')}`, got ? '✓' : '🏺', got);
      }
    }
    addHeading('WORLD THREAT');
    addRow(`Predators, outlaws and storms grow with you: ×${threatScale().toFixed(2)}.`, '⚠️');
    addHeading('CARTOGRAPHY');
    const chartPct = Math.round(Chart.percent * 100);
    const nextChart = CHART_STEPS.find((s) => Chart.percent < s.p);
    addRow(`${chartPct}% charted — ${nextChart ? nextChart.text : 'the whole planet is charted.'}`, '🗺️');
  } else if (journalTab === 'wonders') {
    WORLDS.forEach((w, i) => {
      const done = wonders[i].done;
      const b = document.createElement('button');
      b.className = 'journal-entry' + (done ? ' done' : '');
      b.innerHTML = `<span class="entry-num">${w.n}</span><span class="entry-copy"><strong>${w.name}</strong><span>${done ? '✓ ' : ''}${w.moment}</span></span><span class="entry-arrow">↗</span>`;
      b.onclick = () => { toggleJournal(false); toast(`🧭 ${w.name} — ${w.where}.`); };
      list.appendChild(b);
    });
  } else if (journalTab === 'almanac') {
    addHeading('ACTIVE');
    if (!Weather.active.length) addRow('No active weather warnings', '☀️');
    for (const h of Weather.active) addRow(HAZARDS[h.id]?.name || h.id, hazardIcon(h.id) || '⚠️');
    addHeading('FORECAST');
    for (const f of Weather.forecast.length ? Weather.forecast : [{ day: Life.day + 1, id: Weather.next }]) {
      const hz = f.id ? HAZARDS[f.id] : null;
      addRow(hz ? `${hz.name} — ${hz.desc}` : 'Clear / mild', hz ? hazardIcon(f.id) : '☀️');
    }
    addHeading('COUNTERS READY');
    addRow(hazardCounterTags(Weather.next || 'thunder').join(' · ') || 'None yet', '🛡️');
    addHeading('HAZARDS SURVIVED');
    const wins = Object.entries(Life.hazardWins || {});
    if (!wins.length) addRow('None yet — read the sky.', '☀️');
    for (const [id, n] of wins) addRow(`${HAZARDS[id]?.name || id} ×${n}`, HAZARDS[id]?.icon || '⚠️', true);
    addHeading('FISHING GROUNDS');
    for (const z of FISH_ZONES) {
      const caught = z.species.filter((id) => Life.fishBook?.[id]).length;
      const names = z.species.map((id) => FISH_TYPES.find((f) => f.id === id)?.name || id).join(' · ');
      addRow(`${z.name} — ${caught}/${z.species.length} species<br><span style="opacity:.65;font-size:11px">${names}</span>`, '🎣', caught === z.species.length);
    }
  } else if (journalTab === 'legacy') {
    const sc = legacyScoreParts();
    addHeading(`LEGACY · GENERATION ${Life.gen}`);
    addRow(`Age ${Math.round(Life.age || 20)} · ${CHAPTERS[Math.min(Life.chapter || 0, CHAPTERS.length - 1)].name}`, '🌅');
    addRow(`Lifespan so far: ${Math.round(Life.age || 20)} years across ${(Life.day || 1)} days`, '⏳');
    addRow(`Final score: ${sc.total}`, '🏆', true);
    addHeading('EPITAPH');
    addRow(Life.legacy?.epitaph || Life.epitaph || 'Not yet written — your story is still unfolding.', '🪦');
    addHeading('STORY OF YOUR LIFE');
    addRow(lifeStorySummary(), '📖');
    if (Life.legacy) {
      addHeading(`ANCESTOR · GENERATION ${Life.legacy.gen}`);
      addRow(Life.legacy.story, '📜');
      addRow(`Score ${Life.legacy.score} · ${Life.legacy.epitaph}`, '🏅');
    }
    addHeading('SCORE BREAKDOWN');
    for (const [label, value] of sc.parts) addRow(`${label}: ${value}`, '•');
    addHeading('TRAITS CARRIED');
    if (!(Life.traits || []).length) addRow('No life traits chosen yet', '✦');
    for (const id of Life.traits || []) { const t = TRAITS[id]; if (t) addRow(`${t.name} — ${t.desc}`, t.icon); }
    addHeading('HAZARDS WEATHERED');
    const legacyWins = Object.entries(Life.hazardWins || {});
    if (!legacyWins.length) addRow('None yet — the sky has been kind.', '☀️');
    for (const [id, n] of legacyWins) addRow(`${HAZARDS[id]?.name || id} ×${n}`, HAZARDS[id]?.icon || '⚠️', true);
    addHeading('WONDERS COMPLETED');
    const legacyWonders = wonders.filter((w) => w.done);
    if (!legacyWonders.length) addRow('None yet', '✦');
    for (const w of legacyWonders) addRow(`${w.name} — ${w.moment}`, w.icon, true);
  }
  const fill = document.getElementById('journal-fill');
  if (fill) {
    const ch = chapterNow();
    let done = 0;
    for (const g of ch.goals) { try { if (g.done()) done++; } catch { /* noop */ } }
    fill.style.width = `${(done / ch.goals.length) * 100}%`;
  }
}
function toggleJournal(force) {
  const j = document.getElementById('journal-overlay');
  if (!j) return;
  const show = force !== undefined ? force : j.classList.contains('hidden');
  j.classList.toggle('hidden', !show);
  if (show) renderJournal();
}
renderCollection();

// ---------- inventory + survival meters (step 1: food/energy/cold + health/remedy) ----------
const inv = { wood: 0, stone: 0, gold: 0, food: 2, fish: 0, meat: 0, wool: 0, fur: 0, leather: 0, remedy: 0, egg: 0, milk: 0, meal: 0 };
const meters = { energy: 100, cold: 0, health: 100, hunger: 100, warmth: 100, morale: 80 };
const ArtifactState = { claimed: {}, count: 0 };
let threatLevel = 1;
// The wilds grow bolder as the traveler levels and the generations turn.
function threatScale() {
  const diff = settings.difficulty === 'frontier' ? 0.18 : settings.difficulty === 'cozy' ? -0.12 : 0;
  return Math.max(0.7, 1 + (threatLevel - 1) * 0.055 + ((Life.gen || 1) - 1) * 0.07 + diff);
}
let playerDead = false; // game-over gate: input + bears ignore the fallen traveler
let hitStop = 0; // tiny freeze/slow-mo on perfect dodges and heavy blows
let lastDirHit = null; // world position of the most recent attacker (damage indicator)
let combatNow = 0; // seconds, advanced in animate(); drives regen + cooldowns
let lastDamageT = -99; // last time the player took a hit (for slow recovery)
let lastDamageCause = null, lastDamageCauseAt = -99;
const PACK_BASE = 16;
let packBonus = 0;
function packSize() { return inv.wood + inv.stone + inv.gold + inv.food + (inv.fish || 0) + (inv.meat || 0) + inv.wool + inv.remedy + (inv.egg || 0) + (inv.milk || 0) + (inv.meal || 0); }
function packCap() { return PACK_BASE + packBonus; } // Big Pack research adds room
function earnGold(n = 1) {
  if (n <= 0) return;
  inv.gold += n;
  Life.stats.goldEarned = (Life.stats.goldEarned || 0) + n;
  renderStats();
}
function addItem(id, n = 1) {
  if (packSize() + n > packCap()) { toast('🎒 Pack full! (capacity ' + packCap() + ')'); return false; }
  inv[id] += n;
  try { if (id === 'gold' && Life?.stats) Life.stats.goldEarned = (Life.stats.goldEarned || 0) + n; } catch { /* Life not ready */ }
  renderStats();
  return true;
}
// Atomic barter helper: only removes when every cost item is available.
function removeItems(cost) {
  for (const k of Object.keys(cost)) if ((inv[k] || 0) < cost[k]) return false;
  for (const k of Object.keys(cost)) inv[k] -= cost[k];
  renderStats();
  return true;
}

// ---------- shelter storage (tent / hut / house) ----------
// Goods can be stashed at home so the pack stays light on expeditions. Stored
// food never spoils, and capacity grows as the shelter improves.
const shelterStore = {};
const STORE_ITEMS = ['wood', 'stone', 'gold', 'food', 'fish', 'meat', 'wool', 'fur', 'leather', 'remedy', 'egg', 'milk', 'meal'];
const STORE_NAMES = { wood: 'Wood', stone: 'Stone', gold: 'Gold', food: 'Food', fish: 'Fish', meat: 'Meat', wool: 'Wool', fur: 'Fur', leather: 'Leather', remedy: 'Remedy', egg: 'Eggs', milk: 'Milk', meal: 'Meals' };
const storeAmt = {};
let storageOpen = false;
function storageCap() {
  if (Home.house >= 4) return 128;
  if (Home.house === 3) return 96;
  if (Home.house === 2) return 72;
  if (Home.house === 1) return 48;
  return Home.tent ? 24 : 0;
}
function storageUsed() { return STORE_ITEMS.reduce((a, k) => a + (shelterStore[k] || 0), 0); }
function depositItem(id, n) {
  n = Math.max(0, Math.floor(Number(n) || 0));
  if (!STORE_NAMES[id] || n <= 0) return 0;
  const room = Math.max(0, storageCap() - storageUsed());
  const take = Math.min(n, inv[id] || 0, room);
  if (take <= 0) return 0;
  inv[id] -= take;
  shelterStore[id] = (shelterStore[id] || 0) + take;
  renderStats();
  return take;
}
function withdrawItem(id, n) {
  n = Math.max(0, Math.floor(Number(n) || 0));
  if (!STORE_NAMES[id] || n <= 0) return 0;
  const room = Math.max(0, packCap() - packSize());
  const take = Math.min(n, shelterStore[id] || 0, room);
  if (take <= 0) return 0;
  shelterStore[id] -= take;
  if (!shelterStore[id]) delete shelterStore[id];
  inv[id] = (inv[id] || 0) + take;
  renderStats();
  return take;
}
function depositAllItems(bulkOnly = false) {
  const ids = bulkOnly ? ['wood', 'stone', 'wool', 'fur', 'leather'] : STORE_ITEMS;
  let moved = 0;
  for (const id of ids) moved += depositItem(id, inv[id] || 0);
  if (moved > 0) { saveCheckpoint(); if (storageOpen) renderStorage(); }
  return moved;
}
function withdrawAllItems() {
  let moved = 0;
  for (const id of STORE_ITEMS) moved += withdrawItem(id, shelterStore[id] || 0);
  if (moved > 0) { saveCheckpoint(); if (storageOpen) renderStorage(); }
  return moved;
}
function openStorage() {
  if (playerDead) return;
  if (!shelterBuilt()) return toast('⛺ Pitch a tent (or build a hut) before you can store goods at home.');
  try { closeBuild(); closeTrade(); } catch { /* noop */ }
  storageOpen = true;
  document.getElementById('storage-overlay')?.classList.remove('hidden');
  renderStorage();
  chime(520);
}
function closeStorage() {
  storageOpen = false;
  document.getElementById('storage-overlay')?.classList.add('hidden');
}
function toggleStorageNearShelter() {
  if (storageOpen) { closeStorage(); return; }
  if (!shelterBuilt()) return toast('⛺ Storage needs a tent, hut or house (H).');
  const anchorIt = interactables.find((x) => x.id === 'home-storage') || interactables.find((x) => x.id === 'home-door');
  const near = anchorIt && player.position.distanceTo(anchorIt.pos) < 9;
  if (!near) return toast('🏠 Your storage is at your shelter — head home first.');
  openStorage();
}
function renderStorage() {
  const list = document.getElementById('storage-list');
  const sub = document.getElementById('storage-sub');
  if (!list) return;
  if (sub) sub.textContent = `${storageUsed()} / ${storageCap()} stored · pack ${packSize()} / ${packCap()} · stored goods keep fresh`;
  list.innerHTML = '';
  for (const id of STORE_ITEMS) {
    const have = inv[id] || 0, kept = shelterStore[id] || 0;
    const row = document.createElement('div');
    row.className = 'storage-row';
    const name = document.createElement('span');
    name.className = 'sname';
    name.textContent = `${ITEM_ICON[id] || '📦'} ${STORE_NAMES[id]}`;
    const counts = document.createElement('span');
    counts.className = 'scounts';
    counts.textContent = `pack ${have} · stored ${kept}`;
    const amt = document.createElement('input');
    amt.type = 'number'; amt.min = '1'; amt.max = '999'; amt.className = 'samt';
    amt.value = String(storeAmt[id] || 1);
    amt.title = 'How many to move with Store / Take';
    amt.addEventListener('input', () => { storeAmt[id] = Math.max(1, Math.floor(Number(amt.value) || 1)); });
    const mkBtn = (label, title, fn) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'loadout-btn sbtn'; b.textContent = label; b.title = title;
      b.disabled = fn.disabled;
      b.onclick = fn.onClick;
      return b;
    };
    const storeBtn = mkBtn('Store', `Store this amount of ${STORE_NAMES[id]}`, {
      disabled: have <= 0 || storageUsed() >= storageCap(),
      onClick: () => {
        const moved = depositItem(id, storeAmt[id] || 1);
        if (moved <= 0) toast(have <= 0 ? `🎒 No ${STORE_NAMES[id]} in your pack.` : '🎒 Storage is full.');
        else { toast(`🎒 Stored ${moved} ${STORE_NAMES[id]}.`); chime(600); saveCheckpoint(); }
        renderStorage();
      },
    });
    const storeAllBtn = mkBtn('All in', `Store all ${STORE_NAMES[id]}`, {
      disabled: have <= 0 || storageUsed() >= storageCap(),
      onClick: () => {
        const moved = depositAllItems(false);
        toast(moved > 0 ? `🎒 Stored ${moved} goods at home.` : '🎒 Nothing more fits.');
        renderStorage();
      },
    });
    const takeBtn = mkBtn('Take', `Take this amount of ${STORE_NAMES[id]}`, {
      disabled: kept <= 0 || packSize() >= packCap(),
      onClick: () => {
        const moved = withdrawItem(id, storeAmt[id] || 1);
        if (moved <= 0) toast(kept <= 0 ? `🎒 No ${STORE_NAMES[id]} stored.` : '🎒 Pack is full.');
        else { toast(`🎒 Took ${moved} ${STORE_NAMES[id]}.`); chime(620); saveCheckpoint(); }
        renderStorage();
      },
    });
    const takeAllBtn = mkBtn('All out', `Take all ${STORE_NAMES[id]} that fit`, {
      disabled: kept <= 0 || packSize() >= packCap(),
      onClick: () => {
        const moved = withdrawItem(id, shelterStore[id] || 0);
        toast(moved > 0 ? `🎒 Took ${moved} ${STORE_NAMES[id]}.` : '🎒 Pack is full.');
        if (moved > 0) saveCheckpoint();
        renderStorage();
      },
    });
    row.append(name, counts, amt, storeBtn, storeAllBtn, takeBtn, takeAllBtn);
    list.appendChild(row);
  }
}
document.getElementById('btn-build-storage')?.addEventListener('click', openStorage);
document.getElementById('btn-close-storage')?.addEventListener('click', closeStorage);
document.getElementById('btn-storage-leave')?.addEventListener('click', closeStorage);
document.getElementById('btn-storage-all-in')?.addEventListener('click', () => {
  const moved = depositAllItems(false);
  toast(moved > 0 ? `🎒 Stored ${moved} goods at home.` : '🎒 Nothing more fits in storage.');
  renderStorage();
});
document.getElementById('btn-storage-all-out')?.addEventListener('click', () => {
  const moved = withdrawAllItems();
  toast(moved > 0 ? `🎒 Took ${moved} stored goods.` : '🎒 Nothing stored — or your pack is full.');
  renderStorage();
});
document.getElementById('storage-overlay')?.addEventListener('pointerdown', (e) => { if (e.target.id === 'storage-overlay') closeStorage(); });
function eatFood(automatic = false) {
  if (playerDead) return false;
  // trail priority: hearty meals first, then milk, berries, raw eggs last
  const menu = [
    { k: 'meal', hunger: 55, energy: 25 },
    { k: 'meat', hunger: 38, energy: 16 },
    { k: 'milk', hunger: 18, energy: 8 },
    { k: 'food', hunger: 22, energy: 12 },
    { k: 'fish', hunger: 26, energy: 10 },
    { k: 'egg', hunger: 12, energy: 6 },
  ];
  const m = menu.find((x) => (inv[x.k] || 0) > 0);
  if (!m) {
    if (!automatic) toast('🍽️ No food — fish, farm, or forage first.');
    return false;
  }
  if (!automatic && meters.hunger > 96 && meters.energy > 95) { toast('😋 Stuffed.'); return false; }
  const mealBuff = m.k === 'meal' ? Life.pendingMealBuff : null;
  inv[m.k]--;
  meters.hunger = Math.min(100, (meters.hunger ?? 100) + m.hunger);
  meters.energy = Math.min(100, meters.energy + m.energy);
  // Freshly eaten: don't immediately nag about hunger again.
  hungerWarned = meters.hunger <= 25;
  starvingWarned = false;
  if (m.k === 'meal') {
    Life.stats.meals++;
    if (mealBuff) { applyMealBuff(mealBuff); Life.pendingMealBuff = null; }
  }
  burst(player.position.clone(), 0x9df0a8, 10, 1.6);
  chime(620);
  if (automatic) {
    const what = { meal: 'a hearty meal', meat: 'some meat', milk: 'some milk', food: 'a fruit', fish: 'a fish', egg: 'an egg' }[m.k] || m.k;
    toast(`🍽️ Health critical — Pip eats ${what} from his pack. (+${m.hunger} full)`);
  }
  else toast(m.k === 'meal' ? `🍲 ${BUFF_INFO[mealBuff]?.name || 'Hearty meal'}! (+55 full, +25 energy${mealBuff ? `, ${BUFF_INFO[mealBuff].text} today` : ''})` : `😋 +${m.hunger} full.`);
  renderStats();
  return true;
}
function autoEatIfCritical() {
  if (playerDead || meters.health > 30 || meters.hunger > 55) return false;
  return eatFood(true);
}
function useRemedy() {
  if (playerDead) return;
  if (inv.remedy <= 0) return toast('🌿 No remedy — pick glowing herbs from bushes.');
  if (meters.health > 96) return toast('💚 Health already full.');
  inv.remedy--;
  let heal = 55;
  try { heal += Research.healBonus || 0; } catch { /* early */ }
  meters.health = Math.min(100, meters.health + heal);
  lastDamageT = combatNow; // quick cure counts as care, not combat
  burst(player.position.clone(), 0x50ffaa, 22, 2.4);
  chime(700);
  toast('🌿 Natural remedy soothes you. (+55 health)');
  renderStats();
}
let wasExhausted = false, wasFreezing = false;
function meterAlerts() {
  const ex = meters.energy <= 0;
  if (ex && !wasExhausted) toast('😮‍💨 Exhausted! Eat food (F) or stand still to rest.');
  wasExhausted = ex;
  const fr = meters.cold >= 60;
  if (fr && !wasFreezing) toast('🥶 Freezing! Get off the ice — a wool parka will fix this.');
  wasFreezing = fr;
}
const statsCache = {};
function qsa(sel) {
  try { return document.querySelectorAll ? Array.from(document.querySelectorAll(sel)) : []; } catch { return []; }
}
function setText(id, v) {
  if (statsCache[id] === v) return;
  const el = document.getElementById(id);
  if (!el) return;
  statsCache[id] = v;
  el.textContent = v;
}
function renderStats() {
  // Only the resources that matter moment-to-moment.
  setText('inv-wood', inv.wood);
  setText('inv-stone', inv.stone);
  setText('inv-gold', inv.gold);
  setText('inv-wool', inv.wool || 0);
  const fish = inv.fish || 0, meat = inv.meat || 0, egg = inv.egg || 0, milk = inv.milk || 0, meal = inv.meal || 0;
  setText('inv-food', inv.food + fish + meat + egg + milk + meal);
  const foodCell = document.getElementById('food-cell');
  if (foodCell) foodCell.title = `Food — crops ${inv.food} · fish ${fish} · meat ${meat} · eggs ${egg} · milk ${milk} · meals ${meal}`;
  setText('pack-count', packSize() + '/' + packCap());
  // RPG header: level and XP, nothing else.
  try {
    setText('rpg-lvl', `⚔️ Lv ${RPG.level}`);
    setText('rpg-xp-text', `${Math.floor(RPG.xp)}/${RPG.xpNext} XP`);
    const xf = document.getElementById('xp-fill');
    if (xf) xf.style.width = `${Math.min(100, (RPG.xp / RPG.xpNext) * 100)}%`;
    // Compact status conditions live with the vitals.
    const badges = [];
    if (player.userData.swimming) {
      if ((meters.energy ?? 100) <= 0) badges.push('🫧 Sinking!');
      else if ((meters.energy ?? 100) <= 40) badges.push('😮‍💨 Tiring');
      else badges.push('🏊 Swimming');
    } else if ((meters.energy ?? 100) <= 15) badges.push('😮‍💨 Tired');
    if ((meters.hunger ?? 100) <= 25) badges.push('🍽️ Hungry');
    if ((meters.cold ?? 0) >= 60) badges.push('🥶 Freezing');
    if ((meters.morale ?? 80) >= 85) badges.push('✨ Inspired');
    if (critBuff > 0) badges.push('💥 Crit x2');
    const badgeHtml = badges.map((b) => `<span class="status-pill">${b}</span>`).join('');
    if (statsCache.badges !== badgeHtml) {
      statsCache.badges = badgeHtml;
      const bb = document.getElementById('status-badges');
      if (bb) bb.innerHTML = badgeHtml;
    }
  } catch { /* headless */ }
  const e = Math.round(meters.energy), h = Math.round(meters.health);
  if (statsCache.e !== e) {
    statsCache.e = e;
    const ef = document.getElementById('energy-fill');
    if (ef) ef.style.width = e + '%';
  }
  try {
    const ef = document.getElementById('energy-fill');
    if (ef) {
      ef.classList.toggle('swimming', !!player.userData.swimming && meters.energy > 0);
      ef.classList.toggle('sinking', !!player.userData.swimming && meters.energy <= 0);
    }
  } catch { /* headless */ }
  if (statsCache.h !== h) {
    statsCache.h = h;
    const hf = document.getElementById('health-fill');
    if (hf) { hf.style.width = Math.max(0, h) + '%'; hf.classList.toggle('low', h <= 30); }
  }
}
window.__lp = {
  inv, meters, tools, nodes, player, addItem, eatFood, packSize, packCap,
  hasAxe: () => hasAxe,
  grantAxe,
  boat: {
    get pos() { return (inBoat && craftMode === 'dock' && dockCraftG ? dockCraftG : boatGroup).position.toArray(); },
    get inBoat() { return inBoat; },
    get craft() { return craftMode; },
    get dock() { return { built: !!Home.dock, raft: !!Home.raft, boat: !!Home.boat, kind: dockCraftKind, moor: dockMoorN ? dockMoorN.toArray() : null }; },
    board: boardBoat, boardDock: () => boardBoat('dock'), leave: leaveBoat, use: boatUse,
    get mesh() { return inBoat && craftMode === 'dock' && dockCraftG ? dockCraftG : boatGroup; },
  },
  hasTarget: () => !!moveTargetN || !!activeTask,
  task: () => (activeTask ? { kind: activeTask.interact?.kind, id: activeTask.interact?.id } : null),
  autoAct: (id) => {
    const it = interactables.find((x) => x.id === id) || currentTarget;
    return it ? setAutoTask(it) : false;
  },
  dash: () => tryDash(),
  get rpg() { try { return RPG; } catch { return null; } },
  goto(lat, lon, flat, flon) { // fast-travel hook (also used by globe clicks)
    playerPos = latLonToVec3(lat, lon, 0);
    const n0 = playerPos.clone().normalize();
    playerPos = n0.clone().multiplyScalar(R + heightFor(n0) + 0.1);
    moveDirSmooth.copy(latLonToVec3(flat, flon, 0)).sub(playerPos);
    moveDirSmooth.addScaledVector(n0, -moveDirSmooth.dot(n0)).normalize();
    facing.copy(moveDirSmooth);
    lastBehind.copy(moveDirSmooth);
    clearAutoTask();
    snapFollowCamera();
  },
};
function completeWonder(id) {
  const w = wonders.find((x) => x.id === id);
  if (!w || w.done) return;
  w.done = true;
  renderCollection();
  renderJournal();
  burst(player.position.clone(), 0xffd97a, 26, 3);
  chime(740);
  toast(`🌟 Small Wonder — ${w.name}! (${wonders.filter((x) => x.done).length}/7)`);
  if (activeTask?.interact?.id === id) clearAutoTask();
  if (onGainXp) onGainXp(60, player.position.clone());
  grantInsight(2, `Wonder: ${w.name}`);
  const n = wonders.filter((x) => x.done).length;
  if (n === 2) repairBridge(0);
  if (n === 4) repairBridge(1);
  if (n === 6) repairBridge(2);
  if (n === 7) {
    setTimeout(() => { toast('🌍 The planet is whole again. Thank you, traveler.'); chime(880); globeMode = true; }, 1200);
  }
}
let toastTimer = null;
function toast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg; el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 3200);
}

// interactable definitions (positions on sphere)
function anchor(lat, lon, h = 1) {
  const b = latLonToVec3(lat, lon, 0);
  return latLonToVec3(lat, lon, heightFor(b.normalize()) + h);
}
scanPos = anchor(8, 328);
const byId = (id) => wonders.find((x) => x.id === id);
const stageHint = (id) => { const w = byId(id); return w.done ? w.hint[w.hint.length - 1] + ' ✓' : w.hint[Math.min(w.stage, w.hint.length - 1)]; };
addInteract({ id: 'flame', pos: anchor(12, 158), kind: 'A SMALL WONDER', label: () => stageHint('flame'), onUse });
addInteract({ id: 'oasis', pos: anchor(4, 110), kind: 'A SMALL WONDER', label: () => stageHint('oasis'), onUse });
addInteract({ id: 'bell', pos: anchor(14, 279), kind: 'A SMALL WONDER', label: () => 'Ring the Bell', onUse });
addInteract({ id: 'light', pos: anchor(2, 230), kind: 'A SMALL WONDER', label: () => (byId('light').done ? 'The beacon burns' : 'Light the lighthouse'), onUse, radius: 5 });
addInteract({ id: 'scan', pos: scanPos, kind: 'A SMALL WONDER', label: () => (scanTimer ? 'Scanning… hold still' : 'Scan the volcano'), onUse, radius: 4.5 });
addInteract({ id: 'aurora', pos: anchor(60, 140), kind: 'A SMALL WONDER', label: () => 'Wake the aurora', onUse, radius: 4.5 });
addInteract({ id: 'plant', pos: anchor(28, 166), kind: 'FERNWOOD', label: () => 'Nurture the sprout', onUse });
// Polar-bear combat targets are registered once the bear entities exist.
// Each entry tracks its bear live (pos updates every frame in updateBears).
let bearSeq = 0;
function registerBearInteract(b) {
  if (!b || b.interact) return;
  const it = {
    id: 'bear' + (++bearSeq), pos: b.mesh.position.clone(), bear: b, radius: 4.2,
    kind: b.adult ? '⚔️ POLAR BEAR' : '🐻 BEAR CUB',
    label: () => bearLabel(b), onUse: (t) => attackBear(b),
  };
  b.interact = it;
  addInteract(it);
}
for (const b of bears) registerBearInteract(b);
addInteract({ id: 'fish', pos: anchor(57, 118), kind: 'ICE FISHING', label: () => (fishStage === 1 ? 'Pull! (E)' : 'Cast the line'), onUse });

const FISH_TYPES = [
  { id: 'sunny-carp', name: 'Sunny Carp', icon: '🐟', w: 30, size: [0.4, 1.1] },
  { id: 'reef-flutter', name: 'Reef Flutter', icon: '🐠', w: 22, size: [0.3, 0.8] },
  { id: 'moon-eel', name: 'Moon Eel', icon: '🌙🐟', w: 12, size: [0.6, 1.4], night: true },
  { id: 'lantern-fish', name: 'Lantern Fish', icon: '🏮🐟', w: 10, size: [0.4, 0.9], night: true },
  { id: 'deep-king', name: 'Deep King', icon: '👑🐟', w: 5, size: [1.2, 2.0], sea: true },
  { id: 'ice-glimmer', name: 'Ice Glimmer', icon: '✨🐟', w: 14, size: [0.3, 0.7], ice: true },
  { id: 'golden-boot', name: 'Golden Boot', icon: '🥾✨', w: 1, size: [0.8, 0.8] },
  { id: 'silver-minnow', name: 'Silver Minnow', icon: '🐟', w: 30, size: [0.15, 0.35] },
  { id: 'dune-perch', name: 'Dune Perch', icon: '🐟', w: 24, size: [0.3, 0.6] },
  { id: 'copper-mackerel', name: 'Copper Mackerel', icon: '🐟', w: 20, size: [0.5, 1.0] },
  { id: 'sea-bream', name: 'Sea Bream', icon: '🐟', w: 18, size: [0.4, 0.9] },
  { id: 'cliff-cod', name: 'Cliff Cod', icon: '🐟', w: 14, size: [0.6, 1.3] },
  { id: 'river-trout', name: 'River Trout', icon: '🐟', w: 22, size: [0.4, 0.9] },
  { id: 'green-perch', name: 'Green Perch', icon: '🐟', w: 20, size: [0.3, 0.7] },
  { id: 'lily-perch', name: 'Lily Perch', icon: '🐟', w: 24, size: [0.2, 0.5] },
  { id: 'mud-catfish', name: 'Mud Catfish', icon: '🐟', w: 16, size: [0.6, 1.2] },
  { id: 'marsh-pike', name: 'Marsh Pike', icon: '🐟', w: 16, size: [0.5, 1.1] },
  { id: 'oasis-koi', name: 'Oasis Koi', icon: '🐠', w: 18, size: [0.4, 0.8] },
  { id: 'palm-catfish', name: 'Palm Catfish', icon: '🐟', w: 14, size: [0.5, 1.0] },
  { id: 'golden-koi', name: 'Golden Koi', icon: '✨🐠', w: 6, size: [0.4, 0.9] },
  { id: 'clown-wrasse', name: 'Clown Wrasse', icon: '🐠', w: 24, size: [0.2, 0.5] },
  { id: 'parrot-fish', name: 'Parrot Fish', icon: '🐠', w: 16, size: [0.5, 1.0] },
  { id: 'coral-grouper', name: 'Coral Grouper', icon: '🐟', w: 12, size: [0.8, 1.6] },
  { id: 'glass-squid', name: 'Glass Squid', icon: '🦑', w: 10, size: [0.4, 0.9] },
  { id: 'ghost-ray', name: 'Ghost Ray', icon: '🐟', w: 8, size: [1.0, 2.0] },
  { id: 'abyss-grouper', name: 'Abyss Grouper', icon: '🐟', w: 10, size: [1.0, 2.2] },
  { id: 'storm-marlin', name: 'Storm Marlin', icon: '🐟', w: 5, size: [1.6, 2.8] },
  { id: 'frost-char', name: 'Frost Char', icon: '🐟', w: 18, size: [0.4, 0.9] },
  { id: 'aurora-cod', name: 'Aurora Cod', icon: '🐟', w: 12, size: [0.5, 1.1] },
  { id: 'obsidian-perch', name: 'Obsidian Perch', icon: '🐟', w: 20, size: [0.3, 0.7] },
  { id: 'ember-koi', name: 'Ember Koi', icon: '🔥🐟', w: 14, size: [0.4, 0.9] },
  { id: 'lava-eel', name: 'Lava Eel', icon: '🌋🐟', w: 10, size: [0.7, 1.5] },
  { id: 'golden-arapaima', name: 'Golden Arapaima', icon: '✨🐟', w: 1, size: [1.8, 2.8], trophy: true },
  { id: 'ice-sturgeon', name: 'Ice Sturgeon', icon: '❄️🐟', w: 1, size: [1.4, 2.2], ice: true, trophy: true },
  { id: 'golden-marlin', name: 'Golden Marlin', icon: '🌟🐟', w: 1, size: [2.0, 3.0], sea: true, trophy: true },
];
// Named fishing grounds. Coast/pond zones can be fished from a shore marker;
// reef and deep-water zones are reached by skiff, raft or boat. Each ground has
// its own species pool, so the catch changes as the player explores.
const FISH_ZONES = [
  { id: 'home-pond', name: 'Lily Pad Pond', water: 'pond', lat: 10, lon: 50, radius: 4, shore: [11.8, 50], color: 0x7ddf6a, species: ['lily-perch', 'silver-minnow', 'mud-catfish'] },
  { id: 'oasis-pond', name: 'Sunstone Oasis', water: 'pond', lat: 4, lon: 112, radius: 4, shore: [7, 114], color: 0x7ad9ff, species: ['oasis-koi', 'palm-catfish', 'golden-koi'] },
  { id: 'clover-coast', name: 'Clover Coast', lat: -20, lon: 56, radius: 10, shore: [-17.6, 62], color: 0xffd97a, species: ['sunny-carp', 'silver-minnow', 'dune-perch'] },
  { id: 'dune-coast', name: 'Dune Tide', lat: -20, lon: 110, radius: 10, shore: [-17.6, 110], color: 0xe8c96a, species: ['dune-perch', 'copper-mackerel', 'sunny-carp'] },
  { id: 'fern-coast', name: 'Fernwood Shallows', lat: -20, lon: 150, radius: 10, shore: [-17.6, 150], color: 0x6fcf8a, species: ['river-trout', 'green-perch', 'silver-minnow', 'marsh-pike'] },
  { id: 'reef-island', name: 'Lighthouse Reach', lat: 2, lon: 243, radius: 9, shore: [2, 236], color: 0x9fdcff, species: ['reef-flutter', 'clown-wrasse', 'sea-bream'] },
  { id: 'reef-garden', name: 'Coral Garden', lat: 14, lon: 205, radius: 11, color: 0xff9a8a, species: ['clown-wrasse', 'parrot-fish', 'reef-flutter', 'coral-grouper'] },
  { id: 'reef-drop', name: 'Reef Drop-off', lat: -12, lon: 245, radius: 11, color: 0x8ab7ff, species: ['coral-grouper', 'glass-squid', 'ghost-ray'] },
  { id: 'cove-coast', name: 'Shell Cove', lat: -20, lon: 290, radius: 10, shore: [-17.6, 296], color: 0x7ad9ff, species: ['sea-bream', 'reef-flutter', 'silver-minnow'] },
  { id: 'ember-coast', name: 'Ember Shore', lat: -20, lon: 330, radius: 10, shore: [-17.6, 330], color: 0xff9a4a, species: ['obsidian-perch', 'ember-koi', 'lava-eel'] },
  { id: 'great-river', name: 'The Great River', water: 'pond', lat: -40, lon: 98, radius: 9, shore: [-39, 92.6], color: 0x6ac7a8, species: ['river-trout', 'marsh-pike', 'silver-minnow', 'green-perch', 'golden-arapaima'] },
  { id: 'deep-west', name: 'Deep Blue · West', lat: -50, lon: 5, radius: 14, color: 0x5a8dff, species: ['abyss-grouper', 'ghost-ray', 'deep-king'] },
  { id: 'deep-mid', name: 'Deep Blue · Meridian', lat: -45, lon: 195, radius: 14, color: 0x4a7dff, species: ['storm-marlin', 'abyss-grouper', 'lantern-fish', 'golden-boot', 'golden-marlin'] },
  { id: 'deep-east', name: 'Deep Blue · East', lat: -35, lon: 280, radius: 14, color: 0x6a9dff, species: ['storm-marlin', 'deep-king', 'ghost-ray'] },
  { id: 'blue-hole', name: 'Blue Hole', lat: 24, lon: 225, radius: 9, color: 0x9fdcff, species: ['glass-squid', 'ghost-ray', 'deep-king'] },
  { id: 'aurora-ice', name: 'Aurora Ice Hole', water: 'ice', lat: 57, lon: 118, radius: 6, color: 0xd9b8ff, species: ['ice-glimmer', 'frost-char', 'aurora-cod', 'ice-sturgeon'] },
];
const FISH_ZONE_BY_ID = Object.fromEntries(FISH_ZONES.map((z) => [z.id, z]));
for (const z of FISH_ZONES) z.centerN = latLonToVec3(z.lat, z.lon, 0).normalize();
function fishZoneAt(n) {
  return FISH_ZONES.find((z) => n.angleTo(z.centerN) * R <= z.radius) || null;
}
function makeFishingMarker(z) {
  const wet = heightFor(z.centerN) < 0.12;
  const base = z.centerN.clone().multiplyScalar(R + (wet ? 0.16 : Math.max(0.2, heightFor(z.centerN) + 0.25)));
  const g = new THREE.Group();
  const ringM = new THREE.MeshBasicMaterial({ color: z.color, transparent: true, opacity: 0.55, depthWrite: false });
  const ringR = z.water === 'pond' || z.water === 'ice' ? 1.15 : 2.2;
  const ring = new THREE.Mesh(new THREE.TorusGeometry(ringR, 0.045, 5, 24).rotateX(Math.PI / 2), ringM);
  ring.position.y = 0.02; g.add(ring);
  const post = mesh(new THREE.CylinderGeometry(0.06, 0.09, 0.8, 6), mat(0x8a6238), 0, 0.4, 0, false);
  g.add(post);
  const floatM = new THREE.MeshStandardMaterial({ color: z.color, emissive: z.color, emissiveIntensity: 0.45, flatShading: true });
  g.add(mesh(new THREE.SphereGeometry(0.16, 8, 6), floatM, 0, 0.9, 0, false));
  g.add(mesh(new THREE.ConeGeometry(0.11, 0.26, 5), mat(0xf3e9dc), 0, 1.18, 0, false));
  orientOnSphere(g, base, rand(Math.PI * 2));
  scene.add(g);
  z.marker = g; z.ring = ring; z.markerBase = base.clone();
}
function pickFish(zone, sea) {
  const night = isNight();
  const poolFor = (ids) => ids.map((id) => FISH_TYPES.find((f) => f.id === id)).filter(Boolean).filter((f) => !f.night || night);
  let pool = zone && zone.species ? poolFor(zone.species) : [];
  if (!pool.length) {
    pool = FISH_TYPES.filter((f) => {
      if (f.night && !night) return false;
      if (f.sea && !sea) return false;
      if (f.ice && sea) return false;
      return true;
    });
  }
  const total = pool.reduce((a, b) => a + b.w * (fishingTier() >= 2 && b.w <= 10 ? 1.9 : 1), 0);
  let r = Math.random() * total;
  for (const f of pool) { r -= f.w * (fishingTier() >= 2 && f.w <= 10 ? 1.9 : 1); if (r <= 0) return f; }
  return pool[0];
}
for (const z of FISH_ZONES) makeFishingMarker(z);
for (const z of FISH_ZONES) {
  if (!z.shore) continue;
  addInteract({
    id: 'fishzone-' + z.id, pos: anchor(z.shore[0], z.shore[1], 1.2), radius: 4.5,
    kind: '🎣 FISHING GROUND',
    label: () => (fishStage === 1 ? `Reel in — ${z.name}` : `Fish ${z.name}`),
    onUse: () => fishFrom('sea', z.id),
  });
}
tickers.push((t) => {
  for (const z of FISH_ZONES) {
    if (!z.marker) continue;
    const d = player.position.distanceTo(z.marker.position);
    z.marker.visible = d < 58;
    if (!z.marker.visible) continue;
    const bob = Math.sin(t * 1.7 + z.lat) * 0.035;
    z.marker.position.copy(z.markerBase).addScaledVector(z.centerN, bob);
    if (z.ring) {
      const s = 1 + Math.sin(t * 1.3 + z.lon) * 0.07;
      z.ring.scale.set(s, 1, s);
    }
  }
});
function fishFrom(source, zoneId) {
  if (playerDead || FishGame.active) return;
  const zone = zoneId ? FISH_ZONE_BY_ID[zoneId] : (source === 'ice' ? FISH_ZONE_BY_ID['aurora-ice'] : (source === 'sea' ? fishZoneAt(boatN) : null));
  if (fishStage === 0) {
    fishSource = source;
    fishStage = 1;
    chime(440);
    const first = (Life.stats.fishCaught || 0) < 2;
    const tier = fishingTier();
    toast(zone
      ? `🎣 Line cast — ${zone.name} (${zone.water === 'pond' ? 'freshwater' : zone.water === 'ice' ? 'ice hole' : 'saltwater'}). Wait, then press E.`
      : (source === 'sea' ? '🎣 Line cast into the blue — wait, then press E.' : '🎣 Line cast… wait… then press E again!'));
    setTimeout(() => {
      if (fishStage === 1 && fishSource === source) {
        burst(player.position.clone(), 0x7ad9ff, 14, 2);
        chime(880);
        toast('❗ Nibble! Press E now!');
      }
    }, first ? 1200 : Math.max(900, 2300 - tier * 350));
  } else {
    const sea = fishSource === 'sea';
    fishStage = 0;
    const spec = pickFish(zone, sea);
    if (spec.trophy || spec.w <= 8 || Math.random() < 0.22) { startFishGame(zone, spec, sea); return; }
    landFish(zone, spec, sea);
  }
}
const FishGame = { active: false, zone: null, spec: null, sea: false, pos: 0.5, dir: 1, speed: 1.0, hits: 0, misses: 0, need: 3, time: 10, sweetMin: 0.4, sweetMax: 0.6 };
function fishGameUI() {
  const el = document.getElementById('fish-minigame');
  if (!el) return;
  const title = document.getElementById('fm-title');
  const hits = document.getElementById('fm-hits');
  const marker = el.querySelector('.fm-marker');
  const sweet = el.querySelector('.fm-sweet');
  if (title) title.textContent = FishGame.spec ? `Rare catch — ${FishGame.spec.name}` : 'Something heavy is on the line…';
  if (hits) hits.textContent = `${FishGame.hits} / ${FishGame.need}`;
  if (marker) marker.style.left = `${FishGame.pos * 100}%`;
  if (sweet) { sweet.style.left = `${FishGame.sweetMin * 100}%`; sweet.style.width = `${(FishGame.sweetMax - FishGame.sweetMin) * 100}%`; }
}
function startFishGame(zone, spec, sea) {
  Object.assign(FishGame, { active: true, zone, spec, sea, pos: 0.5, dir: Math.random() < 0.5 ? -1 : 1, hits: 0, misses: 0, time: 12, need: spec.trophy ? 4 : 3, speed: spec.trophy ? 1.15 : spec.w <= 8 ? 1.0 : 0.85, sweetMin: spec.trophy ? 0.42 : 0.35, sweetMax: spec.trophy ? 0.58 : 0.65 });
  const el = document.getElementById('fish-minigame');
  if (el) { el.classList.remove('hidden', 'hit', 'miss'); fishGameUI(); }
  chime(660);
  toast(`🎣 ${spec.trophy ? 'A legend' : 'A heavy catch'} is on the line — tap E in the green!`);
}
function closeFishGame() {
  FishGame.active = false;
  const el = document.getElementById('fish-minigame');
  if (el) el.classList.add('hidden');
}
function fishGameTap() {
  if (!FishGame.active) return;
  const inSweet = FishGame.pos >= FishGame.sweetMin && FishGame.pos <= FishGame.sweetMax;
  const el = document.getElementById('fish-minigame');
  if (inSweet) {
    FishGame.hits++;
    if (el) { el.classList.add('hit'); setTimeout(() => el.classList.remove('hit'), 140); }
    chime(700 + FishGame.hits * 90);
    spawnPopup(player.position.clone(), 'REEL!', '#9df0a8', true);
  } else {
    FishGame.misses++;
    if (el) { el.classList.add('miss'); setTimeout(() => el.classList.remove('miss'), 140); }
    chime(260);
  }
  if (FishGame.hits >= FishGame.need) {
    const { zone, spec, sea } = FishGame;
    closeFishGame();
    landFish(zone, spec, sea);
  } else if (FishGame.misses >= 3) {
    const spec = FishGame.spec;
    closeFishGame();
    toast(`🐟 The ${spec?.name || 'fish'} tears free — it was too strong.`);
    chime(220);
  } else fishGameUI();
}
function landFish(zone, spec, sea) {
  const sz = (spec.size[0] + Math.random() * (spec.size[1] - spec.size[0])).toFixed(1);
  const tier = fishingTier();
  const count = 1 + (tier >= 2 && Math.random() < 0.5 ? 1 : 0) + (tier >= 3 && Math.random() < 0.35 ? 1 : 0);
  Life.stats.fishCaught = (Life.stats.fishCaught || 0) + count;
  Life.fishBook = Life.fishBook || {};
  const prev = Life.fishBook[spec.id];
  const isRecord = !prev || Number(sz) > prev.best;
  Life.fishBook[spec.id] = { n: (prev?.n || 0) + count, best: isRecord ? Number(sz) : prev.best, name: spec.name };
  let got = 0;
  const dropItem = sea ? 'fish' : 'food';
  for (let i = 0; i < count; i++) { if (!addItem(dropItem, 1)) break; got++; }
  const overflow = count - got;
  if (overflow > 0) dropCrate(dropItem, overflow, player.position.clone());
  const trophy = !!spec.trophy;
  if (trophy) {
    Life.stats.trophies = (Life.stats.trophies || 0) + 1;
    inv.gold = (inv.gold || 0) + 5;
    meters.morale = Math.min(100, (meters.morale || 80) + 10);
    pushStory(`Landed a ${spec.name} — a true trophy of ${zone?.name || 'the sea'}.`, '🏆');
    saveCheckpoint();
  }
  burst(player.position.clone(), trophy ? 0xffd97a : 0x7ad9ff, trophy ? 40 : 30, 3);
  chime(660); setTimeout(() => chime(880), 120);
  const many = got > 1 ? ` ×${got}` : '';
  toast(got > 0
    ? `${spec.icon || '🐟'} ${spec.name} ${sz}kg${many}! (+${got} ${dropItem}${overflow ? `, ${overflow} crated📦` : ''}${isRecord ? ' — NEW RECORD!' : ''})${trophy ? ' — TROPHY! +5🪙' : ''}${zone ? ` — ${zone.name}` : ''}`
    : `🎒 Pack full — the ${spec.name} went into a crate at your feet!`);
  if (sea) { if (onGainXp) onGainXp(trophy ? 55 : isRecord ? 25 : 14, player.position.clone()); grantInsight(trophy ? 4 : 1, trophy ? `Trophy: ${spec.name}` : 'Caught a fish'); }
  else if (onGainXp) onGainXp(trophy ? 50 : isRecord ? 22 : 12, player.position.clone());
}
tickers.push((t, dt) => {
  if (!FishGame.active) return;
  FishGame.time -= dt;
  FishGame.pos += FishGame.dir * FishGame.speed * dt;
  if (FishGame.pos > 0.98) { FishGame.pos = 0.98; FishGame.dir = -1; }
  else if (FishGame.pos < 0.02) { FishGame.pos = 0.02; FishGame.dir = 1; }
  fishGameUI();
  if (FishGame.time <= 0) {
    const spec = FishGame.spec;
    closeFishGame();
    toast(`🐟 The line goes slack — the ${spec?.name || 'fish'} is gone.`);
    chime(220);
  }
});
document.getElementById('fish-minigame')?.addEventListener('pointerdown', (e) => { e.preventDefault(); e.stopPropagation(); fishGameTap(); });
addInteract({ id: 'shell', pos: anchor(4, 284), kind: 'SHELL COVE', label: () => 'Pick up the shell', onUse });
addInteract({ id: 'shell2', pos: anchor(2, 287), kind: 'SHELL COVE', label: () => 'Pick up the shell', onUse });
addInteract({ id: 'shell3', pos: anchor(8, 290), kind: 'SHELL COVE', label: () => 'Pick up the shell', onUse });
addInteract({ id: 'lagoon', pos: latLonToVec3(-8, 288, 0.6), kind: 'SHELL COVE', label: () => 'Wade into water', onUse, radius: 4.5 });

function onUse(it) {
  const p = player.position.clone();
  if (it.id === 'flame') {
    const w = byId('flame');
    if (w.done) { burst(p, 0xff9a3d, 10, 2); return toast('The flame dances for you.'); }
    w.stage++;
    fireCone.scale.multiplyScalar(1.25); fireLight.intensity += 5;
    burst(p, 0xff8c2e, 20, 2.5); chime(540 + w.stage * 60);
    if (w.stage >= 3) completeWonder('flame');
    else toast(`🔥 Tended (${w.stage}/3) — the path brightens.`);
  } else if (it.id === 'oasis') {
    const w = byId('oasis');
    if (w.done) { burst(p, 0x4fc3d8, 10, 2); return toast('The oasis ripples in the sun.'); }
    w.stage++;
    if (w.stage === 1) { oasisPond.scale.setScalar(0.85); burst(p, 0xe6c47c, 16, 2); chime(520); toast('🏜️ Sand brushed clear! Now turn the sunstones (E).'); }
    else if (w.stage === 2) {
      sunstoneMats.forEach((m) => (m.emissiveIntensity = 1.4));
      oasisPond.scale.setScalar(1.05);
      burst(p, 0xffc93d, 18, 2.4); chime(640); toast('☀️ The sunstones hum! One last push (E).');
    } else {
      oasisPond.scale.setScalar(1.3);
      burst(p, 0x4fc3d8, 24, 3); completeWonder('oasis');
    }
  } else if (it.id === 'bell') {
    const bellMesh = bellGroup.getObjectByName('bell');
    if (bellMesh && !bellMesh.userData.ringing) {
      bellMesh.userData.ringing = true;
      setTimeout(() => { if (bellMesh) { bellMesh.userData.ringing = false; bellMesh.rotation.z = 0; } }, 2500);
    }
    burst(p, 0xffe9a3, 18, 2.4); chime(880); completeWonder('bell');
  } else if (it.id === 'light') {
    if (byId('light').done) { burst(p, 0xffe9a3, 10, 2); return toast('The beacon sweeps the reef.'); }
    reefLampM.emissiveIntensity = 2.4;
    reefBeamM.opacity = 0.4;
    reefLight.intensity = 40;
    burst(p, 0xffe9a3, 22, 3); chime(760); completeWonder('light');
  } else if (it.id === 'scan') {
    if (byId('scan').done) return toast('The mountain keeps its stories. You carry one now.');
    if (scanTimer) return toast('🔭 Scanning… hold still at the tripod!');
    chime(500); toast('🔭 Scanning the crater… hold still!');
    scanTimer = setTimeout(() => {
      scanTimer = null;
      if (player.position.distanceTo(scanPos) < 7) {
        burst(player.position.clone(), 0xff7a2a, 24, 3); completeWonder('scan');
      } else toast('Scan interrupted — hold still at the tripod.');
    }, 2600);
  } else if (it.id === 'aurora') {
    if (byId('aurora').done) { burst(p, 0x50ffaa, 12, 2); return toast('The sky is awake because of you.'); }
    aurora.target = 1;
    burst(p, 0x50ffaa, 24, 3); chime(820); completeWonder('aurora');
  } else if (it.id === 'plant') {
    const s = window.__sprout;
    if (s) { s.scale.multiplyScalar(1.15); }
    burst(p, 0x9df0a8, 16, 2); chime(560); toast('🌿 The ancient sprout unfurls a new leaf.');
  } else if (it.id.startsWith('bear')) {
    if (it.bear) attackBear(it.bear);
    else {
      const b = window.__bear;
      if (b) b.scale.multiplyScalar(1.04);
      burst(p, 0xffffff, 20, 2.2); chime(500); toast('The bear regards you with ancient calm.');
    }
  } else if (it.id === 'fish') {
    fishFrom('ice');
  } else if (it.id.startsWith('shell')) {
    const idx = { shell: 0, shell2: 1, shell3: 2 }[it.id];
    const sh = shellMeshes[idx];
    if (sh && sh.visible) { sh.visible = false; burst(p, 0xf7c8c8, 14, 2); chime(620); toast('🐚 Pocketed! The cove has more.'); }
    else toast('Your pockets jingle with shells.');
  } else if (it.id === 'lagoon') {
    burst(p, 0x54e0d0, 20, 2.5); chime(580); toast('Warm shallows. Somewhere east, a bell waits to ring.');
  }
}

// ---------- polar-bear combat + health ----------
// Adults (scale >= 0.9) guard their ground: wander home, chase inside 7u,
// telegraph a heavy swipe inside 3u (dodge with Q!), swipe for 10-16 damage.
// Cubs never attack — they flee.
// One click/E locks the bear: the hero pursues and auto-swings until it falls.
// Health regens slowly out of combat; 🌿 remedy heals fast.
const BEAR_AGGRO = 7, BEAR_STRIKE = 3.1, BEAR_LEASH = 14;
const BEAR_OFFBIOME_SPEED = 0.5, BEAR_OFFBIOME_DAMAGE = 0.4;
let playerAttackCd = 0;
function bearLabel(b) {
  if (b.dead) return 'The bear is still… (victory)';
  if (b.cub) return `Cub ${Math.ceil(b.hp)}/${b.maxHp} — tap to shoo`;
  return `Bear ❤ ${Math.ceil(b.hp)}/${b.maxHp} — tap to fight`;
}
function flashDamage() {
  if (settings.effects === 'reduced') return;
  const f = document.getElementById('damage-flash');
  if (!f) return;
  f.classList.add('show');
  setTimeout(() => f.classList.remove('show'), 160);
}
function showDamageDirection(from) {
  if (!from || settings.effects === 'reduced') return;
  const el = document.getElementById('damage-dir');
  if (!el) return;
  const up = player.position.clone().normalize();
  const to = from.clone().sub(player.position);
  to.addScaledVector(up, -to.dot(up));
  if (to.lengthSq() < 1e-6) return;
  const right = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 0);
  const camUp = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 1);
  const ang = Math.atan2(to.dot(right), to.dot(camUp));
  const arrow = el.querySelector('span');
  if (arrow) arrow.style.transform = `rotate(${ang - Math.PI / 2}rad)`;
  el.classList.remove('hidden');
  clearTimeout(showDamageDirection._t);
  showDamageDirection._t = setTimeout(() => el.classList.add('hidden'), 650);
}
function damagePlayer(amount, from, cause) {
  if (playerDead || meters.health <= 0) return;
  // dash i-frames: a well-timed roll avoids the hit entirely and empowers the riposte
  if (dashIFrames > 0) {
    critBuff = Math.max(critBuff, 2);
    hitStop = Math.max(hitStop, 0.16);
    camShake = Math.max(camShake, 0.3);
    spawnPopup(player.position.clone(), 'PERFECT DODGE! 💨', '#9fdcff', true);
    chime(1180);
    return;
  }
  if (cause) { lastDamageCause = cause; lastDamageCauseAt = combatNow; }
  if (from) { lastDirHit = from.clone(); showDamageDirection(from); }
  meters.health = Math.max(0, meters.health - amount * (settings.difficulty === 'cozy' ? 0.5 : 1));
  lastDamageT = combatNow;
  if (amount >= 15) hitStop = Math.max(hitStop, 0.035);
  sfxHurt();
  flashDamage();
  spawnPopup(player.position.clone(), `-${amount * (settings.difficulty === 'cozy' ? 0.5 : 1)}`, '#ff8787');
  burst(player.position.clone(), 0xe03131, 12, 2.2);
  chime(160);
  // knockback: shove the traveler a step away from the swipe
  if (from) {
    const n = playerPos.clone().normalize();
    const away = player.position.clone().sub(from).addScaledVector(n, -player.position.clone().sub(from).dot(n));
    if (away.lengthSq() > 1e-6) {
      away.normalize();
      const ax = new THREE.Vector3().crossVectors(n, away).normalize();
      playerPos.applyAxisAngle(ax, 1.1 / R);
    }
  }
  renderStats();
  if (meters.health <= 0) killPlayer();
}
function attackBear(b) {
  if (!b || b.dead || playerDead) return;
  const d = player.position.distanceTo(b.mesh.position);
  if (d > 4.6) { toast(b.adult ? '⚠️ Too far — step closer to strike.' : 'The cub scampers just out of reach.'); return; }
  if (playerAttackCd > 0) return;
  playerAttackCd = Math.max(0.3, window.__rpgSwing || 0.55);
  startAttack(); // diagonal slash
  // damage lands mid-swing so the hit matches the axe visually
  setTimeout(() => {
    if (b.dead || playerDead) return;
    if (player.position.distanceTo(b.mesh.position) > 5.2) return; // whiffed: bear moved away
    let dmg = Math.round((12 + Math.random() * 8) * (tools.axe || 1) * meleeMult());
    if (critBuff > 0) { dmg = Math.round(dmg * 1.8); critBuff--; toast('💥 Critical strike!'); }
    b.hp -= dmg;
    wearWeapon(Loadout.melee, 0.6);
    b.hitFlash = 1;
    burst(b.mesh.position.clone(), 0xffd97a, 14, 2.4);
    spawnPopup(b.mesh.position.clone(), `-${dmg}`, dmg >= 30 ? '#ffb35a' : '#ffffff');
    chime(300); sfxHit();
    toast(b.cub ? `You shoo the cub (${dmg} dmg) — it flees!` : `🪓 You strike the bear for ${dmg}! (${Math.max(0, Math.ceil(b.hp))}/${b.maxHp})`);
    if (b.hp <= 0) killBear(b);
    else if (b.cub) {
      // cubs bolt from the swing: pick a flight target away from the player
      const n = b.pos.clone().normalize();
      const away = b.pos.clone().sub(player.position).addScaledVector(n, -b.pos.clone().sub(player.position).dot(n)).normalize();
      const ax = new THREE.Vector3().crossVectors(n, away);
      if (ax.lengthSq() > 1e-6) { ax.normalize(); b.fleeTarget = b.pos.clone().applyAxisAngle(ax, 8 / R); }
      b.wanderT = 0;
    }
    renderStats();
  }, 220);
}
function killBear(b) {
  b.dead = true;
  b.hp = 0;
  b.windup = 0;
  hideDangerRing(b);
  burst(b.mesh.position.clone(), 0xffffff, 26, 3);
  burst(b.mesh.position.clone(), 0xe03131, 14, 2);
  chime(240);
  if (b.interact) b.interact.kind = '🏆 BEAR BESTED';
  if (activeTask?.interact?.bear === b) clearAutoTask();
  if (b.cub) { toast('The cub yelps and plays dead… it will scamper off soon.'); if (onGainXp) onGainXp(10, b.mesh.position.clone()); }
  else {
    Threats.bearsBested = (Threats.bearsBested || 0) + 1;
    toast('🐻‍❄️ You bested the polar bear! Rest — health recovers slowly. (+2 food, +4 meat)');
    addItem('food', 2);
    addItem('meat', 4);
    if (onGainXp) onGainXp(45, b.mesh.position.clone());
    spawnPopup(b.mesh.position.clone(), '❄️ Frost Pelt +2🍎 +4🍖', '#9fdcff');
  }
  if (b.artifactGuardian) {
    const msg = claimArtifact(b.artifactGuardian);
    if (msg) toast(msg);
  }
  saveCheckpoint(); // a victory is worth remembering quietly
}
function killPlayer() {
  if (playerDead) return;
  // life scars: a death is part of the story, never a punishment
  Life.scars = Life.scars || [];
  const scar = `Day ${Life.day}: went down in ${chapterNow().name}. Got up again.`;
  Life.scars.push(scar);
  if (Life.scars.length > 12) Life.scars.shift();
  pushStory(scar, '🩹');
  Life.chronicle.push(scar);
  try { grantInsight(1, 'Resilience'); } catch { /* early */ }
  playerDead = true;
  inBoat = false;
  fishStage = 0;
  player.visible = true;
  if (scanTimer) { clearTimeout(scanTimer); scanTimer = null; }
  moveTargetN = null;
  clearAutoTask();
  burst(player.position.clone(), 0xe03131, 30, 3);
  chime(110);
  const g = document.getElementById('gameover');
  if (g) g.classList.remove('hidden');
  const title = document.getElementById('gameover-title');
  if (title && lastDamageCause === 'drowning' && combatNow - lastDamageCauseAt < 4) {
    title.textContent = 'You grew tired and sank beneath the waves…';
    const eyebrow = document.querySelector('.gameover-eyebrow');
    if (eyebrow) eyebrow.textContent = 'THE DEEP CLAIMED YOU';
  } else if (title && lastDamageCause === 'starvation' && combatNow - lastDamageCauseAt < 4) {
    title.textContent = 'Starvation claimed you…';
    const eyebrow = document.querySelector('.gameover-eyebrow');
    if (eyebrow) eyebrow.textContent = 'HUNGER TOOK ITS TOLL';
  } else if (title && lastDamageCause && combatNow - lastDamageCauseAt < 4) {
    title.textContent = `Mauled by ${lastDamageCause}…`;
    const eyebrow = document.querySelector('.gameover-eyebrow');
    if (eyebrow) eyebrow.textContent = 'THE WILD CLAIMED YOU';
  }
  const sub = document.getElementById('gameover-sub');
  if (settings.permadeath) {
    if (sub) sub.textContent = 'An iron life ends here. The chronicle remains.';
    const btn = document.getElementById('btn-permadeath');
    if (btn) btn.classList.remove('hidden');
    return;
  }
  if (sub) sub.textContent = loadSave() ? 'Returning to your last save…' : 'Returning to the farmstead…';
  const pbtn = document.getElementById('btn-permadeath');
  if (pbtn) pbtn.classList.add('hidden');
  setTimeout(respawnAtSave, 2600);
}
function respawnAtSave() {
  // soft death: keep your best axe and your fish — only lose half your loose food
  const keepAxe = tools.axe || 1, keepFish = inv.fish || 0, keepHasAxe = hasAxe;
  const snap = loadSave();
  const g = document.getElementById('gameover');
  if (g) g.classList.add('hidden');
  if (snap) applySave(snap, true);
  else {
    // no save yet: restart fresh at the farmstead with full health
    meters.health = 100; meters.energy = 100; meters.cold = 0;
    playerPos = latLonToVec3(2, 50, 0);
    const n0 = playerPos.clone().normalize();
    playerPos = n0.clone().multiplyScalar(R + heightFor(n0) + 0.1);
  }
  if ((tools.axe || 1) < keepAxe) tools.axe = keepAxe;
  if (keepHasAxe) hasAxe = true;
  if ((inv.fish || 0) < keepFish) { inv.fish = keepFish; }
  inv.food = Math.ceil((inv.food || 0) / 2); // half your berries spill, the rest stays
  playerDead = false;
  swimSink = 0; swimWarnStage = 0; drownTickT = 0;
  lastDamageT = combatNow;
  renderStats();
  toast('🧭 Back on your feet. Axe and fish kept — only lost half your 🍎.');
}
// slow recovery: +2/s after 6s without taking a hit (also ticks while walking)
function updateHealth(dt) {
  if (playerDead || meters.health <= 0) return;
  if (combatNow - lastDamageT > 6 && meters.health < 100) {
    meters.health = Math.min(100, meters.health + 2 * dt);
    renderStats();
  }
  if (playerAttackCd > 0) playerAttackCd -= dt;
}
// Per-frame bear brains + animation. Bears walk on the sphere (great-circle
// steps), so they chase and flee correctly anywhere on the tiny planet.
function updateBears(t, dt) {
  for (const b of bears) {
    const anim = b.mesh.userData.bearAnim;
    if (b.interact) b.interact.pos.copy(b.mesh.position);
    if (b.attackCd > 0) b.attackCd -= dt;
    if (b.hitFlash > 0) b.hitFlash = Math.max(0, b.hitFlash - dt * 3);
    if (b.dead) {
      // toppled: roll onto the side and settle (stays as a trophy of the fight)
      b.mesh.rotation.z += 0; // orientation is basis-driven; use a tip offset below
      b.tip = Math.min(1, (b.tip || 0) + dt * 1.2);
      const n = b.pos.clone().normalize();
      b.mesh.position.copy(n).multiplyScalar(R + heightFor(n) + 0.1 - 0.25 * b.tip);
      bearSurfaceOrient(b);
      b.mesh.rotateX(1.35 * b.tip);
      if (anim) {
        for (const leg of anim.legs) leg.rotation.z *= 0.9;
        anim.headPivot.rotation.z = -0.5 * b.tip;
        anim.body.position.y = 0.9;
      }
      continue;
    }
    const n = b.pos.clone().normalize();
    const toPlayer = player.position.clone().sub(b.mesh.position);
    const dist = toPlayer.length();
    const homeD = b.pos.distanceTo(b.home);
    const inBiome = biomeAt(n) === b.biome;
    const playerInBiome = biomeAt(player.position.clone().normalize()) === b.biome;
    const outside = !inBiome || homeD > BEAR_LEASH;
    const speedMult = outside ? BEAR_OFFBIOME_SPEED : 1;
    const damageMult = outside ? BEAR_OFFBIOME_DAMAGE : 1;
    b.discomfort = Math.max(0, (b.discomfort || 0) + ((outside || (b.adult && !playerInBiome && dist < BEAR_AGGRO)) ? dt : -dt * 2.5));
    if (b.adult && b.discomfort > 1.1 && !b.retreatT) {
      b.retreatT = 3;
      b.discomfort = 0;
      b.windup = 0;
      hideDangerRing(b);
      if (!inBiome && !b.comfortAnnounced) {
        b.comfortAnnounced = true;
        toast('🐻‍❄️ The polar bear feels the warmth away from Northlight — it lumbers back to the ice.');
      }
    }
    if (b.retreatT > 0 && homeD < 2) {
      b.retreatT = 0;
      b.discomfort = 0;
      b.comfortAnnounced = false;
    }
    let moveDir = null, speed = 0, engaged = false;
    if (!playerDead && b.adult) {
      if (b.retreatT > 0) {
        // uncomfortable: abandon the hunt and head for home
        b.retreatT -= dt;
        const toHome = b.home.clone().sub(b.pos);
        const flat = toHome.addScaledVector(n, -toHome.dot(n));
        if (flat.lengthSq() > 1e-6) { moveDir = flat.normalize(); speed = 2.2 * speedMult; }
        else b.retreatT = 0;
      } else if (dist < BEAR_STRIKE && playerInBiome) {
        // strike range: plant the feet and fight. Facing is handled here alone
        // (one capped pivot per frame) — the wander below stands down while
        // engaged so the bear can't double-turn and snap.
        engaged = true;
        // strike range: face the traveler, telegraph the heavy swipe (red flash +
        // rear-up), then land it - dash (Q) through the flash for a Clean Dodge.
        // Committed aim: track fast while open, barely track mid-windup so a
        // late dash actually dodges (and bears can't snap-turn mid-swing).
        const flat = toPlayer.addScaledVector(n, -toPlayer.dot(n));
        if (flat.lengthSq() > 1e-6) bearTurnToward(b, flat.normalize(), dt, b.windup > 0 ? 0.6 : 2.4);
        if (b.windup > 0) {
          b.windup -= dt;
          b.attackT = 0.65; // hold the rear-up through the telegraph
          updateDangerRing(b, b.windup, b.windupMax || 0.7);
          if (b.windup <= 0) {
            b.attackCd = 1.35;
            b.attackT = 0.65;
            hideDangerRing(b);
            setTimeout(() => {
              const playerStillInBiome = biomeAt(player.position.clone().normalize()) === b.biome;
              const reach = b.guardianSpecial === 'slam' ? 4.3 : BEAR_STRIKE + 0.6;
              if (!b.dead && !playerDead && b.retreatT <= 0 && playerStillInBiome && player.position.distanceTo(b.mesh.position) < reach) {
                damagePlayer(Math.round((10 + Math.random() * 6) * (b.strikeMult || 1) * threatScale()), b.mesh.position);
                toast(b.guardianSpecial === 'slam' ? '🐻‍❄️ The guardian bear slams the ice! The shockwave catches you — dodge (Q)!' : '🐻‍❄️ The bear swipes you! Tap the bear to fight back — or dodge (Q)!');
              }
              if (b.guardianSpecial === 'slam') burst(b.mesh.position.clone().addScaledVector(b.pos.clone().normalize(), 0.12), 0xbfe9ff, 26, 3);
            }, 140);
          }
        } else if (b.attackCd <= 0) {
          b.windup = b.windupMax = b.guardianSpecial ? 0.95 : 0.7;
          b.strikeMult = damageMult;
          updateDangerRing(b, b.windup, b.windupMax);
          sfxBear();
          b.hitFlash = Math.max(b.hitFlash, 0.25);
          burst(b.mesh.position.clone().addScaledVector(n, 1.2), 0xe03131, 8, 1.6);
          spawnPopup(b.mesh.position.clone(), '❗', '#ff6b6b', true);
          chime(140);
        }
      } else if (dist < BEAR_AGGRO && homeD < BEAR_LEASH && playerInBiome) {
        // chase the traveler across the ice
        const flat = toPlayer.addScaledVector(n, -toPlayer.dot(n));
        if (flat.lengthSq() > 1e-6) { moveDir = flat.normalize(); speed = 4.2 * speedMult; }
      } else if (homeD > 4) {
        // leashed or uncomfortable: amble home
        const toHome = b.home.clone().sub(b.pos);
        const flat = toHome.addScaledVector(n, -toHome.dot(n));
        if (flat.lengthSq() > 1e-6) { moveDir = flat.normalize(); speed = 1.6; }
      }
    }
    if (!moveDir && !b.adult) {
      // cubs: flee the player, otherwise scamper around home
      if (!playerDead && dist < 5) {
        const away = b.pos.clone().sub(player.position);
        const flat = away.addScaledVector(n, -away.dot(n));
        if (flat.lengthSq() > 1e-6) { moveDir = flat.normalize(); speed = 3.4; }
      }
    }
    if (!moveDir && !engaged) {
      // idle wander: pick a new nearby heading every few seconds
      b.wanderT -= dt;
      if (b.wanderT <= 0 || !b.target) {
        b.wanderT = rand(2.5, 6);
        // amble along a corridor: deviate from the current heading instead of
        // spinning to a fully random tangent (that read as a twitchy bear)
        const base = b.facing.clone().addScaledVector(n, -b.facing.dot(n));
        if (base.lengthSq() < 1e-6) base.copy(lastBehind);
        else base.normalize();
        b.target = base.applyAxisAngle(n, rand(-1.1, 1.1));
        b.target.addScaledVector(n, -b.target.dot(n));
        if (b.target.lengthSq() < 1e-6) b.target = null;
        else b.target.normalize();
      }
      if (b.fleeTarget) {
        const toF = b.fleeTarget.clone().sub(b.pos);
        const flat = toF.addScaledVector(n, -toF.dot(n));
        if (flat.length() < 1) b.fleeTarget = null;
        else { moveDir = flat.normalize(); speed = 3.0; }
      } else if (b.pos.distanceTo(b.home) < 10) {
        moveDir = b.target; speed = b.cub ? 1.6 : 0.9;
      } else {
        const toHome = b.home.clone().sub(b.pos);
        const flat = toHome.addScaledVector(n, -toHome.dot(n));
        if (flat.lengthSq() > 1e-6) { moveDir = flat.normalize(); speed = 1.4; }
      }
    }
    if (moveDir && speed > 0 && !engaged) {
      bearTurnToward(b, moveDir, dt, b.cub ? 3.4 : 1.9);
      const axis = new THREE.Vector3().crossVectors(n, b.facing);
      if (axis.lengthSq() > 1e-6) {
        axis.normalize();
        b.pos.applyAxisAngle(axis, (speed * dt) / R);
        const nn = b.pos.clone().normalize();
        b.pos.copy(nn).multiplyScalar(R + heightFor(nn) + 0.1);
      }
    }
    b.speedNow += ((moveDir ? speed : 0) - b.speedNow) * Math.min(1, 5 * dt);
    if (b.attackT > 0) b.attackT -= dt;
    // place + orient on the sphere
    const nn = b.pos.clone().normalize();
    b.mesh.position.copy(nn).multiplyScalar(R + heightFor(nn) + 0.1);
    bearSurfaceOrient(b);
    // --- animation: amble scales with speed, attack rears up, hits flinch ---
    if (anim) {
      const amble = b.cub ? 7 : 3.2;
      b.phase += dt * (1.2 + b.speedNow * (b.cub ? 2.2 : 1.6));
      const s = Math.sin(b.phase * amble * 0.55);
      const amp = 0.12 + Math.min(b.speedNow / 4, 1) * 0.5;
      // model faces +X, so a forward stride swings legs around Z (around X they
      // splayed sideways like the splits)
      anim.legs[0].rotation.z = s * amp; anim.legs[3].rotation.z = s * amp;
      anim.legs[1].rotation.z = -s * amp; anim.legs[2].rotation.z = -s * amp;
      anim.body.rotation.z = s * 0.05;
      anim.body.position.y = 0.9 + Math.abs(Math.cos(b.phase * amble * 0.55)) * 0.07 * (0.5 + Math.min(b.speedNow, 3));
      // rear-up swipe: lift the head, pin the ears, lash the tail
      const atk = b.attackT > 0 ? Math.sin((b.attackT / 0.65) * Math.PI) : 0;
      b.mesh.rotateZ(atk * 0.35);
      anim.headPivot.rotation.z = Math.sin(t * 1.1 + b.phase) * 0.08 + atk * 0.7;
      anim.headPivot.rotation.y = Math.sin(t * 0.7 + b.phase) * 0.15;
      anim.tail.rotation.x = Math.sin(t * 3 + b.phase) * 0.4 + atk * 0.8;
      if (b.hitFlash > 0) {
        // flinch: dip the head and shudder while the axe connects
        anim.headPivot.rotation.z -= b.hitFlash * 0.5;
        anim.body.position.y -= b.hitFlash * 0.12;
      } else {
        // idle breathing + ear twitches when standing still
        if (b.speedNow < 0.3 && atk <= 0) {
          anim.body.scale.y = 0.9 + Math.sin(t * 2 + b.phase) * 0.02;
          anim.headPivot.rotation.z += Math.sin(t * 0.9 + b.phase * 2) * 0.04;
        } else anim.body.scale.y = 0.9;
      }
    }
  }
}
tickers.push((t, dt) => updateBears(t, dt));

// ---------- villagers: friendly faces across the zones, each happy to trade ----------
// Gold has no wild source — villagers are how it enters the traveler's pack.
const ITEM_ICON = { wood: '🪵', stone: '🪨', gold: '🪙', food: '🍎', fish: '🐟', meat: '🍖', wool: '🐑', fur: '🟫', leather: '🟤', remedy: '🌿', egg: '🥚', milk: '🥛', meal: '🍲' };
const fmtItems = (obj) => Object.entries(obj).map(([k, n]) => `${n} ${ITEM_ICON[k] || k}`).join(' + ') || '—';
function makeVillager({ coat = 0xe8a33d, hat = 'straw', hatColor = 0xe8d27a, skin = 0xf2c49b } = {}) {
  const g = new THREE.Group();
  const coatM = mat(coat), coatDark = mat(new THREE.Color(coat).multiplyScalar(0.72).getHex());
  const skinM = mat(skin), skinDark = mat(new THREE.Color(skin).multiplyScalar(0.88).getHex());
  const pants = mat(0x4a3a2c), leather = mat(0x3f2e20), leatherL = mat(0x6b4a2f);
  const hairM = mat(0x3a2a1e), eyeM = mat(0x181310), eyeWM = mat(0xfdfbf7), mouthM = mat(0x8a4a42);
  // legs + boots (6-sided origami facets)
  for (const s of [-1, 1]) {
    const hip = new THREE.Group();
    hip.position.set(s * 0.15, 1.0, 0);
    hip.add(mesh(new THREE.CylinderGeometry(0.115, 0.095, 0.5, 6), pants, 0, -0.25, 0));
    hip.add(mesh(new THREE.CylinderGeometry(0.12, 0.13, 0.15, 6), leather, 0, -0.52, 0));
    hip.add(mesh(new THREE.BoxGeometry(0.16, 0.13, 0.24), leather, 0, -0.6, 0.05, false));
    hip.add(mesh(new THREE.BoxGeometry(0.18, 0.045, 0.22), leatherL, 0, -0.65, 0.09, false));
    g.add(hip);
  }
  g.add(mesh(new THREE.CylinderGeometry(0.29, 0.31, 0.18, 6), pants, 0, 1.02, 0));
  const torso = new THREE.Group();
  torso.position.y = 1.0;
  g.add(torso);
  torso.add(mesh(new THREE.CylinderGeometry(0.27, 0.32, 0.54, 6), coatM, 0, 0.42, 0));
  torso.add(mesh(new THREE.CylinderGeometry(0.31, 0.31, 0.08, 6), leather, 0, 0.19, 0));
  torso.add(mesh(new THREE.BoxGeometry(0.085, 0.075, 0.04), mat(0xd9b34a), 0, 0.19, 0.3, false));
  torso.add(mesh(new THREE.BoxGeometry(0.24, 0.20, 0.03), coatDark, 0, 0.46, 0.275, false));
  for (const s of [-1, 1]) {
    const lapel = mesh(new THREE.BoxGeometry(0.075, 0.28, 0.03), coatDark, s * 0.10, 0.44, 0.285, false);
    lapel.rotation.z = s * 0.16;
    torso.add(lapel);
    torso.add(mesh(new THREE.IcosahedronGeometry(0.145, 1), coatM, s * 0.3, 0.62, 0, false));
  }
  const arm = new THREE.Group();
  arm.position.set(0.42, 1.52, 0);
  arm.add(mesh(new THREE.CylinderGeometry(0.085, 0.075, 0.34, 6), coatM, 0, -0.17, 0));
  arm.add(mesh(new THREE.CylinderGeometry(0.072, 0.062, 0.28, 6), coatDark, 0, -0.43, 0));
  arm.add(mesh(new THREE.IcosahedronGeometry(0.09, 1), skinM, 0, -0.58, 0, false));
  g.add(arm);
  const armL = new THREE.Group();
  armL.position.set(-0.42, 1.52, 0);
  armL.add(mesh(new THREE.CylinderGeometry(0.085, 0.075, 0.34, 6), coatM, 0, -0.17, 0));
  armL.add(mesh(new THREE.CylinderGeometry(0.072, 0.062, 0.28, 6), coatDark, 0, -0.43, 0));
  armL.add(mesh(new THREE.IcosahedronGeometry(0.09, 1), skinM, 0, -0.58, 0, false));
  g.add(armL);
  g.add(mesh(new THREE.CylinderGeometry(0.10, 0.11, 0.15, 6), skinM, 0, 1.72, 0));
  const head = new THREE.Group();
  head.position.set(0, 1.9, 0);
  g.add(head);
  head.add(mesh(new THREE.IcosahedronGeometry(0.285, 1), skinM, 0, 0.08, 0));
  head.add(mesh(new THREE.IcosahedronGeometry(0.22, 1), skinM, 0, -0.03, 0.03, false));
  head.add(mesh(new THREE.IcosahedronGeometry(0.044, 0), skinDark, 0, 0.02, 0.27, false));
  head.add(mesh(new THREE.BoxGeometry(0.08, 0.014, 0.02), mouthM, 0, -0.11, 0.245, false));
  for (const s of [-1, 1]) {
    head.add(mesh(new THREE.IcosahedronGeometry(0.055, 0), skinDark, s * 0.275, 0.06, 0, false));
    head.add(mesh(new THREE.IcosahedronGeometry(0.042, 0), eyeWM, s * 0.095, 0.10, 0.238, false));
    head.add(mesh(new THREE.IcosahedronGeometry(0.028, 0), eyeM, s * 0.095, 0.10, 0.264, false));
    head.add(mesh(new THREE.BoxGeometry(0.07, 0.018, 0.02), hairM, s * 0.095, 0.175, 0.245, false));
  }
  head.add(mesh(new THREE.SphereGeometry(0.285, 8, 5, 0, Math.PI * 2, 0, Math.PI * 0.45), hairM, 0, 0.12, -0.02, false));
  if (hat === 'straw') {
    const strawM = mat(hatColor);
    head.add(mesh(new THREE.CylinderGeometry(0.48, 0.56, 0.05, 8), strawM, 0, 0.31, 0, false));
    head.add(mesh(new THREE.CylinderGeometry(0.21, 0.27, 0.22, 8), strawM, 0, 0.4, 0, false));
    head.add(mesh(new THREE.CylinderGeometry(0.22, 0.28, 0.045, 8), mat(0x8a3a2a), 0, 0.31, 0, false));
  } else if (hat === 'hood') {
    head.add(mesh(new THREE.SphereGeometry(0.36, 8, 5, 0, Math.PI * 2, 0, Math.PI / 1.7), mat(hatColor), 0, 0.04, -0.03, false));
  } else if (hat === 'cap') {
    head.add(mesh(new THREE.SphereGeometry(0.27, 8, 5, 0, Math.PI * 2, 0, Math.PI * 0.52), mat(hatColor), 0, 0.26, 0, false));
    head.add(mesh(new THREE.BoxGeometry(0.3, 0.032, 0.17), mat(new THREE.Color(hatColor).multiplyScalar(0.75).getHex()), 0, 0.255, 0.22, false));
  } else if (hat === 'circlet') {
    head.add(mesh(new THREE.TorusGeometry(0.255, 0.042, 5, 8).rotateX(Math.PI / 2), mat(hatColor), 0, 0.2, 0, false));
  } else if (hat === 'fur') {
    head.add(mesh(new THREE.TorusGeometry(0.3, 0.11, 5, 8).rotateX(Math.PI / 2), mat(hatColor), 0, 0.16, 0, false));
    head.add(mesh(new THREE.SphereGeometry(0.34, 8, 5, 0, Math.PI * 2, 0, Math.PI / 2), coatM, 0, 0.1, -0.05, false));
  }
  torso.add(mesh(new THREE.BoxGeometry(0.34, 0.36, 0.03), coatDark, 0, 0.16, 0.285, false));
  torso.add(mesh(new THREE.TorusGeometry(0.195, 0.038, 5, 8).rotateX(Math.PI / 2), mat(0xb84a35), 0, 0.63, 0, false));
  const mark = new THREE.Object3D();
  mark.visible = false;
  g.userData.villager = { arm, armL, head, torso, mark, phase: rand(Math.PI * 2) };
  return g;
}
const NPCS = [
  {
    id: 'ash', name: 'Ash the Firekeeper', zone: 'FERNWOOD', lat: 15.5, lon: 158,
    look: { coat: 0xc9573a, hat: 'hood', hatColor: 0x7a2e1a },
    lines: [
      'The flame eats pine like I eat stew. Bring wood, leave fed.',
      'Cold nights, warm fire. You chop, I cook — fair?',
    ],
    trades: [
      { id: 'wood-food', give: { wood: 2 }, get: { food: 1 }, blurb: 'Firewood for hot stew' },
      { id: 'woodwool-gold', give: { wood: 1, wool: 1 }, get: { gold: 1 }, blurb: 'Bundles for the cabin' },
    ],
  },
  {
    id: 'zara', name: 'Zara the Spice Trader', zone: 'SUNSTONE OASIS', lat: 9.5, lon: 108,
    look: { coat: 0x7a4fc9, hat: 'circlet', hatColor: 0xe8c33d },
    lines: [
      'Gold for dates, stone for carvings — the desert provides, darling.',
      'Everything has a price, and my prices are almost fair.',
    ],
    trades: [
      { id: 'gold-food', give: { gold: 1 }, get: { food: 2 }, blurb: 'Spiced dates and flatbread' },
      { id: 'stone-gold', give: { stone: 2 }, get: { gold: 1 }, blurb: 'Carved basalt charms' },
    ],
  },
  {
    id: 'pip', name: 'Pip the Beachcomber', zone: 'SHELL COVE', lat: 14.5, lon: 275,
    look: { coat: 0x2e8b8b, hat: 'cap', hatColor: 0xf3e9dc },
    lines: [
      'Driftwood, shells, sea-herbs — the tide brings it, I trade it!',
      'Found a sea-herb poultice today. Good for bear scratches, I’d wager.',
    ],
    trades: [
      { id: 'wood-gold', give: { wood: 2 }, get: { gold: 1 }, blurb: 'Polished driftwood' },
      { id: 'gold-remedy', give: { gold: 1 }, get: { remedy: 1 }, blurb: 'Sea-herb poultice' },
    ],
  },
  {
    id: 'marina', name: 'Marina the Keeper', zone: 'TIDEGLASS REEF', lat: 0.5, lon: 226,
    look: { coat: 0x33414e, hat: 'cap', hatColor: 0xe8c33d },
    court: true,
    lines: [
      'The beacon burns because sailors share. Got stone for the repairs?',
      'Fish for friends, remedies for the wise. The reef looks after its own.',
    ],
    trades: [
      { id: 'stone-food', give: { stone: 1 }, get: { food: 2 }, blurb: 'Help repair, eat well' },
      { id: 'food-remedy', give: { food: 1, gold: 1 }, get: { remedy: 2 }, blurb: 'Sailor’s tonic (2×)' },
    ],
  },
  {
    id: 'cinder', name: 'Cinder the Smith', zone: 'EMBER HEIGHTS', lat: 21.3, lon: 328.0,
    look: { coat: 0x4a4038, hat: 'hood', hatColor: 0x2a2320 },
    lines: [
      'Five ripe fruits buy a hand axe — no axe, no timber. That’s the forge’s rule.',
      'Bring the axe back after and I’ll put a keener edge on it. Basalt for coin, too.',
    ],
    trades: [
      {
        id: 'forge-axe', give: { food: 5 }, get: {}, blurb: 'Forge a hand axe (5 fruit) — needed for wood',
        once: true, resultText: '🪓 hand axe', effect: () => grantAxe(), doneText: 'Axe forged ✓',
      },
      {
        id: 'sharpen', give: { wood: 3, stone: 2 }, get: {}, blurb: 'Sharpen axe (1.5× chop + fight)',
        once: true, effect: () => { tools.axe = 1.5; return '🪓 Cinder puts a razor edge on your axe. (1.5× chop + fight)'; },
        req: () => hasAxe || 'Forge a hand axe first',
        doneText: 'Axe already razor-sharp ✓',
      },
      { id: 'stone-gold', give: { stone: 2 }, get: { gold: 1 }, blurb: 'Volcanic glass stock' },
    ],
  },
  {
    id: 'siku', name: 'Siku the Ice Guide', zone: 'NORTHLIGHT', lat: 59.5, lon: 138,
    look: { coat: 0xeef4f6, hat: 'fur', hatColor: 0xcfd8dc },
    lines: [
      'Bears mind their ground — give them room, keep your axe ready.',
      'Warming tea-herbs for the trail, and I pay well for warm wool.',
    ],
    trades: [
      { id: 'food-remedy', give: { food: 1 }, get: { remedy: 1 }, blurb: 'Warming tea-herbs' },
      { id: 'wool-gold', give: { wool: 1 }, get: { gold: 2 }, blurb: 'Wool for a parka' },
    ],
  },
  {
    id: 'warden-rowan', name: 'Rowan the Field Warden', zone: 'CLOVER FIELDS', lat: 4, lon: 56,
    look: { coat: 0x6f8a3a, hat: 'hood', hatColor: 0x3f4a22 },
    lines: [
      'The first harvest is a promise. Break it, and the fields remember.',
      'Bring ten days of food and five timbers, and I will open the Seedkeeper’s reliquary.',
    ],
    trades: [
      { id: 'relic-farm', give: { food: 10, wood: 5 }, get: {}, blurb: 'Offer ten days of food and five timbers — claim the Seedkeeper’s Bowl', once: true, effect: () => claimArtifact('farm'), doneText: 'Artifact claimed ✓' },
      { id: 'farm-food', give: { wood: 2 }, get: { food: 1 }, blurb: 'Firewood for seed stock' },
    ],
  },
  {
    id: 'warden-sefu', name: 'Sefu the Sunwarden', zone: 'SUNSTONE OASIS', lat: 6, lon: 114,
    look: { coat: 0xc9a23a, hat: 'circlet', hatColor: 0xffd97a },
    lines: [
      'Water is the only coin the desert truly respects.',
      'Eight cut stones and three gold will prove you can carry the Sunstone Lens.',
    ],
    trades: [
      { id: 'relic-oasis', give: { stone: 8, gold: 3 }, get: {}, blurb: 'Carry the stones to the sun altar — claim the Sunstone Lens', once: true, effect: () => claimArtifact('oasis'), doneText: 'Artifact claimed ✓' },
      { id: 'oasis-food', give: { gold: 1 }, get: { food: 2 }, blurb: 'Spiced dates and flatbread' },
    ],
  },
  {
    id: 'warden-elowen', name: 'Elowen the Moss Warden', zone: 'FERNWOOD', lat: 20, lon: 163,
    look: { coat: 0x3f6b45, hat: 'hood', hatColor: 0x23402a },
    lines: [
      'The old wood asks a steep price: twelve timbers and three furs, given freely.',
      'The Heartwood Knot remembers every hand that took without asking.',
    ],
    trades: [
      { id: 'relic-forest', give: { wood: 12, fur: 3 }, get: {}, blurb: 'Lay twelve timbers and three furs at the root altar — claim the Heartwood Knot', once: true, effect: () => claimArtifact('forest'), doneText: 'Artifact claimed ✓' },
      { id: 'forest-remedy', give: { fur: 1 }, get: { remedy: 1 }, blurb: 'Moss and resin poultice' },
    ],
  },
  {
    id: 'warden-neri', name: 'Neri the Tide Warden', zone: 'SHELL COVE', lat: 7, lon: 289,
    look: { coat: 0x2e8b8b, hat: 'cap', hatColor: 0xf3e9dc },
    lines: [
      'The sea gives to those who give back. Six fish and three fleeces will do.',
      'The Bellkeeper’s Pearl is the tide’s memory. It will teach your boat to read the water.',
    ],
    trades: [
      { id: 'relic-cove', give: { fish: 6, wool: 3 }, get: {}, blurb: 'Make the tide offering — claim the Bellkeeper’s Pearl', once: true, effect: () => claimArtifact('cove'), doneText: 'Artifact claimed ✓' },
      { id: 'cove-food', give: { fish: 1 }, get: { food: 1 }, blurb: 'Salt fish and sea bread' },
    ],
  },
  {
    id: 'warden-brann', name: 'Brann the Cinder Warden', zone: 'EMBER HEIGHTS', lat: 10, lon: 331,
    look: { coat: 0x4a4038, hat: 'hood', hatColor: 0x2a2320 },
    lines: [
      'The mountain tests everything. Ten stones, four gold — then the Forge Heart is yours.',
      'Metal is only patient fire. Bring patience.',
    ],
    trades: [
      { id: 'relic-volcano', give: { stone: 10, gold: 4 }, get: {}, blurb: 'Quench the offering in the forge altar — claim the Ember Heart', once: true, effect: () => claimArtifact('volcano'), doneText: 'Artifact claimed ✓' },
      { id: 'volcano-gold', give: { stone: 2 }, get: { gold: 1 }, blurb: 'Volcanic glass stock' },
    ],
  },
];
for (const n of NPCS) {
  for (const t of n.trades) t.count = 0;
  n.met = false;
  n.greeted = false;
  n.lineIdx = 0;
  n.mesh = makeVillager(n.look);
  n.pos = anchor(n.lat, n.lon, 0);
  n.mesh.position.copy(n.pos);
  n.facing = V3(1, 0, 0);
  scene.add(n.mesh);
  // face the traveler: orient +Z toward the smoothed facing (same convention as the player)
  const _m4 = new THREE.Matrix4();
  const _up = n.pos.clone().normalize();
  n.facing.copy(V3(-_up.z, 0, _up.x).normalize());
  n.mesh.position.copy(_up.clone().multiplyScalar(R + heightFor(_up) + 0.05));
  addInteract({
    id: 'npc-' + n.id, pos: n.mesh.position.clone(), npc: n, radius: 4.2,
    kind: '🧑 ' + n.zone, label: () => `Talk to ${n.name}`,
    onUse: () => openTrade(n),
  });
}
// The forge building itself is a trade point, so the shop works as a shop and
// not just as decoration around Cinder.
{
  const cinder = NPCS.find((n) => n.id === 'cinder');
  if (cinder) addInteract({
    id: 'cinder-forge', pos: anchor(CINDER_SHOP.lat, CINDER_SHOP.lon, 1.2), npc: cinder, radius: 4.8,
    kind: '🔨 BLACKSMITH', label: () => hasAxe ? "Cinder's forge — talk & trade" : "Cinder's forge — trade 5 fruit for an axe",
    onUse: () => openTrade(cinder),
  });
}
function tradeAfford(n, t) {
  if (t.once && t.count > 0) return { ok: false, why: t.doneText || 'Done ✓' };
  if (t.req) {
    const r = t.req();
    if (r !== true) return { ok: false, why: typeof r === 'string' ? r : 'Not ready yet' };
  }
  for (const [k, need] of Object.entries(t.give)) {
    if ((inv[k] || 0) < need) return { ok: false, why: `Need ${need - (inv[k] || 0)} more ${ITEM_ICON[k] || k}` };
  }
  const giveN = Object.values(t.give).reduce((a, b) => a + b, 0);
  const getN = Object.values(t.get).reduce((a, b) => a + b, 0);
  if (packSize() - giveN + getN > packCap()) return { ok: false, why: 'No pack room' };
  return { ok: true };
}
function doTrade(n, t) {
  if (playerDead || npcOpen !== n) return;
  const aff = tradeAfford(n, t);
  if (!aff.ok) { toast(`😕 ${n.name}: ${aff.why}.`); return; }
  if (!removeItems(t.give)) { toast(`😕 ${n.name}: not enough goods.`); return; }
  let gotAll = true;
  for (const [k, num] of Object.entries(t.get)) {
    for (let i = 0; i < num; i++) if (!addItem(k, 1)) { gotAll = false; break; }
    if (!gotAll) break;
  }
  if (!gotAll) { // pack filled mid-trade: refund what we can no longer deliver
    for (const [k, num] of Object.entries(t.give)) inv[k] += num;
    renderStats();
    return toast('🎒 Pack full — trade cancelled.');
  }
  const effectMsg = t.effect ? t.effect() : null;
  // Community trait + reputation: a small rebate on every barter
  try {
    if (Research.tradeBonus > 1) {
      for (const [k, num] of Object.entries(t.give)) {
        const rebate = Math.floor(num * (Research.tradeBonus - 1));
        if (rebate > 0) inv[k] += rebate;
      }
    }
    const rep = reputationRebate(t);
    if (rep) {
      const [k, num] = rep;
      inv[k] = (inv[k] || 0) + num;
      toast(`🤝 ${repTier().label}: ${fmtItems({ [k]: num })} back.`);
    }
  } catch { /* early */ }
  t.count++;
  n.lineIdx = (n.lineIdx + 1) % n.lines.length;
  burst(player.position.clone(), 0xffd97a, 16, 2);
  chime(660);
  const got = Object.keys(t.get).length ? ` (+${fmtItems(t.get)})` : '';
  toast(effectMsg || `🤝 ${t.blurb}${got}`);
  renderTradePanel();
  saveCheckpoint(); // persist the barter quietly so progress survives death
  renderStats();
}
// Per-frame villager life: breathe, wave, turn to face nearby travelers.
function updateNpcs(t) {
  for (const n of NPCS) {
    const v = n.mesh.userData.villager;
    const nn = n.pos.clone().normalize();
    n.mesh.position.copy(nn).multiplyScalar(R + heightFor(nn) + 0.05 + Math.sin(t * 1.8 + v.phase) * 0.05);
    const d = player.position.distanceTo(n.mesh.position);
    const toP = player.position.clone().sub(n.mesh.position);
    toP.addScaledVector(nn, -toP.dot(nn));
    if (!playerDead && toP.lengthSq() > 1e-6 && d < 9) {
      n.facing.lerp(toP.normalize(), 0.08);
    } else {
      // idle scan of the horizon when no one is near
      const slow = V3(Math.sin(t * 0.3 + v.phase), 0, Math.cos(t * 0.3 + v.phase));
      slow.addScaledVector(nn, -slow.dot(nn));
      if (slow.lengthSq() > 1e-6) n.facing.lerp(slow.normalize(), 0.01);
    }
    n.facing.addScaledVector(nn, -n.facing.dot(nn)).normalize();
    const m = new THREE.Matrix4().lookAt(V3(0, 0, 0), n.facing.clone().negate(), nn);
    n.mesh.quaternion.setFromRotationMatrix(m);
    // friendly wave that speeds up when the traveler is close
    const waveAmp = d < 6 ? 0.7 : 0.15;
    v.arm.rotation.z = -0.25 + Math.sin(t * (d < 6 ? 5 : 1.6) + v.phase) * waveAmp;
    if (!n.greeted && !playerDead && d < 5.5) {
      n.greeted = true;
      toast(`🧑 ${n.name} waves you over — press E to talk & trade.`);
      chime(620);
    }
  }
}
tickers.push((t) => updateNpcs(t));

// ---------- NPC trade dialogue panel ----------
let npcOpen = null;
function openTrade(n) {
  if (playerDead || npcOpen) return;
  npcOpen = n;
  n.met = true;
  document.getElementById('npc-eyebrow').textContent = n.zone;
  document.getElementById('npc-name').textContent = n.name;
  document.getElementById('npc-line').textContent = `“${n.lines[n.lineIdx % n.lines.length]}”`;
  document.getElementById('npc-overlay').classList.remove('hidden');
  renderTradePanel();
  chime(520);
}
function repTier() {
  const r = Threats.reputation || 0;
  if (r >= 8) return { key: 'trusted', label: 'Trusted neighbour', icon: '🌟', rebate: 2 };
  if (r >= 2) return { key: 'known', label: 'Known face', icon: '🤝', rebate: 1 };
  return { key: 'stranger', label: 'Stranger', icon: '👋', rebate: 0 };
}
function reputationRebate(t) {
  const tier = repTier();
  if (!tier.rebate) return null;
  const entries = Object.entries(t.give || {}).filter(([, n]) => n > 0);
  if (!entries.length) return null;
  const total = entries.reduce((a, [, n]) => a + n, 0);
  if (total < 2) return null;
  const gold = entries.find(([k, n]) => k === 'gold' && n >= 2);
  if (gold) return ['gold', Math.min(gold[1], tier.rebate)];
  const [k, n] = entries.sort((a, b) => b[1] - a[1])[0];
  return n >= 2 ? [k, Math.min(n, tier.rebate)] : null;
}
function repLineHtml() {
  const tier = repTier();
  const disc = tier.rebate ? ` · ${tier.rebate} unit rebate on multi-item barters` : '';
  return `<div class="almanac-row" style="margin-bottom:8px"><span class="when">${tier.icon}</span><span class="what"><b>${tier.label}</b> — reputation ${Threats.reputation || 0}${disc}</span></div>`;
}
function renderTradePanel() {
  const n = npcOpen;
  if (!n) return;
  const box = document.getElementById('npc-trades');
  box.innerHTML = '';
  document.getElementById('npc-line').textContent = `“${n.lines[n.lineIdx % n.lines.length]}”`;
  renderCourtRow(n, box);
  box.insertAdjacentHTML('beforeend', repLineHtml());
  for (const t of n.trades) {
    const aff = tradeAfford(n, t);
    const b = document.createElement('button');
    b.className = 'npc-trade';
    b.disabled = !aff.ok;
    const route = Object.keys(t.get).length
      ? `${fmtItems(t.give)} → ${fmtItems(t.get)}`
      : `${fmtItems(t.give)} → ${t.resultText || '✨ axe sharper'}`;
    b.innerHTML = `<span class="trade-main"><span class="trade-route">${route}</span>` +
      `<span class="trade-blurb"><br>${t.blurb}${aff.ok ? '' : ` — ${aff.why}`}</span></span>` +
      `<span class="trade-count">${t.once ? (t.count > 0 ? '✓' : '1×') : (t.count > 0 ? `×${t.count}` : '')}</span>`;
    b.onclick = () => doTrade(n, t);
    box.appendChild(b);
  }
}
function closeTrade() {
  if (!npcOpen) return;
  npcOpen = null;
  document.getElementById('npc-overlay').classList.add('hidden');
}

// ==================== HEARTH & HARVEST life-sim ====================
// --- time, seasons, sky ---
const SEASONS = ['Spring', 'Summer', 'Autumn', 'Winter'];
const SEASON_ICON = ['🌸', '☀️', '🍂', '❄️'];
const DAY_LEN = 300; // real seconds per full day (plan §10 pacing)
const DAYS_PER_SEASON = 8;
const CLOTHES = ['Rags', 'Tunic', 'Parka', 'Festive Garb'];
const Life = {
  day: 1, t: 0.3, clothes: 0, gen: 1, ring: false, spouse: null,
  kids: [], workers: [], forecast: null, festival: false,
  nights: 0, lastGift: {}, kidSeq: 0, dailyContracts: [], chartMilestones: {},
  stats: { maxFood: 2, harvests: 0, meals: 0, goldEarned: 0, disasters: 0, tornadoSeen: false, fishCaught: 0, woodChopped: 0 },
  rot: { food: 0, fish: 0, meat: 0, egg: 0, milk: 0, meal: 0 },
  chronicle: [],
  fishBook: {},
  recipes: {},
  chapter: 0, age: 20, story: [], traits: [], hazardWins: {}, epitaph: null, seenCards: [], legacy: null,
  pendingMealBuff: null,
  seed: 1 + ((Math.random() * 1000000000) | 0),
};
// Expedition meals are prepared at the campfire and grant a day-long buff.
const Buffs = { day: 0, work: false, ranged: false, cold: false, harvest: false, speed: false };
const BUFF_INFO = {
  river: { name: 'River Feast', text: '+35% gather speed', work: true },
  hunter: { name: "Hunter's Stew", text: '+15% ranged damage', ranged: true },
  warm: { name: 'Warm Custard', text: 'cold immunity', cold: true },
  harvest: { name: 'Harvest Bowl', text: '+1 harvest yield', harvest: true },
  trail: { name: 'Trail Stew', text: '+10% travel speed', speed: true },
};
function applyMealBuff(kind) {
  const info = BUFF_INFO[kind] || BUFF_INFO.trail;
  Buffs.day = Life.day;
  Buffs.work = !!info.work; Buffs.ranged = !!info.ranged; Buffs.cold = !!info.cold;
  Buffs.harvest = !!info.harvest; Buffs.speed = !!info.speed;
  toast(`🍲 ${info.name} — ${info.text} for today.`);
  chime(780);
}

// ==================== LIFE JOURNEY, RESEARCH, WEATHER, WEAPONS ====================
// ---------- chapters & traits ----------
const CHAPTERS = [
  {
    id: 'arrival', icon: '🌱', name: 'Arrival', age: 20,
    blurb: 'A stranger on a small green world. Survive the first nights.',
    beat: 'You arrived with empty hands and a stubborn heart. The planet is listening.',
    tip: 'Pick wild fruit by hand (E), then follow the beacon to Cinder’s forge near Ember Heights and trade for your first axe. After that, light a campfire and pitch a tent (H) before dark.',
    goals: [
      { text: 'Trade 5 fruit for a hand axe', done: () => hasAxe },
      { text: 'Light a campfire', done: () => !!Home.campfire },
      { text: 'Pitch a tent', done: () => !!Home.tent },
      { text: 'Sleep one night', done: () => Life.nights >= 1 },
      { text: 'Stock 5 food', done: () => Life.stats.maxFood >= 5 },
      { text: 'Chop 3 wood', done: () => (Life.stats.woodChopped || 0) >= 3 },
    ],
  },
  {
    id: 'roots', icon: '🌿', name: 'Roots', age: 28,
    blurb: 'A roof, a field, a well. A promise you water daily.',
    beat: 'The tent became a home. Now the land asks what you will grow.',
    tip: 'Open the Workshop (K) to research. Copper tools speed every chore; a well and irrigation blunt droughts and floods.',
    goals: [
      { text: 'Raise a Farmhouse', done: () => Home.house >= 2 },
      { text: 'Dig a Stone Well', done: () => !!Home.well },
      { text: 'Harvest a field', done: () => (Life.stats.harvests || 0) >= 1 },
      { text: 'Research a technology', done: () => Research.unlocked.length >= 1 },
    ],
  },
  {
    id: 'family', icon: '🏡', name: 'Family', age: 36,
    blurb: 'More hands, more mouths, more reasons to come home.',
    beat: 'Someone else’s name is on the door now. The stakes have a heartbeat.',
    tip: 'Thieves and rustlers come at night. Lanterns, a dog and fences deter them; confront with click or E. A barn shelters animals in blizzards.',
    goals: [
      { text: 'Marry your sweetheart', done: () => !!Life.spouse },
      { text: 'Welcome a child', done: () => Life.kids.length >= 1 },
      { text: 'Raise a Barn', done: () => Home.barn >= 1 },
      { text: 'Drive off a thief', done: () => (Threats.robbersDrivenOff || 0) >= 1 },
    ],
  },
  {
    id: 'mastery', icon: '⚙️', name: 'Mastery', age: 48,
    blurb: 'Iron, steam and powder. Bend the planet without breaking it.',
    beat: 'Your hands know the work now. The workshop hums before sunrise.',
    tip: 'Research the Gunsmith after the Forge (K), craft ammo, then equip a rifle (L). Gunshots are loud — they can call wolves.',
    goals: [
      { text: 'Build a Workshop', done: () => !!Home.workshop },
      { text: 'Reach the Mechanical era', done: () => researchEra() >= 3 },
      { text: 'Unlock a firearm', done: () => UnlockedWeapons.some((id) => ['musket', 'rifle', 'shotgun'].includes(id)) },
      { text: 'Survive 4 hazards', done: () => Object.keys(Life.hazardWins || {}).length >= 4 },
    ],
  },
  {
    id: 'legacy', icon: '🌅', name: 'Legacy', age: 65,
    blurb: 'The story is longer than one pair of hands. Hand it on.',
    beat: 'The planet is still small. Your story no longer is.',
    tip: 'Retire into an heir from the homestead board (H) when your goals are met. Your journal keeps the story; the planet keeps the house.',
    goals: [
      { text: 'Raise an heir to teen', done: () => Life.kids.some((k) => k.stage >= 2) },
      { text: 'Big Farmhouse + cellar', done: () => Home.house >= 3 },
      { text: 'Survive 6 hazards', done: () => Object.keys(Life.hazardWins || {}).length >= 6 },
      { text: 'Complete 3 wonders', done: () => wonders.filter((w) => w.done).length >= 3 },
    ],
  },
];
const TRAITS = {
  homesteader: { name: 'Homesteader', icon: '🏡', desc: 'Buildings and research 15% faster.', apply: () => { Research.speed = (Research.speed || 1) * 1.15; } },
  wanderer: { name: 'Wanderer', icon: '🧭', desc: '+8% movement speed; wrecks yield more blueprints.', apply: () => { RPG.perkRun = (RPG.perkRun || 1) * 1.08; } },
  healer: { name: 'Healer', icon: '🌿', desc: 'Remedies heal 20 more; cold bites less.', apply: () => { Research.healBonus = (Research.healBonus || 0) + 20; } },
  hunter: { name: 'Hunter', icon: '🏹', desc: '+15% ranged damage; animals yield extra meat.', apply: () => { Research.rangedBonus = (Research.rangedBonus || 1) * 1.15; } },
  steward: { name: 'Steward', icon: '🌾', desc: 'Crops and animals produce 15% more.', apply: () => { Research.farmBonus = (Research.farmBonus || 1) * 1.15; } },
  inventor: { name: 'Inventor', icon: '💡', desc: 'Research 20% faster; +2 insight at each chapter.', apply: () => { Research.speed = (Research.speed || 1) * 1.2; Research.insight += 2; } },
  community: { name: 'Community', icon: '🤝', desc: 'Trades are cheaper and helpers cost less.', apply: () => { Research.tradeBonus = (Research.tradeBonus || 1) * 1.15; } },
  solitary: { name: 'Solitary', icon: '🌙', desc: 'Family upkeep −1 food; storms hurt less.', apply: () => { Research.upkeepBonus = (Research.upkeepBonus || 0) + 1; Research.stormWard = (Research.stormWard || 0) + 0.1; } },
};
let pendingTrait = null;
function chapterNow() { return CHAPTERS[Math.min(CHAPTERS.length - 1, Life.chapter | 0)]; }
function chapterGoalsMet() {
  const ch = chapterNow();
  return ch.goals.every((g) => { try { return g.done(); } catch { return false; } });
}
function chapterProgress() {
  const ch = chapterNow();
  let done = 0;
  for (const g of ch.goals) { try { if (g.done()) done++; } catch { /* noop */ } }
  return `${done}/${ch.goals.length}`;
}
function pushStory(text, icon = '✦') {
  if (!text) return;
  Life.story = Life.story || [];
  Life.story.push({ day: Life.day, chapter: Life.chapter, text, icon });
  if (Life.story.length > 80) Life.story.shift();
}
const CARD_ROMAN = ['I', 'II', 'III', 'IV', 'V'];
function showChapterCard(ch) {
  if (!ch) return;
  document.getElementById('card-num').textContent = CARD_ROMAN[Life.chapter] || String(Life.chapter + 1);
  document.getElementById('card-name').textContent = ch.name;
  document.getElementById('card-title').textContent = `${ch.icon} ${ch.name}`;
  document.getElementById('card-blurb').textContent = ch.beat;
  document.getElementById('card-tip').textContent = ch.tip || '';
  const goals = document.getElementById('card-goals');
  goals.innerHTML = '';
  for (const g of ch.goals) {
    const row = document.createElement('div');
    row.className = 'goal-row';
    row.innerHTML = `<span class="goal-era">○</span><span>${g.text}</span>`;
    goals.appendChild(row);
  }
  document.getElementById('chapter-card').classList.remove('hidden');
  chime(700);
}
function closeChapterCard() {
  document.getElementById('chapter-card').classList.add('hidden');
  Life.seenCards = Life.seenCards || [];
  if (!Life.seenCards.includes(Life.chapter)) Life.seenCards.push(Life.chapter);
  saveCheckpoint();
}
function advanceChapter() {
  if (!chapterGoalsMet() || Life.chapter >= CHAPTERS.length - 1) return false;
  const old = chapterNow();
  Life.chapter++;
  Life._chapterAt = performance.now();
  const ch = chapterNow();
  Life.age = Math.max(Life.age || 20, ch.age);
  pushStory(`Chapter ${Life.chapter + 1}: ${ch.name}. ${ch.beat}`, ch.icon);
  Life.chronicle.push(`Day ${Life.day}: ${ch.name} — ${ch.beat}`);
  grantInsight(3, `Chapter ${ch.name}`);
  toast(`${ch.icon} Chapter ${Life.chapter + 1} — ${ch.name}! ${ch.beat}`);
  setTimeout(() => toast('🌱 A life trait is waiting — open the Journal (J) to choose.'), 1900);
  chime(880); setTimeout(() => chime(1100), 160);
  Life.story.push({ day: Life.day, chapter: Life.chapter, text: `Age ${Life.age}. The story turns.`, icon: '📖' });
  pendingTrait = [pickTraitChoice(), pickTraitChoice()];
  if (pendingTrait[0] === pendingTrait[1]) {
    const pool = Object.keys(TRAITS).filter((id) => id !== pendingTrait[0] && !(Life.traits || []).includes(id));
    if (pool.length) pendingTrait[1] = pool[(Math.random() * pool.length) | 0];
  }
  if (ch.id === 'family') setTimeout(() => { try { spawnRobber('toll'); } catch { /* noop */ } }, 5000);
  applyHeroChapter(Life.chapter);
  saveCheckpoint();
  renderChapterHUD();
  setTimeout(showChapterCard, 900);
  return true;
}
function pickTraitChoice() {
  const owned = new Set(Life.traits || []);
  const pool = Object.keys(TRAITS).filter((id) => !owned.has(id));
  return pool.length ? pool[(Math.random() * pool.length) | 0] : 'homesteader';
}
function chooseTrait(id) {
  const t = TRAITS[id];
  if (!t || (Life.traits || []).includes(id)) return;
  Life.traits = Life.traits || [];
  Life.traits.push(id);
  t.apply();
  pushStory(`Chose the ${t.name} path — ${t.desc}`, t.icon);
  toast(`${t.icon} ${t.name}: ${t.desc}`);
  chime(760);
  pendingTrait = null;
  closeTraitChoice();
  saveCheckpoint();
  renderStats();
}
function tickChapters() {
  if (playerDead) return;
  if (pendingTrait && pendingTrait.length) return; // wait for the life choice
  if (Life._chapterAt && performance.now() - Life._chapterAt < 5000) return;
  if (chapterGoalsMet()) advanceChapter();
  const expectedAge = 20 + (Life.day - 1) / (DAYS_PER_SEASON * 4) * 2; // gentle aging between chapters
  if (!Number.isFinite(Life.age)) Life.age = 20;
  Life.age = Math.max(Life.age, Math.min(70, Math.round(expectedAge)));
}
tickers.push((t, dt) => tickChapters());

// ---------- research / technology ----------
const TECH_ERAS = ['Handmade', 'Copper', 'Iron', 'Mechanical', 'Powder'];
const TECH = [
  { id: 'hand-tools', era: 0, name: 'Hand Tools', insight: 1, cost: { wood: 2 }, req: [], desc: 'Stone axe and pick: +10% work speed.' },
  { id: 'firecraft', era: 0, name: 'Firecraft', insight: 1, cost: { wood: 3 }, req: [], desc: 'Better fires: warmth drains slower.' },
  { id: 'foraging', era: 0, name: 'Foraging', insight: 1, cost: { food: 1 }, req: [], desc: 'Berry bushes and herbs yield +1.' },
  { id: 'spearmaking', era: 0, name: 'Spearmaking', insight: 1, cost: { wood: 2, stone: 1 }, req: ['hand-tools'], desc: 'Unlock the stone javelin and a bundle of throwing spears — the first real weapon for apex predators.' },
  { id: 'copper-tools', era: 1, name: 'Copper Tools', insight: 2, cost: { wood: 4, stone: 2 }, req: ['hand-tools'], desc: 'Copper axe/pick: +30% work speed.' },
  { id: 'bowyer', era: 1, name: 'Bowyer', insight: 2, cost: { wood: 4, stone: 1 }, req: ['spearmaking'], desc: 'Unlock the short bow and a bundle of hunting arrows.' },
  { id: 'workshop', era: 1, name: 'Workshop', insight: 2, cost: { wood: 8, stone: 4 }, req: ['hand-tools'], desc: 'Build the workshop: research and craft.' },
  { id: 'irrigation', era: 1, name: 'Irrigation', insight: 2, cost: { wood: 4, stone: 3 }, req: ['workshop'], desc: 'Plots auto-water; drought hurts less.' },
  { id: 'cart', era: 1, name: 'Hand Cart', insight: 1, cost: { wood: 4 }, req: ['hand-tools'], desc: '+8 pack capacity.' },
  { id: 'iron-tools', era: 2, name: 'Iron Tools', insight: 3, cost: { stone: 6, gold: 2 }, req: ['copper-tools'], desc: 'Iron axe/pick: +60% work speed.' },
  { id: 'plough', era: 2, name: 'Iron Plough', insight: 3, cost: { wood: 6, stone: 2 }, req: ['copper-tools'], desc: 'Crops grow one stage faster.' },
  { id: 'storm-shutters', era: 2, name: 'Storm Shutters', insight: 3, cost: { wood: 6, stone: 2 }, req: ['workshop'], desc: 'Halve storm and hail damage to buildings/crops.' },
  { id: 'ash-mask', era: 2, name: 'Ash Mask', insight: 3, cost: { wool: 2, stone: 1 }, req: ['workshop'], desc: 'Eruption ash no longer drains health.' },
  { id: 'firebreak', era: 2, name: 'Firebreak', insight: 3, cost: { wood: 4, stone: 4 }, req: ['workshop'], desc: 'Wildfire cannot reach the homestead.' },
  { id: 'lightning-rod', era: 2, name: 'Lightning Rod', insight: 3, cost: { stone: 4, gold: 2 }, req: ['storm-shutters'], desc: 'Thunderstorms can no longer damage roofs.' },
  { id: 'sandbags', era: 2, name: 'Sandbags', insight: 3, cost: { wood: 3, stone: 3 }, req: ['irrigation'], desc: 'Floodwater no longer drowns the fields.' },
  { id: 'hail-netting', era: 2, name: 'Hail Netting', insight: 3, cost: { wood: 2, wool: 3 }, req: ['storm-shutters'], desc: 'Nets over the rows stop hail from flattening crops.' },
  { id: 'scarecrow', era: 1, name: 'Scarecrow', insight: 2, cost: { wood: 3, wool: 1 }, req: ['hand-tools'], desc: 'A watchful figure: fewer night robbers and rustlers.' },
  { id: 'holster', era: 1, name: 'Quick-Draw Holster', insight: 2, cost: { wool: 2, wood: 1 }, req: ['copper-tools'], desc: 'Melee swings are 8% faster.' },
  { id: 'heat-gear', era: 2, name: 'Heat Gear', insight: 3, cost: { wool: 2, stone: 3, gold: 2 }, req: ['forge'], desc: 'Fire, lava and ash hurt far less.' },
  { id: 'windmill', era: 2, name: 'Windmill', insight: 4, cost: { wood: 8, stone: 4, gold: 2 }, req: ['workshop'], desc: 'Research 20% faster; a landmark for the homestead.' },
  { id: 'forge', era: 2, name: 'Forge', insight: 4, cost: { stone: 8, gold: 4 }, req: ['iron-tools'], desc: 'Unlock iron weapons and metal repairs.' },
  { id: 'sawmill', era: 3, name: 'Sawmill', insight: 5, cost: { wood: 10, stone: 6 }, req: ['windmill'], desc: 'Passive +2 wood each dawn.' },
  { id: 'boatbuilding', era: 3, name: 'Boatbuilding', insight: 5, cost: { wood: 6, wool: 2, gold: 3 }, req: ['sawmill'], desc: 'Unlock the boat upgrade at your dock.' },
  { id: 'grain-mill', era: 3, name: 'Grain Mill', insight: 5, cost: { wood: 8, stone: 8 }, req: ['windmill', 'plough'], desc: 'Passive +2 food each dawn.' },
  { id: 'steam-pump', era: 3, name: 'Steam Pump', insight: 5, cost: { stone: 10, gold: 4 }, req: ['irrigation'], desc: 'Floods drain fast; wells never choke.' },
  { id: 'mechanical-tools', era: 3, name: 'Mechanical Tools', insight: 6, cost: { wood: 8, stone: 8, gold: 4 }, req: ['iron-tools'], desc: 'Mechanical axe/pick: +100% work speed.' },
  { id: 'dynamo', era: 3, name: 'Dynamo', insight: 6, cost: { stone: 8, gold: 6 }, req: ['windmill'], desc: 'Workshop runs day and night: research 30% faster.' },
  { id: 'gunsmith', era: 4, name: 'Gunsmith', insight: 7, cost: { wood: 8, stone: 6, gold: 8 }, req: ['forge'], desc: 'Build a gunsmith and unlock the musket.' },
  { id: 'weather-station', era: 4, name: 'Weather Station', insight: 6, cost: { wood: 6, stone: 6, gold: 4 }, req: ['workshop'], desc: 'Three-day forecasts and earlier warnings.' },
  { id: 'rifled-barrel', era: 4, name: 'Hunting Rifle', insight: 8, cost: { stone: 10, gold: 10 }, req: ['gunsmith'], desc: 'Unlock the lever-action hunting rifle.' },
  { id: 'shotgun', era: 4, name: 'Shotgun', insight: 8, cost: { stone: 8, gold: 10 }, req: ['gunsmith'], desc: 'Unlock the double-barrel shotgun.' },
  { id: 'refrigeration', era: 4, name: 'Refrigeration', insight: 7, cost: { stone: 8, gold: 8 }, req: ['dynamo'], desc: 'Food spoils at half speed.' },
  { id: 'explosives', era: 4, name: 'Explosives', insight: 7, cost: { stone: 10, gold: 6 }, req: ['forge'], desc: 'Mining yields +1 stone per hit.' },
  { id: 'fishing-rod', era: 1, name: 'Fishing Rod', insight: 2, cost: { wood: 3, wool: 1 }, req: ['hand-tools'], desc: 'Fishing tier 1: quicker bites, better rare catches.' },
  { id: 'saw', era: 1, name: 'Carpenter Saw', insight: 2, cost: { wood: 3, stone: 1 }, req: ['hand-tools'], desc: 'Building tier 1: houses finish 25% faster.' },
  { id: 'fishing-net', era: 2, name: 'Fishing Net', insight: 3, cost: { wood: 4, wool: 2 }, req: ['fishing-rod'], desc: 'Fishing tier 2: 50% chance of a double catch.' },
  { id: 'seed-drill', era: 2, name: 'Seed Drill', insight: 3, cost: { wood: 5, stone: 2 }, req: ['plough'], desc: 'Farming tier 2: fields yield +1 food and grow faster.' },
  { id: 'thresher', era: 3, name: 'Thresher', insight: 5, cost: { wood: 8, stone: 6, gold: 2 }, req: ['seed-drill'], desc: 'Farming tier 3: harvests yield another +1 food.' },
  { id: 'fish-trap', era: 3, name: 'Fish Trap', insight: 5, cost: { wood: 6, stone: 2 }, req: ['fishing-net'], desc: 'Fishing tier 3: passive fish at dawn; triple-catch chance.' },
  { id: 'greenhouse', era: 3, name: 'Greenhouse', insight: 5, cost: { wood: 8, stone: 4, gold: 2 }, req: ['irrigation'], desc: 'Winter no longer stops the fields.' },
  { id: 'telegraph', era: 4, name: 'Telegraph', insight: 6, cost: { wood: 6, stone: 4, gold: 4 }, req: ['workshop'], desc: 'Dawn dispatches: +1 insight each morning.' },
  { id: 'radio', era: 4, name: 'Radio', insight: 8, cost: { stone: 8, gold: 6 }, req: ['telegraph'], desc: 'Four-day forecasts and a morale lift at dawn.' },
  { id: 'power-tools', era: 4, name: 'Power Tools', insight: 8, cost: { stone: 10, gold: 8 }, req: ['mechanical-tools'], desc: 'Building tier 2: houses finish 50% faster; chores +10%.' },
];
const Research = {
  insight: 4, unlocked: [], queue: null, queued: null, progress: 0, speed: 1,
  healBonus: 0, rangedBonus: 1, farmBonus: 1, tradeBonus: 1, upkeepBonus: 0, stormWard: 0, ashMask: false, heatGear: false,
};
function hasTech(id) { return Research.unlocked.includes(id); }
function researchEra() {
  let era = 0;
  for (const id of Research.unlocked) { const t = TECH.find((x) => x.id === id); if (t) era = Math.max(era, t.era); }
  return era;
}
// tool progression tiers (handmade -> upgraded), derived from researched nodes
function fishingTier() { return hasTech('fish-trap') ? 3 : hasTech('fishing-net') ? 2 : hasTech('fishing-rod') ? 1 : 0; }
function farmingTier() { return hasTech('thresher') ? 3 : hasTech('seed-drill') ? 2 : hasTech('plough') ? 1 : 0; }
function buildingTier() { return hasTech('power-tools') ? 2 : hasTech('saw') ? 1 : 0; }
function harvestYield() { return 2 + (farmingTier() >= 2 ? 1 : 0) + (farmingTier() >= 3 ? 1 : 0) + (Buffs.day === Life.day && Buffs.harvest ? 1 : 0); }
function buildSpeedMult() { return (1 + (buildingTier() >= 1 ? 0.25 : 0) + (buildingTier() >= 2 ? 0.5 : 0)) * heroPerk().build; }
function techLevel(t) {
  return t.minLevel || (t.era >= 4 ? 12 : t.era === 3 ? 8 : t.era === 2 ? 5 : t.era === 1 ? 2 : 1);
}
function techAvailable(t) {
  if (hasTech(t.id)) return { ok: false, why: 'Researched ✓' };
  if (Research.queue?.id === t.id) return { ok: false, why: 'On the bench' };
  if (Research.queued?.id === t.id) return { ok: false, why: 'Already queued' };
  if (Research.queue && Research.queued) return { ok: false, why: 'Bench full' };
  for (const r of t.req) if (!hasTech(r)) return { ok: false, why: `Needs ${TECH.find((x) => x.id === r)?.name || r}` };
  if (!Home.workshop && t.era >= 1 && t.id !== 'workshop') return { ok: false, why: 'Build a workshop first' };
  const needLv = techLevel(t);
  if (threatLevel < needLv) return { ok: false, why: `Need level ${needLv}` };
  for (const [k, n] of Object.entries(t.cost)) if ((inv[k] || 0) < n) return { ok: false, why: `Need ${n} ${ITEM_ICON[k] || k}` };
  if (Research.insight < t.insight) return { ok: false, why: `Need ${t.insight} 💡` };
  return { ok: true };
}
function startResearch(id) {
  const t = TECH.find((x) => x.id === id);
  const av = t && techAvailable(t);
  if (!t) return;
  if (!av.ok) { toast(`🔧 ${av.why}.`); return; }
  for (const [k, n] of Object.entries(t.cost)) inv[k] -= n;
  Research.insight -= t.insight;
  const job = { id, t: 0, dur: Math.max(8, 22 - researchEra() * 2) };
  if (!Research.queue) {
    Research.queue = job;
    toast(`🔬 Researching ${t.name}…`);
  } else {
    Research.queued = job;
    toast(`📋 ${t.name} queued — starts when the bench frees up.`);
  }
  chime(560);
  try { workshopClatter(); } catch { /* audio */ }
  renderStats(); renderWorkshop();
}
function grantInsight(n, why) {
  if (!n) return;
  Research.insight = Math.max(0, (Research.insight || 0) + n);
  if (why) toast(`💡 +${n} insight — ${why}`);
  renderStats();
  try { renderWorkshop(); } catch { /* not open */ }
}
function applyTech(id) {
  const t = TECH.find((x) => x.id === id);
  if (!t) return;
  switch (id) {
    case 'hand-tools': tools.axe = Math.max(tools.axe, 1.1); tools.pick = Math.max(tools.pick, 1.1); break;
    case 'spearmaking': unlockWeapon('javelin'); Ammo.javelins = Math.max(Ammo.javelins || 0, 6); break;
    case 'bowyer': unlockWeapon('bow'); Ammo.arrows = Math.max(Ammo.arrows || 0, 8); break;
    case 'copper-tools': tools.axe = Math.max(tools.axe, 1.3); tools.pick = Math.max(tools.pick, 1.3); unlockWeapon('iron-axe'); break;
    case 'iron-tools': tools.axe = Math.max(tools.axe, 1.6); tools.pick = Math.max(tools.pick, 1.6); unlockWeapon('war-axe'); unlockWeapon('crossbow'); break;
    case 'mechanical-tools': tools.axe = Math.max(tools.axe, 2.0); tools.pick = Math.max(tools.pick, 2.0); break;
    case 'workshop': break; // unlocks the Workshop building on the homestead board
    case 'windmill': break; // unlocks the Windmill building
    case 'sawmill': break; // unlocks the Sawmill building
    case 'grain-mill': break; // unlocks the Grain Mill building
    case 'steam-pump': break; // unlocks the Steam Pump building
    case 'forge': Home.forge = true; unlockWeapon('halberd'); break;
    case 'gunsmith': unlockWeapon('musket'); break; // unlocks the Gunsmith building + musket
    case 'rifled-barrel': unlockWeapon('rifle'); break;
    case 'shotgun': unlockWeapon('shotgun'); break;
    case 'cart': packBonus += 8; break;
    case 'irrigation': Home.irrigation = true; break;
    case 'storm-shutters': Home.stormShutters = true; break;
    case 'ash-mask': Research.ashMask = true; break;
    case 'firebreak': Home.firebreak = true; break;
    case 'weather-station': Home.weatherStation = true; break;
    case 'refrigeration': Home.refrigeration = true; break;
    case 'dynamo': Research.speed *= 1.3; break;
    case 'telegraph': Home.telegraph = true; rebuildHomestead(); break;
    case 'radio': Home.radio = true; rebuildHomestead(); break;
    case 'greenhouse': Home.greenhouse = true; break;
    case 'fish-trap': Home.fishTrap = true; break;
    case 'lightning-rod': Home.lightningRod = true; rebuildHomestead(); break;
    case 'sandbags': Home.sandbags = true; rebuildHomestead(); break;
    case 'hail-netting': Home.hailNetting = true; rebuildHomestead(); break;
    case 'scarecrow': Home.scarecrow = true; rebuildHomestead(); break;
    case 'holster': if (typeof rpgRefreshMults === 'function') rpgRefreshMults(); break;
    case 'heat-gear': Research.heatGear = true; break;
    case 'power-tools': tools.axe = Math.max(tools.axe, 2.2); break;
    default: break;
  }
  try { applyHeroToolGear(); } catch { /* gear not built yet */ }
  toast(`✅ ${t.name} unlocked!`);
  chime(880);
  try { workshopClatter(); } catch { /* audio */ }
  pushStory(`Researched ${t.name}. ${t.desc}`, '🔬');
  renderStats(); renderWorkshop();
  saveCheckpoint();
}
// Relic rewards bypass the bench: they are knowledge carried out of a guarded
// place, not something the homestead can simply research.
function grantTech(id) {
  if (hasTech(id)) return false;
  const t = TECH.find((x) => x.id === id);
  if (!t) return false;
  Research.unlocked.push(id);
  applyTech(id);
  return true;
}
function tickResearch(dt) {
  if (!Research.queue) return;
  const q = Research.queue;
  q.t += dt * (Research.speed || 1) * (Home.windmill ? 1.2 : 1) * (Home.dynamo ? 1.15 : 1);
  if (q.t >= q.dur) {
    const id = q.id;
    Research.queue = null;
    Research.unlocked.push(id);
    applyTech(id);
    if (Research.queued) {
      const next = Research.queued;
      Research.queued = null;
      Research.queue = { ...next, t: 0 };
      const nt = TECH.find((x) => x.id === next.id);
      toast(`🔬 Bench free — ${nt?.name || 'next project'} begins.`);
      renderWorkshop();
    }
  }
}
tickers.push((t, dt) => tickResearch(dt));

// ---------- weather & hazards ----------
const HAZARD_SAFE = {
  blizzard: '[SNOW]', thunder: '[STORM]', tornado: '[WIND]', flood: '[FLOOD]',
  drought: '[DRY]', eruption: '[ASH]', wildfire: '[FIRE]', hail: '[HAIL]', wolves: '[WOLF]',
};
function hazardIcon(id) {
  const h = HAZARDS[id];
  if (!h) return '';
  try { if (settings.hazardIcons === 'safe') return HAZARD_SAFE[id] || `[${String(id).toUpperCase()}]`; } catch { /* early */ }
  return h.icon;
}
const HAZARDS = {
  blizzard: { icon: '❄️', name: 'Blizzard', seasons: [3], dur: 34, desc: 'Snow and wind. Cold everywhere.', counters: ['warm clothes', 'barn', 'storm shutters'] },
  thunder: { icon: '⛈️', name: 'Thunderstorm', seasons: [0, 2], dur: 28, desc: 'Rain, wind and lightning.', counters: ['storm shutters', 'lightning rod'] },
  tornado: { icon: '🌪️', name: 'Tornado', seasons: [1], dur: 26, desc: 'A funnel crosses the homestead.', counters: ['cellar', 'storm shutters'] },
  flood: { icon: '🌊', name: 'Flood', seasons: [0], dur: 30, desc: 'Water rises over the low fields.', counters: ['drainage', 'steam pump', 'raised beds'] },
  drought: { icon: '☀️', name: 'Drought', seasons: [1], dur: 40, desc: 'The soil cracks. Crops stall.', counters: ['well', 'irrigation', 'water storage'] },
  eruption: { icon: '🌋', name: 'Eruption', seasons: [0, 1, 2, 3], dur: 34, desc: 'Ash and embers rain over Ember Heights.', counters: ['ash mask', 'storm shutters', 'evacuation'] },
  wildfire: { icon: '🔥', name: 'Wildfire', seasons: [1], dur: 30, desc: 'Wind-driven fire spreads between trees.', counters: ['firebreak', 'rain', 'water bucket'] },
  hail: { icon: '🧊', name: 'Hailstorm', seasons: [0, 2], dur: 22, desc: 'Ice hammers crops and roofs.', counters: ['storm shutters', 'netting'] },
  wolves: { icon: '🐺', name: 'Wolf Raid', seasons: [2, 3], dur: 0, desc: 'A pack stalks the herd tonight.', counters: ['lanterns', 'dog', 'fences'] },
};
const Weather = {
  today: null, next: null, forecast: [], history: [], lastMajorDay: -99,
  active: [], wind: 0, temp: 16, flash: 0,
  telegraph: null, strikes: [],
};
// --- in-world hazard telegraph: clouds, fleeing birds, sheltering animals, NPC rumor ---
let telegraphFX = null;
function telegraphRumor(id) {
  const h = HAZARDS[id];
  const who = (typeof NPCS !== 'undefined' && NPCS.length) ? NPCS[(id.length + Life.day) % NPCS.length] : null;
  const name = who ? who.name : 'A neighbour';
  const lines = {
    blizzard: '“Sky’s gone greasy. Snow by tomorrow — get the herd in.”',
    thunder: '“Hear that? The birds are flying inland. Storm’s brewing.”',
    tornado: '“The wind has teeth today. Cellar’s the place to be.”',
    flood: '“River’s up and the frogs have gone quiet. Sandbags, friend.”',
    drought: '“No dew again. The well will be working overtime.”',
    eruption: '“Ash on the wind from Ember Heights. Cover the water.”',
    wildfire: '“Smoke on the ridge — wind’s pushing it our way.”',
    hail: '“Clouds are lumpy. Net the rows before tomorrow.”',
  };
  return `${name}: ${lines[id] || `“${h?.name || 'Rough weather'} is coming.”`}`;
}
function clearTelegraph() {
  if (telegraphFX) {
    if (telegraphFX.clouds) scene.remove(telegraphFX.clouds);
    if (telegraphFX.tracks) scene.remove(telegraphFX.tracks);
    if (telegraphFX.birds) for (const b of telegraphFX.birds) scene.remove(b.mesh);
    telegraphFX = null;
  }
  Weather.telegraph = null;
  Life.wildlifeShelter = false;
  for (const a of animals || []) a.sheltering = false;
}
function setTelegraph(id, silent) {  clearTelegraph();
  if (!id || !HAZARDS[id]) return;
  const h = HAZARDS[id];
  const rumor = telegraphRumor(id);
  Weather.telegraph = { id, day: Life.day, birds: 6, shelter: true, tracks: true, rumor, startedAt: performance.now() };
  Life.telegraphRumor = rumor;
  Life.wildlifeShelter = true;
  for (const a of animals || []) a.sheltering = true;
  // cloud bank over the homestead
  const clouds = new THREE.Group();
  const cloudM = new THREE.SpriteMaterial({
    map: glowTexture('rgba(196,208,222,1)', 'rgba(150,165,184,0)'),
    color: 0xcdd8e4, transparent: true, opacity: 0.3, depthWrite: false, fog: false,
  });
  for (let i = 0; i < 9; i++) {
    const p = new THREE.Vector3(rand(-7, 7), rand(-1.2, 1.8), rand(-7, 7));
    const puff = new THREE.Sprite(cloudM);
    puff.position.copy(p);
    puff.scale.set(rand(5, 9), rand(3, 5), 1);
    clouds.add(puff);
  }
  const up = homeSpot(HOME.lat, HOME.lon, 0).normalize();
  orientOnSphere(clouds, up.clone().multiplyScalar(R + 17), 0);
  scene.add(clouds);
  // fresh animal tracks in the dooryard (seasonal warning sign)
  const tracks = new THREE.Group();
  const trackM = mat(0x3a3026);
  for (let i = 0; i < 5; i++) {
    const print = mesh(new THREE.BoxGeometry(0.16, 0.02, 0.22), trackM, (i % 2 ? 0.22 : -0.22), 0.02, -i * 0.45, false);
    print.rotation.y = (i % 2 ? 0.25 : -0.25);
    tracks.add(print);
  }
  orientOnSphere(tracks, homeSpot(-4.2, 57.8, 0.06), 0);
  scene.add(tracks);
  // birds flee inland in a loose flock
  const birds = [];
  const birdM = mat(0x2a3138, { flatShading: true });
  for (let i = 0; i < 6; i++) {
    const { g, wl, wr } = makeBirdMesh(0.7, 0x2a3138, 0x3a4249, ['#2a3138', '#4a525a']);
    g.visible = true;
    scene.add(g);
    birds.push({ mesh: g, wl, wr, ph: rand(Math.PI * 2), r: rand(7, 12), h: rand(5, 9), sp: rand(0.5, 0.9) });
  }
  telegraphFX = { clouds, cloudM, birds, up, tracks, t: 0 };
  if (!silent) {
    toast(`🗣️ ${rumor}`);
    chime(260);
    pushStory(`${h.icon} Sign of ${h.name.toLowerCase()} — ${rumor}`, '🌫️');
  }
  try { renderWeatherChip(); } catch { /* early */ }
}
tickers.push((t, dt) => {
  if (!telegraphFX) return;
  const fx = telegraphFX;
  fx.t += dt;
  const grow = Math.min(1, fx.t / 45);
  fx.cloudM.opacity = 0.28 + 0.32 * grow;
  fx.clouds.rotation.y += dt * 0.03;
  const up = fx.up;
  const east = V3(-up.z, 0, up.x).normalize();
  const north = new THREE.Vector3().crossVectors(up, east).normalize();
  for (const b of fx.birds) {
    b.ph += dt * b.sp;
    const rad = b.r + fx.t * 0.05;
    const p = up.clone().multiplyScalar(R + b.h + Math.sin(fx.t * 1.4 + b.ph) * 0.4)
      .addScaledVector(east, Math.cos(b.ph) * rad)
      .addScaledVector(north, Math.sin(b.ph) * rad);
    b.mesh.position.copy(p);
    const dir = east.clone().multiplyScalar(-Math.sin(b.ph)).addScaledVector(north, Math.cos(b.ph)).addScaledVector(up, 0.04).normalize();
    faceAlong(b.mesh, p, dir);
    const w = b;
    if (w && w.wl) {
      const flap = Math.sin(fx.t * 11 + b.ph) * 0.65;
      wingFlap(w.wl, flap); wingFlap(w.wr, flap);
    }
  }
});

function hazardById(id) { return HAZARDS[id] || null; }
function seededRandom(seed) {
  let t = (seed >>> 0) || 1;
  return function () {
    t += 0x6D2B79F5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}
function daySeed(day = Life.day) {
  const base = (Life.seed || 1) >>> 0;
  return (base ^ Math.imul(day + 1, 2654435761)) >>> 0;
}
function seasonForDay(day) { return Math.floor((day - 1) / DAYS_PER_SEASON) % 4; }
function pickHazard(rnd = Math.random) {
  const s = seasonNow();
  const pool = Object.entries(HAZARDS).filter(([id, h]) => id !== 'wolves' && h.seasons.includes(s));
  const tier = 1 + (Life.gen - 1) * 0.15 + (typeof settings !== 'undefined' && settings.difficulty === 'frontier' ? 0.25 : 0);
  const weighted = [];
  for (const [id, h] of pool) {
    const w = (id === 'tornado' ? 1.1 : id === 'eruption' ? 0.7 : 1) * tier;
    weighted.push([id, w]);
  }
  const total = weighted.reduce((a, b) => a + b[1], 0);
  let r = rnd() * total;
  for (const [id, w] of weighted) { r -= w; if (r <= 0) return id; }
  return null;
}
// The same seed + day always yields the same multi-day outlook (daily seeded runs).
function seededForecast(seed, day, days = 2) {
  const rnd = seededRandom(((seed >>> 0) ^ Math.imul(day + 1, 2654435761)) >>> 0);
  const season = seasonForDay(day);
  const pool = Object.entries(HAZARDS).filter(([id, h]) => id !== 'wolves' && h.seasons.includes(season)).map(([id]) => id);
  const roll = () => pool.length ? pool[(rnd() * pool.length) | 0] : null;
  const canHit = rnd() > 0.32;
  const out = [];
  for (let i = 0; i < days; i++) out.push(i === 0 ? (canHit ? roll() : null) : (rnd() < 0.55 ? roll() : null));
  return out;
}
function rollForecast() {
  // seeded weather director: reproducible for a given world seed + day
  const since = Life.day - (Weather.lastMajorDay ?? -99);
  const rnd = seededRandom(daySeed(Life.day));
  const canHit = since >= 2 && rnd() > ((settings.difficulty === 'cozy' ? 0.55 : settings.difficulty === 'frontier' ? 0.2 : 0.32) + (settings.harshWeather === false ? 0.25 : 0));
  const next = canHit ? pickHazard(rnd) : null;
  Weather.next = next;
  Weather.forecast = [];
  const days = Home.radio ? 4 : Home.weatherStation ? 3 : 2;
  for (let i = 0; i < days; i++) {
    Weather.forecast.push({ day: Life.day + i + 1, id: i === 0 ? next : (i === 1 && rnd() < 0.55 ? pickHazard(rnd) : null) });
  }
  Weather.seed = daySeed(Life.day);
  Life.forecast = next;
  setTelegraph(next);
}
function floodWashout() {
  const repairReady = bridges.filter((b) => b.fixed);
  const washed = repairReady.slice(0, Math.max(1, Math.min(2, repairReady.length)));
  for (const b of washed) b.fixed = false;
  const livestock = animals.filter((a) => !a.stranded);
  const strandCount = Math.min(livestock.length, Math.max(1, Math.ceil(livestock.length / 2)));
  for (const a of livestock.slice(0, strandCount)) { a.stranded = true; a.tgt = a.pos.clone(); }
  Life.floodWash = { bridges: washed.length, animals: strandCount, day: Life.day };
  if (washed.length || strandCount) {
    const parts = [];
    if (washed.length) parts.push(`${washed.length} bridge${washed.length === 1 ? '' : 's'} washed out`);
    if (strandCount) parts.push(`${strandCount} animal${strandCount === 1 ? '' : 's'} stranded`);
    toast(`🌊 The flood ${parts.join(' and ')}!`);
    pushStory(`Floodwater ${parts.join('; ')}.`, '🌊');
  }
  return Life.floodWash;
}
function releaseStranded() {
  for (const a of animals) a.stranded = false;
  Life.floodWash = null;
}
function spawnLightningStrike() {
  const n = player.position.clone().normalize();
  const east = V3(-n.z, 0, n.x).normalize();
  const north = new THREE.Vector3().crossVectors(n, east).normalize();
  const target = n.clone().addScaledVector(east, rand(-7, 7)).addScaledVector(north, rand(-7, 7)).normalize();
  const pos = target.multiplyScalar(R + heightFor(target) + 0.06);
  const ring = new THREE.Mesh(
    new THREE.RingGeometry(1.1, 1.5, 28).rotateX(-Math.PI / 2),
    new THREE.MeshBasicMaterial({ color: 0xff6a3a, transparent: true, opacity: 0.85, side: THREE.DoubleSide, depthWrite: false })
  );
  orientOnSphere(ring, pos, rand(6));
  scene.add(ring);
  const strike = { ring, pos, t: 1.15, dur: 1.15, r: 2.4, hit: false };
  Weather.strikes.push(strike);
  return strike;
}
function resolveLightningStrike(s) {
  if (!s || s.hit) return;
  s.hit = true;
  const up = s.pos.clone().normalize();
  tracer(s.pos.clone().addScaledVector(up, 14), s.pos, 0xdfe9ff);
  burst(s.pos.clone(), 0xffe9a3, 16, 2.2);
  Weather.flash = 1;
  chime(90);
  if (player.position.distanceTo(s.pos) <= s.r) {
    damagePlayer(8, s.pos);
    toast('⚡ Lightning struck close! Move when the ring appears.');
  }
}
tickers.push((t, dt) => {
  for (let i = Weather.strikes.length - 1; i >= 0; i--) {
    const s = Weather.strikes[i];
    if (!s.hit) {
      s.t -= dt;
      const p = 1 - Math.max(0, s.t) / s.dur;
      s.ring.material.opacity = 0.35 + 0.5 * Math.abs(Math.sin(t * 9));
      s.ring.scale.setScalar(1 + p * 0.25);
      if (s.t <= 0) resolveLightningStrike(s);
    } else {
      s.t -= dt * 2;
      s.ring.material.opacity = Math.max(0, s.ring.material.opacity - dt * 3);
      if (s.t < -0.4) {
        scene.remove(s.ring);
        s.ring.geometry.dispose(); s.ring.material.dispose();
        Weather.strikes.splice(i, 1);
      }
    }
  }
});
function burnHomestead() {
  if (Home.firebreak) return null;
  const opts = [];
  if (Home.house > 0 && !Home.dmg.house) opts.push('house');
  if (Home.barn > 0 && !Home.dmg.barn) opts.push('barn');
  if (Home.cabin && !Home.dmg.cabin) opts.push('cabin');
  if (Home.workshop && !Home.dmg.workshop) opts.push('workshop');
  if (!opts.length) return null;
  const id = opts[(Math.random() * opts.length) | 0];
  Home.dmg[id] = true;
  rebuildHomestead();
  toast(`🔥 Wildfire caught the ${id}! (firebreak prevents this)`);
  pushStory(`Wildfire damaged the ${id}.`, '🔥');
  return id;
}
function burnTree(nd) {
  if (!nd || nd.depleted) return false;
  nd.charred = true;
  depleteNode(nd);
  const p = nd.shakeRoot ? nd.shakeRoot.position.clone() : player.position.clone();
  burst(p, 0xff6a2a, 16, 2);
  toast('🔥 Wildfire caught a tree!');
  pushStory('A tree went up in the wildfire.', '🔥');
  return true;
}
function burnNearbyTrees() {
  if (!hazardProps || hazardProps.id !== 'wildfire' || !hazardProps.cells) return 0;
  let burned = 0;
  for (const cell of hazardProps.cells) {
    for (const nd of nodes) {
      if (nd.depleted || !nd.shakeRoot) continue;
      if (nd.shakeRoot.position.distanceTo(cell.mesh.position) < 2.6) {
        if (burnTree(nd)) burned++;
        if (burned >= 2) return burned;
      }
    }
  }
  return burned;
}
function startHazard(id) {  const h = hazardById(id);
  if (!h) return;
  clearTelegraph();
  Weather.active = Weather.active.filter((x) => x.id !== id);
  Weather.active.push({ id, t: 0, dur: h.dur });
  Weather.today = id;
  Life.stats.disasters = (Life.stats.disasters || 0) + 1;
  if (id === 'blizzard') Life.blizzard = true;
  if (id === 'drought') Life.drought = true;
  if (id === 'flood') Life.flood = true;
  if (id === 'flood') floodWashout();
  toast(`${hazardIcon(id)} ${h.name.toUpperCase()}! ${h.desc} Prepare now!`);
  chime(180);
  try { weatherSound(id); } catch { /* audio */ }
  pushStory(`${h.icon} ${h.name} struck. ${h.desc}`, h.icon);
  if (typeof renderWeatherChip === 'function') renderWeatherChip();
  spawnHazardFX(id);
  if (id === 'tornado') startTornado();
  Weather.history.push({ day: Life.day, id });
  if (Weather.history.length > 40) Weather.history.shift();
  if (id === 'wolves') { Life.wolfRaid = 1 + Math.min(2, Life.gen - 1); toast('🐺 Howls on the wind — the pack comes tonight.'); }
  Weather.lastMajorDay = Life.day;
  if (settings.hazardPause) { try { setTimeout(() => openPause(), 350); } catch { /* early */ } }
}
function hazardCounterTags(id) {
  const tags = [];
  if (Home.stormShutters) tags.push('storm shutters');
  if (Home.cellar || Home.house >= 3) tags.push('cellar');
  if (Home.well) tags.push('well');
  if (Home.irrigation) tags.push('irrigation');
  if (Home.pump) tags.push('steam pump');
  if (Home.barn) tags.push('barn');
  if (Life.clothes >= 2) tags.push('warm clothes');
  if (Home.weatherStation) tags.push('weather station');
  if (hasTech('ash-mask')) tags.push('ash mask');
  if (Research.heatGear) tags.push('heat gear');
  if (Home.firebreak) tags.push('firebreak');
  if (Home.lightningRod) tags.push('lightning rod');
  if (Home.sandbags) tags.push('sandbags');
  if (Home.hailNetting) tags.push('hail netting');
  if (Home.scarecrow) tags.push('scarecrow');
  return tags;
}
function hazardWard(id) {
  let ward = 0;
  if (Home.stormShutters && ['blizzard', 'thunder', 'tornado', 'hail', 'eruption'].includes(id)) ward += 0.4;
  if (Home.stormShutters && id === 'hail') ward += 0.2;
  if (Home.pump && ['flood', 'drought'].includes(id)) ward += 0.5;
  if (Home.well && id === 'drought') ward += 0.2;
  if (Home.irrigation && id === 'drought') ward += 0.3;
  if (Life.clothes >= 2 && id === 'blizzard') ward += 0.2;
  if (Home.cellar && ['tornado', 'eruption'].includes(id)) ward += 0.4;
  if (Home.barn && id === 'blizzard') ward += 0.15;
  if (Home.weatherStation) ward += 0.1;
  if (Home.lightningRod && id === 'thunder') ward += 0.5;
  if (Home.sandbags && id === 'flood') ward += 0.5;
  if (Home.hailNetting && id === 'hail') ward += 0.5;
  if (Home.firebreak && id === 'wildfire') ward += 0.5;
  if (Research.heatGear && (id === 'wildfire' || id === 'eruption')) ward += 0.4;
  ward += Research.stormWard || 0;
  if (settings.harshWeather === false) ward += 0.2;
  return Math.min(0.85, ward);
}
function endHazard(h) {
  const id = h.id;
  Weather.active = Weather.active.filter((x) => x !== h);
  if (id === 'blizzard') Life.blizzard = false;
  if (id === 'drought') Life.drought = false;
  if (id === 'flood') Life.flood = false;
  if (id === 'flood') releaseStranded();
  Life.stats.hazardWins = Life.stats.hazardWins || {};
  Life.stats.hazardWins[id] = (Life.stats.hazardWins[id] || 0) + 1;
  Life.hazardWins[id] = (Life.hazardWins[id] || 0) + 1;
  if (Weather.today === id) Weather.today = null;
  if (weatherFX) { scene.remove(weatherFX.pts); weatherFX = null; }
  if (hazardProps && hazardProps.id === id) { scene.remove(hazardProps); hazardProps = null; }
  if (typeof renderWeatherChip === 'function') renderWeatherChip();
  grantInsight(2, `Survived ${hazardById(id)?.name || id}`);
  renderStats();
  saveCheckpoint();
}
function triggerDisaster(id) {
  // compatibility wrapper: the old callers still speak "disaster"
  Life.grief = Math.min(1.5, (Life.grief || 0) + 0.4);
  meters.morale = Math.max(0, (meters.morale ?? 80) - 6);
  startHazard(id);
}
// live weather particles: snow, rain, ash, hail
let weatherFX = null;
let hazardProps = null;
function spawnHazardProps(id) {
  if (hazardProps) { scene.remove(hazardProps); hazardProps = null; }
  const home = homeSpot(HOME.lat, HOME.lon, 0);
  const up = home.clone().normalize();
  if (id === 'flood') {
    const g = new THREE.Group();
    const water = mesh(new THREE.CircleGeometry(8.5, 36).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: 0x2e8bff, transparent: true, opacity: 0.42, depthWrite: false }), 0, 0, 0, false);
    g.add(water);
    orientOnSphere(g, home.clone().addScaledVector(up, 0.35), 0);
    scene.add(g);
    hazardProps = { id, g, water };
  } else if (id === 'wildfire') {
    const g = new THREE.Group();
    const fm = new THREE.MeshStandardMaterial({ color: 0xff7a2a, emissive: 0xff4a00, emissiveIntensity: 1.5, flatShading: true });
    const cells = [];
    for (let i = 0; i < 7; i++) {
      const a = (i / 7) * Math.PI * 2;
      const p = home.clone().addScaledVector(V3(-up.z, 0, up.x), Math.cos(a) * rand(5, 9)).addScaledVector(new THREE.Vector3().crossVectors(up, V3(-up.z, 0, up.x)), Math.sin(a) * rand(5, 9)).normalize();
      const f = mesh(new THREE.ConeGeometry(rand(0.4, 0.8), rand(1.2, 2.2), 6), fm, 0, 0, 0, false);
      orientOnSphere(f, p.clone().multiplyScalar(R + heightFor(p) + 0.6), rand(6));
      g.add(f);
      cells.push({ mesh: f, pos: p });
    }
    scene.add(g);
    hazardProps = { id, g, cells, lastSpread: 0, fireM: fm };
  } else if (id === 'eruption') {
    const g = new THREE.Group();
    const glow = new THREE.PointLight(0xff5a1a, 30, 40);
    orientOnSphere(glow, latLonToVec3(8, 328, 6), 0);
    g.add(glow);
    const lava = mesh(new THREE.CircleGeometry(4.5, 24).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: 0xff5a1a, transparent: true, opacity: 0.55, depthWrite: false }), 0, 0, 0, false);
    const crater = latLonToVec3(8, 328, 0).normalize();
    orientOnSphere(lava, crater.clone().multiplyScalar(R + heightFor(crater) + 0.35), 0);
    g.add(lava);
    // a short lava flow down the slope, blocking the direct route
    const flow = [];
    const flowM = new THREE.MeshBasicMaterial({ color: 0xff6a1a, transparent: true, opacity: 0.7, depthWrite: false });
    for (let i = 0; i < 6; i++) {
      const la = 10 - i * 1.15, lo = 327 + i * 0.7;
      const p = latLonToVec3(la, lo, 0).normalize();
      const cell = mesh(new THREE.CircleGeometry(rand(1.0, 1.7), 12).rotateX(-Math.PI / 2), flowM, 0, 0, 0, false);
      orientOnSphere(cell, p.clone().multiplyScalar(R + heightFor(p) + 0.28), rand(6));
      g.add(cell);
      flow.push({ mesh: cell, pos: p });
    }
    scene.add(g);
    hazardProps = { id, g, glow, lava, flow, lavaT: 0 };
  }
}
function spawnHazardFX(id) {
  if (weatherFX) { scene.remove(weatherFX.pts); weatherFX = null; }
  spawnHazardProps(id);
  const kind = id === 'blizzard' ? 'snow' : (id === 'thunder' || id === 'flood') ? 'rain' : (id === 'eruption' ? 'ash' : (id === 'hail' ? 'hail' : null));
  if (!kind) return;
  const N = 800;
  const g = new THREE.BufferGeometry();
  const arr = new Float32Array(N * 3);
  for (let i = 0; i < N; i++) {
    arr[i * 3] = rand(-30, 30); arr[i * 3 + 1] = rand(0, 28); arr[i * 3 + 2] = rand(-30, 30);
  }
  g.setAttribute('position', new THREE.BufferAttribute(arr, 3));
  const color = kind === 'snow' ? 0xffffff : kind === 'rain' ? 0x9fdcff : kind === 'ash' ? 0x8a817a : 0xd9f2ff;
  const m = new THREE.PointsMaterial({ color, size: kind === 'hail' ? 0.42 : kind === 'snow' ? 0.34 : kind === 'ash' ? 0.30 : 0.24, transparent: true, opacity: 0.9, depthWrite: false });
  const pts = new THREE.Points(g, m);
  pts.frustumCulled = false;
  scene.add(pts);
  weatherFX = { pts, kind, arr, N };
}
tickers.push((t, dt) => {
  if (!hazardProps) return;
  const hp = hazardProps;
  if (hp.id === 'flood') {
    const k = 1 + Math.sin(t * 0.8) * 0.03;
    hp.water.scale.set(k, 1, k);
    hp.water.material.opacity = 0.38 + Math.sin(t * 1.1) * 0.05;
  } else if (hp.id === 'wildfire') {
    for (const c of hp.cells) c.mesh.scale.y = 1 + Math.sin(t * 9 + c.pos.x) * 0.15;
    hp.lastSpread = (hp.lastSpread || 0) + dt;
    if (!Home.firebreak && hp.lastSpread > 1.3 && hp.cells.length < 18) {
      hp.lastSpread = 0;
      const src = hp.cells[hp.cells.length - 1];
      const dir = V3(rand(-1, 1), 0, rand(-1, 1)).normalize();
      const p = src.pos.clone().addScaledVector(dir, 1.7).normalize();
      const f = mesh(new THREE.ConeGeometry(rand(0.35, 0.7), rand(1.0, 1.8), 6), hp.fireM, 0, 0, 0, false);
      orientOnSphere(f, p.clone().multiplyScalar(R + heightFor(p) + 0.55), rand(6));
      hp.g.add(f);
      hp.cells.push({ mesh: f, pos: p });
      if (Math.random() < dt * 2) burst(p.clone().multiplyScalar(R + heightFor(p) + 1), 0xff7a2a, 2, 1.2);
    }
    hp.dmgT = Math.max(0, (hp.dmgT || 0) - dt);
    if (!Home.firebreak && hp.dmgT <= 0) {
      const near = hp.cells.find((c) => player.position.distanceTo(c.mesh.position) < 2.6);
      if (near) { damagePlayer(Research.heatGear ? 1 : 3, near.mesh.position); hp.dmgT = 1.1; }
    }
  } else if (hp.id === 'eruption' && hp.glow) {
    hp.glow.intensity = 26 + Math.sin(t * 5) * 8;
    hp.lavaT = Math.max(0, (hp.lavaT || 0) - dt);
    if (hp.lavaT <= 0) {
      const near = (hp.flow || []).find((c) => player.position.distanceTo(c.mesh.position) < 1.8);
      if (near) { damagePlayer(Research.heatGear ? 1 : 3, near.mesh.position); hp.lavaT = 1.1; }
    }
  }
});
tickers.push((t, dt) => {
  // weather particle drift
  if (weatherFX) {
    const { arr, N, kind } = weatherFX;
    const speed = kind === 'rain' ? 26 : kind === 'snow' ? 4 : kind === 'ash' ? 2 : 12;
    for (let i = 0; i < N; i++) {
      arr[i * 3 + 1] -= dt * speed * (0.6 + (i % 5) * 0.1);
      arr[i * 3] += dt * (kind === 'ash' ? 3 : 1.4);
      if (arr[i * 3 + 1] < 0) { arr[i * 3 + 1] = 26; arr[i * 3] = rand(-30, 30); arr[i * 3 + 2] = rand(-30, 30); }
    }
    weatherFX.pts.geometry.attributes.position.needsUpdate = true;
    const n = player.position.clone().normalize();
    weatherFX.pts.position.copy(n).multiplyScalar(R + 14);
    weatherFX.pts.quaternion.copy(player.quaternion);
  }
  // active hazard lifecycle
  Weather.flash = Math.max(0, Weather.flash - dt * 6);
  for (let i = Weather.active.length - 1; i >= 0; i--) {
    const h = Weather.active[i];
    h.t += dt;
    if (h.dur <= 0 && h.t > 1) { endHazard(h); continue; }
    if (h.id === 'thunder') {
      h.strikeClock = (h.strikeClock || rand(1.2, 2.2)) - dt;
      if (h.strikeClock <= 0) { h.strikeClock = rand(1.8, 3.4); spawnLightningStrike(); }
      if (Math.random() < dt * 0.25) {
        Weather.flash = 1; chime(80);
        if (Math.random() < 0.18 && !Home.stormShutters && !Home.lightningRod) { const ids = ['house', 'barn', 'cabin'].filter((x) => (x === 'house' ? Home.house : x === 'barn' ? Home.barn : Home.cabin)); if (ids.length) { Home.dmg[ids[(Math.random() * ids.length) | 0]] = true; rebuildHomestead(); toast('⚡ Lightning struck a roof! (storm shutters protect)'); } }
      }
    }
    if (h.id === 'hail' && Math.random() < dt * 0.25 && Home.plots.some((p) => p.crop) && !Home.stormShutters && !Home.hailNetting) {
      const p = Home.plots.find((x) => x.crop); if (p) { p.crop = false; p.growth = 0; p.water = false; refreshPlotMeshes(); toast('🧊 Hail flattened a crop!'); }
    }
    if (h.id === 'eruption') {
      if (Math.random() < dt * 0.5) burst(player.position.clone().addScaledVector(player.position.clone().normalize(), 4), 0xff7a2a, 3, 1.2);
      if (biomeAt(player.position.clone().normalize()) === 'volcano' && !hasTech('ash-mask')) meters.health = Math.max(0, meters.health - dt * (Research.heatGear ? 0.4 : 1.2));
    }
    if (h.id === 'wildfire' && Math.random() < dt * 0.35) {
      const p = player.position.clone().add(V3(rand(-8, 8), 0, rand(-8, 8)));
      burst(p, 0xff7a2a, 2, 1.0);
      if (!Home.firebreak && player.position.distanceTo(p) < 3) damagePlayer(2, p);
    }
    if (h.id === 'wildfire' && Math.random() < dt * 0.045) burnHomestead();
    if (h.id === 'wildfire' && Math.random() < dt * 0.09) burnNearbyTrees();
    if (h.id === 'flood' && Home.plots.some((p) => p.crop) && !Home.pump && !Home.irrigation && !Home.sandbags && Math.random() < dt * 0.08) {
      const p = Home.plots.find((x) => x.crop); if (p) { p.crop = false; p.growth = 0; p.water = false; refreshPlotMeshes(); toast('🌊 Floodwater drowned a crop! (pump/irrigation helps)'); }
    }
    if (h.id === 'drought' && !Home.irrigation && !Home.well && Math.random() < dt * 0.1 && Home.plots.some((p) => p.crop)) {
      const p = Home.plots.find((x) => x.crop); if (p) { p.growth = Math.max(0, p.growth - 1); p.water = false; refreshPlotMeshes(); toast('☀️ Drought wilted a crop! (well/irrigation helps)'); }
    }
    if (h.dur > 0 && h.t >= h.dur) endHazard(h);
  }
  // lightning flash on the sky
  if (Weather.flash > 0) { scene.background.lerp(new THREE.Color(0xdfe9ff), Weather.flash * (settings.effects === 'reduced' ? 0.12 : 0.5)); }
});

// ---------- weapons & loadout ----------
const WEAPONS = {
  hatchet: { id: 'hatchet', name: 'Rusty Hatchet', melee: true, dmg: 1, range: 2.2, rate: 0.62, tier: 0, desc: 'A trusty hand axe. Chops and fights.' },
  'iron-axe': { id: 'iron-axe', name: 'Iron Broadaxe', melee: true, dmg: 1.35, range: 2.3, rate: 0.55, tier: 1, desc: 'Heavier head, deeper bite.' },
  'war-axe': { id: 'war-axe', name: 'War Axe', melee: true, dmg: 1.7, range: 2.4, rate: 0.52, tier: 2, desc: 'A weapon first, a tool second.' },
  halberd: { id: 'halberd', name: 'Halberd', melee: true, dmg: 2.1, range: 3.0, rate: 0.78, tier: 3, desc: 'Reach and stagger.' },
  sling: { id: 'sling', name: 'Sling', ranged: true, dmg: 0.55, range: 12, rate: 1.1, ammo: 'stones', tier: 0, desc: 'Cheap, quiet, stunning — useless against an armoured predator.' },
  javelin: { id: 'javelin', name: 'Stone Javelin', ranged: true, dmg: 1.0, range: 16, rate: 1.5, ammo: 'javelins', tier: 1, desc: 'A thrown spear. The first weapon that can bring down apex predators.' },
  bow: { id: 'bow', name: 'Short Bow', ranged: true, dmg: 0.9, range: 18, rate: 1.3, ammo: 'arrows', tier: 1, desc: 'Silent hunting weapon for dangerous game.' },
  crossbow: { id: 'crossbow', name: 'Crossbow', ranged: true, dmg: 1.5, range: 22, rate: 2.0, ammo: 'bolts', tier: 2, desc: 'Slow, punchy, accurate.' },
  musket: { id: 'musket', name: 'Musket', ranged: true, dmg: 2.4, range: 30, rate: 3.2, ammo: 'bullets', tier: 3, desc: 'One loud shot. Make it count.' },
  rifle: { id: 'rifle', name: 'Lever Rifle', ranged: true, dmg: 2.0, range: 45, rate: 1.1, ammo: 'bullets', tier: 4, desc: 'Fast, accurate, loud.' },
  shotgun: { id: 'shotgun', name: 'Double Shotgun', ranged: true, dmg: 3.4, range: 12, rate: 2.4, ammo: 'shells', tier: 4, desc: 'Devastating up close.' },
};
const UnlockedWeapons = ['hatchet', 'sling'];
const Loadout = { melee: 'hatchet', ranged: null };
const WeaponState = { mode: 'melee' };
const Ammo = { stones: 8, javelins: 0, arrows: 0, bolts: 0, bullets: 0, shells: 0 };
const Mag = {}; // rounds loaded per ranged weapon
const Condition = {}; // 0..100 per weapon; gunsmith repairs wear
let reloadT = 0, reloadWeaponId = null;
function weaponCondition(id) {
  if (!id) return 100;
  if (Condition[id] === undefined) Condition[id] = 100;
  return Condition[id];
}
function conditionMult(id) { return 0.45 + 0.55 * (weaponCondition(id) / 100); }
function wearWeapon(id, amount) {
  if (!id || !WEAPONS[id]) return;
  const before = weaponCondition(id);
  Condition[id] = Math.max(0, before - amount);
  if (before > 0 && Condition[id] <= 0) toast(`🛠️ ${WEAPONS[id].name} is worn out — repair it at the gunsmith (L).`);
}
function repairCost(id) {
  const missing = 100 - weaponCondition(id);
  return { gold: Math.max(1, Math.ceil(missing / 30)), stone: Math.max(1, Math.ceil(missing / 40)) };
}
function repairWeapon(id) {
  const w = WEAPONS[id];
  if (!w) return false;
  if (!Home.gunsmith) { toast('🛠️ Build a Gunsmith to repair weapons (K/H).'); return false; }
  if (weaponCondition(id) >= 100) { toast(`🛠️ ${w.name} is already in good order.`); return false; }
  const cost = repairCost(id);
  if ((inv.gold || 0) < cost.gold || (inv.stone || 0) < cost.stone) {
    toast(`🛠️ Repair needs ${cost.gold}🪙 + ${cost.stone}🪨.`);
    return false;
  }
  inv.gold -= cost.gold; inv.stone -= cost.stone;
  Condition[id] = 100;
  toast(`🛠️ ${w.name} repaired — 100%.`);
  chime(760);
  renderStats(); try { renderLoadout(); } catch { /* closed */ }
  saveCheckpoint();
  return true;
}
const Threats = { robbersDrivenOff: 0, thefts: 0, bounties: 0, reputation: 0, robbers: [], wolvesCulled: 0, bearsBested: 0, venison: 0, boars: 0, captured: 0, recovered: 0, rustled: null, honest: 0, feared: 0, kind: 0, wanted: {} };
function addRep(dim, n = 1) {
  if (!['honest', 'feared', 'kind'].includes(dim)) return;
  Threats[dim] = (Threats[dim] || 0) + n;
  Threats.reputation = (Threats.reputation || 0) + n;
}
function weaponById(id) { return WEAPONS[id] || null; }
function equippedMelee() { return WEAPONS[Loadout.melee] || WEAPONS.hatchet; }
function equippedRanged() { return Loadout.ranged ? WEAPONS[Loadout.ranged] : null; }
function activeRanged() { return WeaponState.mode === 'ranged' ? equippedRanged() : null; }
function toggleWeapon() {
  if (!Loadout.ranged) { toast('🎒 No ranged weapon equipped — open Loadout (L).'); return; }
  WeaponState.mode = WeaponState.mode === 'ranged' ? 'melee' : 'ranged';
  const w = WeaponState.mode === 'ranged' ? equippedRanged() : equippedMelee();
  toast(`🔄 ${w.name} ready (Tab swaps).`);
  chime(WeaponState.mode === 'ranged' ? 720 : 520);
  renderStats();
  try { renderLoadout(); } catch { /* closed */ }
}
function ammoCount(w) { return w && w.ammo ? (Ammo[w.ammo] || 0) : 0; }
function magCapacity(w) {
  if (!w) return 0;
  if (w.id === 'shotgun') return 2;
  if (w.id === 'rifle') return 6;
  if (w.id === 'musket' || w.id === 'crossbow' || w.id === 'bow' || w.id === 'sling' || w.id === 'javelin') return 1;
  return 1;
}
function ensureMag(w) {
  if (w && Mag[w.id] === undefined) Mag[w.id] = magCapacity(w);
  return w ? Mag[w.id] : 0;
}
function startReload() {
  const w = equippedRanged();
  if (!w) return false;
  if (reloadT > 0) return false;
  ensureMag(w);
  if (Mag[w.id] >= magCapacity(w)) { toast('🔫 Already loaded.'); return false; }
  if (ammoCount(w) <= 0) { toast(`🔫 No ${w.ammo} left — craft more at the workshop (K).`); return false; }
  reloadWeaponId = w.id;
  reloadT = w.reload || (w.id === 'musket' ? 3.0 : w.id === 'shotgun' ? 2.2 : w.id === 'crossbow' ? 2.0 : 1.4);
  toast(`🔁 Reloading ${w.name}…`);
  chime(420);
  return true;
}
function tickReload(dt) {
  if (reloadT <= 0) return;
  reloadT = Math.max(0, reloadT - dt);
  if (reloadT === 0 && reloadWeaponId) {
    const w = WEAPONS[reloadWeaponId];
    if (w) Mag[w.id] = magCapacity(w);
    reloadWeaponId = null;
    toast('🔫 Loaded.');
    chime(620);
    renderStats();
  }
}
tickers.push((t, dt) => tickReload(dt));
function meleeMult() { return equippedMelee().dmg * conditionMult(Loadout.melee); }
function unlockWeapon(id) {
  const w = WEAPONS[id];
  if (!w || UnlockedWeapons.includes(id)) return;
  UnlockedWeapons.push(id);
  pushStory(`Unlocked ${w.name}. ${w.desc}`, w.ranged ? '🔫' : '⚔️');
  toast(`${w.ranged ? '🔫' : '⚔️'} ${w.name} unlocked! (L to equip)`);
  chime(820);
  renderStats();
}
function equipWeapon(id) {
  const w = WEAPONS[id];
  if (!w) return;
  if (!UnlockedWeapons.includes(id)) { toast(`🔒 ${w.name} is not unlocked yet.`); return; }
  if (w.melee) Loadout.melee = id; else Loadout.ranged = id;
  WeaponState.mode = w.melee ? 'melee' : 'ranged';
  if (w.ranged) ensureMag(w);
  // keep the axe visual tier in step with the melee weapon
  if (w.melee) {
    RPG.weapon = Math.min(3, w.tier);
    rpgRefreshMults();
  }
  if (w.ranged) applyHeroRanged(w);
  toast(`Equipped ${w.name}.`);
  chime(620);
  renderStats(); renderLoadout(); renderLoadout();
}
function buyAmmo(kind, n = 1) {
  const cost = kind === 'shells' ? { gold: 2, stone: 2 } : kind === 'bullets' ? { gold: 1, stone: 1 } : kind === 'arrows' ? { wood: 1 } : kind === 'javelins' ? { wood: 1 } : kind === 'bolts' ? { wood: 1, stone: 1 } : { stone: 1 };
  for (const [k, v] of Object.entries(cost)) if ((inv[k] || 0) < v) { toast(`🔫 Need ${v} ${ITEM_ICON[k] || k} for ${n} ${kind}.`); return; }
  for (const [k, v] of Object.entries(cost)) inv[k] -= v;
  Ammo[kind] = (Ammo[kind] || 0) + n;
  toast(`🔫 +${n} ${kind}.`);
  chime(500);
  try { workshopClatter(); } catch { /* audio */ }
  renderStats(); renderLoadout();
}
function craftLeather() {
  if (!Home.workshop) { toast('🔧 Build a workshop first (K/H).'); return false; }
  if ((inv.fur || 0) < 2) { toast('🟫 Need 2 fur — hunt a boar in Fernwood.'); return false; }
  inv.fur -= 2;
  inv.leather = (inv.leather || 0) + 1;
  toast('🟤 Cured 2 fur into 1 leather.');
  try { workshopClatter(); } catch { /* audio */ }
  renderStats();
  try { renderWorkshop(); } catch { /* closed */ }
  saveCheckpoint();
  return true;
}
// tracer + muzzle flash
const _tracers = [];
function tracer(from, to, color = 0xffe9a3) {
  const g = new THREE.BufferGeometry().setFromPoints([from, to]);
  const m = new THREE.LineBasicMaterial({ color, transparent: true, opacity: 1 });
  const line = new THREE.Line(g, m);
  scene.add(line);
  _tracers.push({ line, life: 0.12 });
}
tickers.push((t, dt) => {
  for (let i = _tracers.length - 1; i >= 0; i--) {
    const tr = _tracers[i]; tr.life -= dt;
    tr.line.material.opacity = Math.max(0, tr.life / 0.12);
    if (tr.life <= 0) { scene.remove(tr.line); tr.line.geometry.dispose(); tr.line.material.dispose(); _tracers.splice(i, 1); }
  }
});
function fireAt(target) {
  const w = activeRanged();
  if (!w || playerDead) return false;
  if (playerAttackCd > 0 || reloadT > 0) return false;
  if (weaponCondition(w.id) <= 0) { toast(`🛠️ ${w.name} is jammed — repair it at the gunsmith (L).`); return false; }
  ensureMag(w);
  if (Mag[w.id] <= 0) { startReload(); return false; }
  if (ammoCount(w) <= 0) { toast(`🔫 Out of ${w.ammo} — craft more at the workshop (K).`); return false; }
  Ammo[w.ammo]--;
  Mag[w.id]--;
  wearWeapon(w.id, w.id === 'shotgun' ? 1.4 : 0.8);
  playerAttackCd = Math.max(0.3, w.rate);
  startAttack();
  const n = player.position.clone().normalize();
  const muzzle = player.position.clone().addScaledVector(n, 1.25).addScaledVector(facing, 0.45);
  burst(muzzle, 0xffd97a, 5, 1.2);
  chime(w.tier >= 3 ? 180 : 300);
  try { sfxShot(w); } catch { /* audio */ }
  if (Mag[w.id] <= 0) setTimeout(() => startReload(), 250);
  setTimeout(() => {
    if (!target || target.dead || target.hp <= 0) return;
    const d = player.position.distanceTo(target.mesh.position);
    if (d > w.range + 2) return;
    const pellets = w.id === 'shotgun' ? 3 : 1;
    let total = 0;
    for (let p = 0; p < pellets; p++) {
      const falloff = w.id === 'shotgun' ? Math.max(0.3, 1 - d / (w.range * 1.5)) : 1;
      let dmg = Math.round((24 * w.dmg / pellets) * (0.85 + Math.random() * 0.3) * (Research.rangedBonus || 1) * (1 + (RPG.level - 1) * 0.03) * falloff * conditionMult(w.id) * (Buffs.day === Life.day && Buffs.ranged ? 1.15 : 1));
      if (target.hunt?.apex) {
        // Slings and other first-generation ranged tools barely scratch them.
        dmg = w.tier < 1 ? Math.max(1, Math.round(dmg * 0.18)) : Math.round(dmg * (1 + Math.max(0, w.tier - 1) * 0.12));
        target.fleeT = 0;
        const info = apexBiomeInfo(target);
        const playerLeftBiome = !!info.homeBiome && biomeAt(player.position.clone().normalize()) !== info.homeBiome;
        if (info.outside || playerLeftBiome) {
          target.aggro = false;
          target.returning = true;
          target.discomfort = 0;
        } else {
          target.aggro = true;
          target.aggroAnnounced = false;
        }
      }
      if (critBuff > 0 && p === 0) { dmg = Math.round(dmg * 1.8); critBuff--; toast('💥 Critical shot!'); }
      target.hp -= dmg;
      total += dmg;
      const off = pellets > 1 ? target.mesh.position.clone().add(V3(rand(-1, 1), rand(0, 1), rand(-1, 1))) : target.mesh.position.clone().add(V3(0, 1.0, 0));
      tracer(muzzle, off);
    }
    target.hitFlash = 1;
    target.shotHits = (target.shotHits || 0) + 1;
    spawnPopup(target.mesh.position.clone(), `-${total}`, '#ffd97a');
    chime(240);
    if (target.kindTag === 'robber') {
      if (target.hp <= 0) killRobber(target);
    } else if (target.kindTag === 'prey') {
      if (target.hp <= 0) killPrey(target);
    } else if (target.kindTag === 'ambient' || target.kindTag === 'river') {
      if (target.hp <= 0) killAmbient(target);
    } else if (target.adult !== undefined) {
      if (target.hp <= 0) killBear(target);
      else if (target.cub) target.fleeTarget = target.pos.clone().add(V3(rand(-2, 2), 0, rand(-2, 2)));
    } else if (target.hp <= 0) killWolf(target);
    // noise: guns can call the pack
    if (w.tier >= 2 && isNight() && Math.random() < 0.2 && !wolves.length) { Life.wolfRaid = 1; toast('🐺 The shot echoes — something answers.'); }
    renderStats();
  }, 120);
  return true;
}
function manualFire(x, y) {
  if (!started || paused || playerDead) return false;
  const w = activeRanged();
  if (!w) { toast(Loadout.ranged ? '🔄 Melee active — press Tab to draw the gun.' : '🎒 No ranged weapon equipped — open Loadout (L).'); return false; }
  const it = pickInteractableAt(x, y);
    if (it && taskIsCombat(it)) {
    const target = it.bear || it.wolf || it.robber || it.prey || it.ambient;
    if (target) { fireAt(target); return true; }
  }
  // manual shot at the ground under the cursor
  if (playerAttackCd > 0) return false;
  if (reloadT > 0) { toast('🔁 Still reloading…'); return false; }
  if (weaponCondition(w.id) <= 0) { toast(`🛠️ ${w.name} is jammed — repair it at the gunsmith (L).`); return false; }
  ensureMag(w);
  if (Mag[w.id] <= 0) { startReload(); return false; }
  if (ammoCount(w) <= 0) { toast(`🔫 Out of ${w.ammo}.`); return false; }
  clickRay.setFromCamera({ x: (x / innerWidth) * 2 - 1, y: -(y / innerHeight) * 2 + 1 }, camera);
  const hit = planetMesh ? clickRay.intersectObject(planetMesh, false)[0] : null;
  if (!hit) return false;
  // aiming at a beast near the impact point counts as a shot at it
  let near = null, nearD = 3.2;
  for (const c of [...bears, ...wolves, ...Threats.robbers, ...Prey]) {
    if (!c || c.dead || c.hp <= 0 || !c.mesh) continue;
    const d = c.mesh.position.distanceTo(hit.point);
    if (d < nearD) { nearD = d; near = c; }
  }
  if (near) return fireAt(near);
  // turn the traveler toward the shot
  const toHit = hit.point.clone().sub(player.position);
  const upN = player.position.clone().normalize();
  toHit.addScaledVector(upN, -toHit.dot(upN));
  if (toHit.lengthSq() > 1e-4) { facing.copy(toHit.normalize()); faceAlong(player, player.position, facing); }
  Ammo[w.ammo]--; Mag[w.id]--;
  wearWeapon(w.id, w.id === 'shotgun' ? 1.4 : 0.8);
  playerAttackCd = Math.max(0.3, w.rate);
  startAttack();
  const n = player.position.clone().normalize();
  const muzzle = player.position.clone().addScaledVector(n, 1.25).addScaledVector(facing, 0.45);
  const pellets = w.id === 'shotgun' ? 3 : 1;
  for (let p = 0; p < pellets; p++) tracer(muzzle, hit.point.clone().add(V3(rand(-0.8, 0.8), rand(-0.4, 0.8), rand(-0.8, 0.8))));
  burst(muzzle, 0xffd97a, 6, 1.2);
  burst(hit.point.clone(), 0xffd97a, 4, 0.8);
  chime(w.tier >= 3 ? 180 : 300);
  try { sfxShot(w); } catch { /* audio */ }
  if (Mag[w.id] <= 0) setTimeout(() => startReload(), 250);
  renderStats();
  return true;
}

// ---------- progression save/restore ----------
function saveProgression() {
  return {
    research: {
      insight: Research.insight, unlocked: [...Research.unlocked],
      speed: Research.speed, healBonus: Research.healBonus, rangedBonus: Research.rangedBonus,
      farmBonus: Research.farmBonus, tradeBonus: Research.tradeBonus, upkeepBonus: Research.upkeepBonus,
      stormWard: Research.stormWard,
      ashMask: !!Research.ashMask, heatGear: !!Research.heatGear,
      queue: Research.queue ? { ...Research.queue } : null,
      queued: Research.queued ? { ...Research.queued } : null,
    },
    tools: { ...tools },
    loadout: { ...Loadout }, ammo: { ...Ammo }, mag: { ...Mag }, condition: { ...Condition }, unlockedWeapons: [...UnlockedWeapons],
    pendingTrait: pendingTrait ? [...pendingTrait] : null,
    threats: {
      robbersDrivenOff: Threats.robbersDrivenOff || 0, thefts: Threats.thefts || 0,
      bounties: Threats.bounties || 0, reputation: Threats.reputation || 0,
      wolvesCulled: Threats.wolvesCulled || 0, bearsBested: Threats.bearsBested || 0,
      venison: Threats.venison || 0, boars: Threats.boars || 0, captured: Threats.captured || 0, recovered: Threats.recovered || 0,
      honest: Threats.honest || 0, feared: Threats.feared || 0, kind: Threats.kind || 0,
      wanted: { ...(Threats.wanted || {}) },
      rustled: Threats.rustled ? { kind: Threats.rustled.kind, day: Threats.rustled.day } : null,
    },
    bountiesClaimed: { ...BountyClaimed },
    weather: { next: Weather.next, forecast: Weather.forecast.map((f) => ({ ...f })), history: [...Weather.history], lastMajorDay: Weather.lastMajorDay },
    homeTech: {
      workshop: !!Home.workshop, windmill: !!Home.windmill, sawmill: !!Home.sawmill, mill: !!Home.mill,
      pump: !!Home.pump, forge: !!Home.forge, gunsmith: !!Home.gunsmith, irrigation: !!Home.irrigation,
      stormShutters: !!Home.stormShutters, weatherStation: !!Home.weatherStation,
      refrigeration: !!Home.refrigeration, firebreak: !!Home.firebreak,
      telegraph: !!Home.telegraph, radio: !!Home.radio, greenhouse: !!Home.greenhouse, fishTrap: !!Home.fishTrap,
      lightningRod: !!Home.lightningRod, sandbags: !!Home.sandbags, hailNetting: !!Home.hailNetting, scarecrow: !!Home.scarecrow,
    },
  };
}
function restoreProgression(p) {
  if (!p) return;
  if (p.research) {
    Research.insight = Math.max(0, p.research.insight || 0);
    Research.unlocked = [...(p.research.unlocked || [])];
    Research.speed = p.research.speed || 1;
    Research.healBonus = p.research.healBonus || 0;
    Research.rangedBonus = p.research.rangedBonus || 1;
    Research.farmBonus = p.research.farmBonus || 1;
    Research.tradeBonus = p.research.tradeBonus || 1;
    Research.upkeepBonus = p.research.upkeepBonus || 0;
    Research.stormWard = p.research.stormWard || 0;
    Research.ashMask = !!p.research.ashMask;
    Research.heatGear = !!p.research.heatGear;
    Research.queue = p.research.queue ? { ...p.research.queue } : null;
    Research.queued = p.research.queued ? { ...p.research.queued } : null;
  }
  if (p.tools) Object.assign(tools, p.tools);
  if (p.loadout) Object.assign(Loadout, p.loadout);
  WeaponState.mode = Loadout.ranged ? 'ranged' : 'melee';
  if (p.ammo) Object.assign(Ammo, p.ammo);
  if (p.mag) Object.assign(Mag, p.mag);
  if (p.condition) Object.assign(Condition, p.condition);
  for (const id of UnlockedWeapons) if (Condition[id] === undefined) Condition[id] = 100;
  reloadT = 0; reloadWeaponId = null;
  if (Array.isArray(p.unlockedWeapons) && p.unlockedWeapons.length) {
    UnlockedWeapons.length = 0;
    for (const id of p.unlockedWeapons) if (WEAPONS[id]) UnlockedWeapons.push(id);
  }
  if (p.threats) Object.assign(Threats, { robbersDrivenOff: 0, thefts: 0, bounties: 0, reputation: 0, wolvesCulled: 0, bearsBested: 0, venison: 0, boars: 0, captured: 0, recovered: 0, honest: 0, feared: 0, kind: 0, wanted: {} }, p.threats);
  Threats.wanted = { ...(p.threats?.wanted || Threats.wanted || {}) };
  if (p.threats?.rustled) {
    Threats.rustled = { ...p.threats.rustled, pos: latLonToVec3(13, 158, 0).normalize() };
    try { addHerdTrail(); } catch { /* scene not ready */ }
  } else Threats.rustled = null;
  if (p.bountiesClaimed) Object.assign(BountyClaimed, p.bountiesClaimed);
  if (p.pendingTrait) pendingTrait = [...p.pendingTrait];
  if (p.weather) {
    Weather.next = p.weather.next || null;
    Weather.forecast = (p.weather.forecast || []).map((f) => ({ ...f }));
    Weather.history = [...(p.weather.history || [])];
    Weather.lastMajorDay = p.weather.lastMajorDay ?? -99;
    if (typeof setTelegraph === 'function') setTelegraph(Weather.next, true);
  }
  if (p.homeTech) Object.assign(Home, p.homeTech);
  if (typeof applyHeroChapter === 'function') applyHeroChapter(Life.chapter || 0);
  if (typeof applyHeroRanged === 'function') applyHeroRanged(equippedRanged());
}



function seasonOf(day) { return Math.floor((day - 1) / DAYS_PER_SEASON) % 4; }
function seasonNow() { return seasonOf(Life.day); }
function isNight() { const t = ((Life.t % 1) + 1) % 1; return t >= 0.62 || t < 0.05; }
const _skyDay = new THREE.Color(0x0e2634), _skyNight = new THREE.Color(0x06121e);
const _skyTopDay = new THREE.Color(0x091b2a), _skyTopNight = new THREE.Color(0x040b15);
const _skyHorizonDay = new THREE.Color(0x133342), _skyHorizonNight = new THREE.Color(0x081726);
let starPts = null, hemiL = null;
scene.traverse((o) => { if (!starPts && o.isPoints) starPts = o; if (!hemiL && o.isHemisphereLight) hemiL = o; });
function updateSky() {
  const t = ((Life.t % 1) + 1) % 1;
  const dl = Math.sin(t * Math.PI * 2 - 0.3);
  const dayF = THREE.MathUtils.smoothstep(dl, -0.15, 0.5);
  scene.background.copy(_skyNight).lerp(_skyDay, dayF);
  // weather mood: snow haze, storm murk, ash, fire glow
  try {
    const ids = Weather.active.map((h) => h.id);
    if (ids.includes('blizzard')) scene.background.lerp(new THREE.Color(0xd7eefb), 0.35);
    else if (ids.includes('thunder') || ids.includes('flood')) scene.background.lerp(new THREE.Color(0x415a6e), 0.3);
    else if (ids.includes('eruption')) scene.background.lerp(new THREE.Color(0x6a4a3a), 0.32);
    else if (ids.includes('wildfire')) scene.background.lerp(new THREE.Color(0x7a4a2a), 0.28);
  } catch { /* early boot */ }
  const ang = t * Math.PI * 2 - Math.PI / 2;
  sun.position.set(Math.cos(ang) * 60 * S, Math.sin(ang) * 60 * S + 8 * S, 25 * S);
  atmoUniforms.uSunDir.value.copy(sun.position).normalize();
  sun.intensity = (0.55 + dayF * 2.0) * (papercraftCam ? 1.02 : 1);
  if (hemiL) {
    hemiL.intensity = (0.65 + dayF * 0.55) * (papercraftCam ? 1.18 : 1);
    if (papercraftCam) {
      hemiL.color.setHex(0xfbf1dc);
      hemiL.groundColor.setHex(0x6c7fa0);
    } else {
      hemiL.color.setHex(0xeef6e8);
      hemiL.groundColor.setHex(0x365f70);
    }
  }
  ambientL.intensity = (0.38 + dayF * 0.24) * (papercraftCam ? 1.48 : 1);
  ambientL.color.setHex(papercraftCam ? 0xf5ebd6 : 0x9bc7cf);
  sun.color.setHex(papercraftCam ? 0xfff1ce : 0xfff3d4);
  if (starPts) starPts.material.opacity = 0.72 * (1 - dayF) + 0.16;
  for (const L of nightLights) L.l.intensity = L.base * (1 - dayF * 0.7);
  // the dome follows the clock, with a subtle warm dawn/dusk horizon lift
  const sunsetF = Math.exp(-Math.pow((dl - 0.08) / 0.28, 2));
  skyUniforms.uTop.value.copy(_skyTopNight).lerp(_skyTopDay, dayF);
  skyUniforms.uHorizon.value.copy(_skyHorizonNight).lerp(_skyHorizonDay, dayF);
  skyUniforms.uHorizon.value.lerp(_mixCol.setHex(0xb85e32), sunsetF * 0.28);
  skyUniforms.uTop.value.lerp(scene.background, 0.12);
  skyUniforms.uHorizon.value.lerp(scene.background, 0.30);
  skyUniforms.uSunDir.value.copy(sun.position).normalize();
  try { oceanUniforms.uSky.value.copy(skyUniforms.uHorizon.value).lerp(_mixCol.setHex(0x88c8d8), dayF * 0.5); } catch { /* early boot */ }
  renderer.toneMappingExposure = 1.0 + dayF * 0.06;
}
function dayPillText() {
  const icon = isNight() ? '🌙' : '☀️';
  let s = `${icon} Day ${Life.day} · ${SEASON_ICON[seasonNow()]} ${SEASONS[seasonNow()]}`;
  if (Life.festival) s += ' · 🎉 Festival!';
  else if (Life.forecast) s += ` · ⚠️ ${DISASTER_ICON[Life.forecast]} tomorrow`;
  return s;
}
tickers.push((t, dt) => {
  if (!playerDead && !sleeping) {
    Life.t += dt / DAY_LEN;
    if (Life.t >= 1) { Life.t -= 1; Life.day++; dawnRoutine(false); }
  }
  updateSky();
  const el = document.getElementById('day-pill');
  if (el) { const s = dayPillText(); if (el.textContent !== s) el.textContent = s; }
});
// --- sleep ---
let sleeping = false;
function sleepUntilMorning() {
  if (sleeping || playerDead) return;
  if (!shelterBuilt()) return toast('⛺ Pitch a tent before sleeping (H).');
  sleeping = true;
  const f = document.getElementById('sleep-fade');
  f.classList.remove('hidden');
  requestAnimationFrame(() => f.classList.add('show'));
  chime(320);
  setTimeout(() => {
    Life.t = 0.06; Life.day++;
    dawnRoutine(true);
    f.classList.remove('show');
    setTimeout(() => { f.classList.add('hidden'); sleeping = false; }, 700);
  }, 1000);
}
// --- the overnight engine: every subsystem resolves here at dawn ---
let overnightNews = [];
function dawnRoutine(rested) {
  Life.nights++;
  Life.festival = (Life.day % DAYS_PER_SEASON === 0);
  Life.blizzard = false; Life.drought = false; Life.sheltered = false; Life.flood = false; // yesterday's weather ends
  const todayHit = Life.forecast; Life.forecast = null;
  const before = { ...inv };
  if (todayHit) triggerDisaster(todayHit);
  rollForecast();
  overnightNeeds(rested);
  overnightAnimals();
  overnightWildlife();
  overnightCrops();
  overnightSpoilage();
  overnightWorkers();
  overnightFamily(rested);
  overnightStall();
  overnightTech();
  overnightTravellers();
  overnightContracts();
  if (Life.chartMilestones?.['100']) { grantInsight(1); overnightNews.push('🗺️ the master chart yields +1 insight'); }
  ageKids();
  const bedQ = [70, 85, 100, 100, 100][Home.house] ?? 70;
  if (rested) {
    meters.energy = Math.max(meters.energy, bedQ);
    meters.health = Math.min(100, meters.health + 20);
  } else {
    meters.energy = Math.max(0, meters.energy - 30);
  }
  if (Life.festival) {
    meters.morale = Math.min(100, meters.morale + 30);
    addItem('food', 2);
    burst(player.position.clone(), 0xf7a8c4, 22, 2.5);
  }
  if (Life.bless?.aurora) addItem('food', 1); // sky blessing on the doorstep
  saveCheckpoint();
  renderStats();
  // day-end card: closure for yesterday + a hook for tomorrow
  const gains = [];
  for (const k of ['food', 'fish', 'meat', 'egg', 'milk', 'meal', 'wool', 'gold']) {
    const d = (inv[k] || 0) - (before[k] || 0);
    if (d > 0) gains.push(`+${d}${ITEM_ICON[k] || k}`);
  }
  const ripe = Home.plots.filter((p) => p.bought && p.crop && p.growth >= 3).length;
  let msg = `☀️ Day ${Life.day} · ${SEASONS[seasonNow()]}` + (rested ? '' : ' (nodded off outside 😴−⚡)') + (Life.festival ? ` · 🎉 ${SEASONS[seasonNow()]} festival!` : '');
  if (gains.length) msg += ` — overnight: ${gains.join(' ')}`;
  else msg += ' — herd ate, fields drank';
  if (ripe > 0) msg += ` · ${ripe} plot${ripe > 1 ? 's' : ''} ripe!`;
  else msg += ' · tomorrow: water + check traps';
  if (overnightNews.length) msg += ' · ' + overnightNews.join(' · ');
  overnightNews = [];
  if (Life.forecast) msg += ` — ⚠️ ${DISASTER_ICON[Life.forecast]} tomorrow! Prepare!`;
  toast(msg);
  chime(520);
}
// --- life-sim save/load (v2; old v1 saves load with fresh homestead defaults) ---
function saveLife() {
  return {
    day: Life.day, t: Life.t, clothes: Life.clothes, gen: Life.gen, ring: Life.ring,
    spouse: Life.spouse, kids: Life.kids.map((k) => ({ ...k })), workers: Life.workers.map((w) => ({ ...w })),
    wolfRaid: Life.wolfRaid || 0,
    forecast: Life.forecast, nights: Life.nights, lastGift: { ...Life.lastGift }, kidSeq: Life.kidSeq,
    stats: { ...Life.stats }, rot: { ...Life.rot }, chronicle: [...Life.chronicle],
    bless: { ...(Life.bless || {}) },
    fishBook: { ...(Life.fishBook || {}) }, recipes: { ...(Life.recipes || {}) }, packBonus,
    chapter: Life.chapter || 0, age: Life.age || 20,
    story: [...(Life.story || [])], traits: [...(Life.traits || [])], hazardWins: { ...(Life.hazardWins || {}) }, epitaph: Life.epitaph || null, scars: [...(Life.scars || [])],
    seenCards: [...(Life.seenCards || [])], ngPlus: Life.ngPlus || 0, seed: Life.seed || 1,
    legacy: Life.legacy ? { ...Life.legacy, traits: [...(Life.legacy.traits || [])] } : null,
    progression: saveProgression(),
    rpg: { level: RPG.level, xp: Math.round(RPG.xp), xpNext: RPG.xpNext, weapon: RPG.weapon, perkChop: RPG.perkChop, perkRun: RPG.perkRun, perkTame: RPG.perkTame },
    home: { house: Home.house, tent: !!Home.tent, campfire: !!Home.campfire, well: Home.well, barn: Home.barn, fences: Home.fences, cabin: Home.cabin, stall: Home.stall, lanterns: Home.lanterns, dog: Home.dog, decor: Home.decor, dock: !!Home.dock, raft: !!Home.raft, boat: !!Home.boat, build: Home.build ? { target: Home.build.target, t: Home.build.t, dur: Home.build.dur } : null, sites: JSON.parse(JSON.stringify(Home.sites || {})), plots: Home.plots.map((p) => ({ crop: p.crop, growth: p.growth, water: p.water, bought: p.bought })) },
    artifacts: { ...ArtifactState.claimed },
    lastTravellerDay: Life.lastTravellerDay || 0,
    chartMilestones: { ...(Life.chartMilestones || {}) },
    pendingMealBuff: Life.pendingMealBuff || null,
    buffs: { ...Buffs },
    dailyContracts: (Life.dailyContracts || []).map((c) => ({ ...c })),
    crates: groundCrates.map((c) => { const ll = normalToLatLon(c.mesh.position.clone().normalize()); return { item: c.item, count: c.count, lat: ll.lat, lon: ll.lon }; }),
    store: { ...shelterStore },
    animals: animals.map((a) => ({ kind: a.kind, fed: a.fed, sick: a.sick })),
    hearts: NPCS.map((n) => ({ id: n.id, hearts: n.hearts || 0 })),
  };
}
function restoreLife(s) {
  Object.assign(Life, { day: s.day ?? 1, t: s.t ?? 0.3, clothes: s.clothes ?? 0, gen: s.gen ?? 1, ring: !!s.ring, spouse: s.spouse ?? null, forecast: s.forecast ?? null, nights: s.nights ?? 0, kidSeq: s.kidSeq ?? 0, chapter: s.chapter ?? 0, age: s.age ?? 20 });
  Life.kids = (s.kids || []).map((k) => ({ ...k }));
  Life.workers = (s.workers || []).map((w) => ({ ...w }));
  Life.lastGift = { ...(s.lastGift || {}) };
  Life.story = [...(s.story || [])];
  Life.traits = [...(s.traits || [])];
  Life.hazardWins = { ...(s.hazardWins || {}) };
  Life.epitaph = s.epitaph || null;
  Life.scars = [...(s.scars || [])];
  Life.seenCards = [...(s.seenCards || [])];
  Life.ngPlus = s.ngPlus || 0;
  Life.seed = s.seed || (1 + ((Math.random() * 1000000000) | 0));
  Life.legacy = s.legacy ? { ...s.legacy, traits: [...(s.legacy.traits || [])] } : null;
  Object.assign(Life.stats, s.stats || {});
  Object.assign(Life.rot, s.rot || {});
  Life.chronicle = [...(s.chronicle || [])];
  Life.bless = { ...((s.bless) || {}) };
  Life.wolfRaid = s.wolfRaid || 0;
  Life.fishBook = { ...(s.fishBook || {}) };
  Life.recipes = { ...(s.recipes || {}) };
  Life.lastTravellerDay = s.lastTravellerDay || 0;
  Life.chartMilestones = { ...(s.chartMilestones || {}) };
  Life.pendingMealBuff = s.pendingMealBuff || null;
  Object.assign(Buffs, { day: 0, work: false, ranged: false, cold: false, harvest: false, speed: false }, s.buffs || {});
  Life.dailyContracts = Array.isArray(s.dailyContracts) ? s.dailyContracts.map((c) => ({ ...c })) : [];
  if (typeof applyChartPerks === 'function') applyChartPerks(true);
  ArtifactState.claimed = { ...(s.artifacts || {}) };
  ArtifactState.count = Object.keys(ArtifactState.claimed).length;
  if (typeof refreshArtifactVisuals === 'function') refreshArtifactVisuals();
  for (const k of Object.keys(shelterStore)) delete shelterStore[k];
  if (s.store) for (const id of STORE_ITEMS) {
    const n = Math.floor(Number(s.store[id]) || 0);
    if (n > 0) shelterStore[id] = n;
  }
  clearAllCrates();
  if (Array.isArray(s.crates)) for (const c of s.crates) {
    if (c && STORE_NAMES[c.item] && Number(c.count) > 0 && Number.isFinite(Number(c.lat)) && Number.isFinite(Number(c.lon))) {
      spawnCrate(c.item, Math.floor(Number(c.count)), Number(c.lat), Number(c.lon));
    }
  }
  if (s.rpg) {
    RPG.level = Math.max(1, Math.min(20, s.rpg.level | 0 || 1));
    RPG.xp = Math.max(0, s.rpg.xp || 0);
    RPG.xpNext = s.rpg.xpNext || (35 + (RPG.level - 1) * 28);
    RPG.weapon = Math.max(0, Math.min(3, s.rpg.weapon | 0 || 0));
    RPG.perkChop = s.rpg.perkChop || 1; RPG.perkRun = s.rpg.perkRun || 1; RPG.perkTame = s.rpg.perkTame || 1;
    threatLevel = RPG.level;
    rpgRefreshMults();
  }
  if (typeof s.packBonus === 'number') packBonus = Math.max(0, Math.min(24, s.packBonus | 0));
  if (typeof s.stats?.fishCaught !== 'number') Life.stats.fishCaught = 0;
  Home.build = null;
  if (s.home) {
    Home.house = s.home.house ?? 0; Home.tent = !!s.home.tent; Home.campfire = !!s.home.campfire;
    Home.well = !!s.home.well; Home.barn = s.home.barn ?? 0;
    Home.fences = s.home.fences ?? 0; Home.cabin = !!s.home.cabin; Home.stall = !!s.home.stall;
    Home.lanterns = s.home.lanterns ?? 0; Home.dog = !!s.home.dog; Home.decor = s.home.decor ?? 0;
    Home.dock = !!s.home.dock; Home.raft = !!s.home.raft; Home.boat = !!s.home.boat;
    Home.sites = {};
    for (const [k, v] of Object.entries(s.home.sites || {})) {
      if (v && Number.isFinite(Number(v.lat)) && Number.isFinite(Number(v.lon))) Home.sites[k] = { lat: Number(v.lat), lon: Number(v.lon) };
    }
    Home.plots = (s.home.plots || []).map((p) => ({ bought: !!p.bought || !!p.crop, crop: !!p.crop, growth: p.growth ?? 0, water: !!p.water }));
    while (Home.plots.length < 6) Home.plots.push({ crop: false, growth: 0, water: false });
    const hb = s.home.build;
    const target = hb && Number.isFinite(hb.target) ? Math.min(4, Math.max(1, Math.floor(hb.target))) : 0;
    Home.build = target > Home.house
      ? {
          target,
          t: Math.max(0, Math.min(Number(hb.dur) || HOUSE_BUILD_DUR, Number(hb.t) || 0)),
          dur: Math.max(0.2, Number(hb.dur) || HOUSE_BUILD_DUR),
        }
      : null;
  }
  if (s.progression) restoreProgression(s.progression);
  rebuildHomestead();
  clearAnimals();
  for (const sa of s.animals || []) spawnAnimal(sa.kind, true);
  for (const sh of s.hearts || []) { const n = NPCS.find((x) => x.id === sh.id); if (n) n.hearts = sh.hearts || 0; }
  settleSpouse(false);
  spawnWorkers();
  spawnKidsMeshes();
  if (Home.dog && !dogEnt) spawnDog();
  renderStats();
}

// --- needs: hunger, warmth buffer, morale + clothing ---
function familyUpkeep() {
  let n = 1; // self
  if (Life.spouse) n += 1;
  for (const k of Life.kids) n += k.stage >= 2 ? 2 : 1;
  for (const w of Life.workers) n += 2;
  return n;
}
function kidStageName(s) { return ['Baby', 'Child', 'Teen', 'Adult'][s] || '?'; }
let hungerWarned = false;
let starvingWarned = false;
let autoEatCd = 0;
function moraleTarget() {
  let m = 45 + Home.house * 7 + Home.decor * 3 + (Life.spouse ? 10 : 0) + Life.kids.length * 3 + (Life.festival ? 25 : 0) + (Life.bless?.bell ? 10 : 0);
  if (Life.grief > 0) m -= 30;
  return THREE.MathUtils.clamp(m, 5, 100);
}
function moraleSpeed() { const m = meters.morale ?? 80; return m < 30 ? 0.9 : (m > 70 ? 1.05 : 1); }
function nearHomeFire() {
  if (!homeFirePos) return false;
  return player.position.distanceTo(homeFirePos) < 7;
}
// Warmth is the body's heat buffer; when it runs out, the old cold meter climbs.
function coldTick(dt, nn) {
  const winter = seasonNow() === 3;
  const arctic = biomeAt(nn) === 'arctic';
  if (Buffs.day === Life.day && Buffs.cold) {
    meters.warmth = Math.min(100, meters.warmth + dt * 16);
    meters.cold = Math.max(0, meters.cold - dt * 24);
    return;
  }
  let exposure = arctic ? 9 : 0;
  if (winter && !arctic) exposure += 5;
  else if (winter) exposure += 2;
  if (isNight()) exposure += 1;
  if (Life.blizzard) exposure += Home.stormShutters ? 3 : 6;
  if (Life.blizzard && Home.barn) exposure -= 1;
  exposure *= (1 - (Research.stormWard || 0));
  if (Life.bless?.flame) exposure *= 0.8;
  const wTarget = THREE.MathUtils.clamp(100 - exposure * 10 + (nearHomeFire() ? 60 : 0) + Life.clothes * 12, 0, 100);
  const rate = 3 + exposure;
  meters.warmth += THREE.MathUtils.clamp(wTarget - meters.warmth, -dt * rate, dt * rate);
  if ((meters.warmth ?? 100) >= 60) {
    meters.cold = Math.max(0, meters.cold - 12 * dt);
  } else {
    const clothF = 1 - 0.22 * (Life.clothes || 0);
    meters.cold = Math.min(100, meters.cold + ((60 - meters.warmth) / 60) * 6 * clothF * dt);
  }
  if (meters.cold >= 60) meters.energy = Math.max(0, meters.energy - 4 * dt);
}
function overnightNeeds(rested) {
  // family supper: auto-eat cheapest raw produce first, hearty meals saved for the trail
  const need = Math.max(1, familyUpkeep() - (Research.upkeepBonus || 0));
  let ate = 0;
  while (ate < need) {
    let took = false;
    for (const k of ['fish', 'egg', 'milk', 'food']) { if (inv[k] > 0) { inv[k]--; ate++; took = true; break; } }
    if (!took) break;
  }
  if (ate < need) {
    meters.hunger = Math.max(0, meters.hunger - 40);
    meters.morale = Math.max(0, meters.morale - 15);
    Life.grief = Math.min(1.5, (Life.grief || 0) + 0.6);
  }
  meters.hunger = Math.max(0, meters.hunger - 5);
  renderStats();
}
function cookMeal() {
  if (playerDead) return;
  if (!Home.campfire) return toast('🔥 Light a campfire before cooking (H).');
  const have = (inv.food || 0) + (inv.fish || 0) + (inv.meat || 0) + (inv.egg || 0) + (inv.milk || 0);
  if (have < 2) return toast('🍲 Need 2 produce (🍎/🐟/🍖/🥚/🥛) to cook a meal.');
  const used = [];
  let need = 2;
  for (const k of ['meat', 'fish', 'food', 'egg', 'milk']) { while (need > 0 && inv[k] > 0) { inv[k]--; used.push(k); need--; } }
  inv.meal = (inv.meal || 0) + 1; // net −1 pack, always fits
  meters.energy = Math.min(100, meters.energy + 5);
  // recipe discovery: first time you mix a combo, it is remembered
  const key = [...used].sort().join('+');
  Life.recipes = Life.recipes || {};
  const isNew = key && !Life.recipes[key];
  if (key) Life.recipes[key] = (Life.recipes[key] || 0) + 1;
  const counts = used.reduce((a, k) => (a[k] = (a[k] || 0) + 1, a), {});
  let buff = 'trail';
  if (counts.fish === 2) buff = 'river';
  else if (counts.meat === 2) buff = 'hunter';
  else if (counts.egg && counts.milk) buff = 'warm';
  else if (counts.food === 2) buff = 'harvest';
  Life.pendingMealBuff = buff;
  const bi = BUFF_INFO[buff];
  burst(homeFirePos ? homeFirePos.clone() : player.position.clone(), 0xffb35a, isNew ? 26 : 14, isNew ? 3 : 2);
  chime(700); if (isNew) setTimeout(() => chime(880), 140);
  toast(isNew ? `🍲 New recipe! ${used.join(' + ')} → ${bi.name} (${bi.text} today).` : `🍲 Cooked ${bi.name} — F to eat (${bi.text} today).`);
  if (onGainXp) onGainXp(isNew ? 18 : 10, (homeFirePos ? homeFirePos.clone() : player.position.clone()));
  renderStats();
}
tickers.push((t, dt) => {
  if (playerDead || sleeping) return;
  // RPG pacing: hunger drains ~3x slower so exploring beats eating on schedule.
  meters.hunger = Math.max(0, (meters.hunger ?? 100) - dt * (100 / 900));
  autoEatCd = Math.max(0, autoEatCd - dt);
  // A starving traveler loses health for real. Food in the pack is a safety
  // net: at critical health the explorer eats automatically, but only after a
  // short cooldown so a single crisis does not empty the whole pack.
  if (meters.hunger <= 0) {
    meters.health = Math.max(0, meters.health - 2 * dt);
    meters.energy = Math.max(0, meters.energy - 3 * dt);
    lastDamageT = combatNow; // no passive healing while starving
    if (!starvingWarned) { starvingWarned = true; toast('🍽️ Starving! Your health is dropping — eat (F) or find food now.'); chime(200); }
    if (meters.health <= 0 && !playerDead) {
      lastDamageCause = 'starvation';
      lastDamageCauseAt = combatNow;
      killPlayer();
      return;
    }
  } else {
    starvingWarned = false;
    if (meters.hunger <= 25 && !hungerWarned) { hungerWarned = true; toast('🍽️ Getting hungry — press F to eat before your health starts dropping.'); }
    if (meters.hunger > 30) hungerWarned = false;
  }
  if (autoEatCd <= 0 && meters.health <= 30 && meters.hunger <= 55) {
    if (autoEatIfCritical()) autoEatCd = 12;
  }
  const stock = inv.food + (inv.fish || 0) + (inv.egg || 0) + (inv.milk || 0) + (inv.meal || 0);
  if (stock > Life.stats.maxFood) Life.stats.maxFood = stock;
  if (Life.grief > 0) Life.grief = Math.max(0, Life.grief - dt / 120);
  const mt = moraleTarget();
  meters.morale += THREE.MathUtils.clamp(mt - (meters.morale ?? 80), -dt * 2, dt * 2);
});

// --- homestead: buildings, plots, well (fixed site south of Clover Fields) ---
const HOME = { lat: -3, lon: 56 };
const Home = {
  house: 0, tent: false, campfire: false, build: null, well: false, barn: 0, fences: 0, cabin: false, stall: false,
  lanterns: 0, dog: false, decor: 0, dmg: {},
  workshop: false, windmill: false, sawmill: false, mill: false, pump: false, forge: false,
  gunsmith: false, irrigation: false, stormShutters: false, weatherStation: false,
  refrigeration: false, firebreak: false, dynamo: false,
  telegraph: false, radio: false, greenhouse: false, fishTrap: false,
  lightningRod: false, sandbags: false, hailNetting: false, scarecrow: false,
  dock: false, raft: false, boat: false,
  sites: {},
  plots: Array.from({ length: 6 }, () => ({ crop: false, growth: 0, water: false })),
};
// Where each structure sits by default. Choosing a site in build mode stores an
// override in Home.sites, so the whole homestead can be laid out freely.
const SITE_DEFAULTS = {
  house: { lat: -2, lon: 56, r: 3.0, label: 'the house' },
  well: { lat: -1.5, lon: 54, r: 1.2, label: 'the well' },
  barn: { lat: -5, lon: 55, r: 2.5, label: 'the barn' },
  cabin: { lat: -0.5, lon: 52.5, r: 1.9, label: 'the cabin' },
  stall: { lat: -2.5, lon: 59.5, r: 1.7, label: 'the stall' },
  workshop: { lat: 2.6, lon: 55, r: 2.1, label: 'the workshop' },
  windmill: { lat: 3.5, lon: 50.5, r: 1.9, label: 'the windmill' },
  sawmill: { lat: -7.5, lon: 51, r: 2.2, label: 'the sawmill' },
  mill: { lat: 3.5, lon: 59.5, r: 1.9, label: 'the mill' },
  pump: { lat: 0.8, lon: 51.5, r: 1.1, label: 'the steam pump' },
  gunsmith: { lat: -7.5, lon: 58.5, r: 2.0, label: 'the gunsmith' },
  dock: { lat: -17.6, lon: 56, r: 1.3, label: 'the dock' },
  plot0: { lat: -4.5, lon: 53.5, r: 1.25, label: 'a field plot' },
  plot1: { lat: -4.5, lon: 54.5, r: 1.25, label: 'a field plot' },
  plot2: { lat: -4.5, lon: 55.5, r: 1.25, label: 'a field plot' },
  plot3: { lat: -4.5, lon: 56.5, r: 1.25, label: 'a field plot' },
  plot4: { lat: -4.5, lon: 57.5, r: 1.25, label: 'a field plot' },
  plot5: { lat: -4.5, lon: 58.5, r: 1.25, label: 'a field plot' },
};
const HOME_FIXED = [
  { lat: -3, lon: 58, r: 0.8, label: 'the cookpot', fixed: true },
  { lat: 0, lon: 59.5, r: 0.8, label: 'the bounty board', fixed: true },
];
function siteFor(key) {
  const s = Home.sites && Home.sites[key];
  const d = SITE_DEFAULTS[key] || SITE_DEFAULTS.house;
  return s ? { lat: Number(s.lat) || 0, lon: Number(s.lon) || 0 } : { lat: d.lat, lon: d.lon };
}
function houseSite() { return siteFor('house'); }
function houseOffset(dLat, dLon, h = 0) {
  const s = houseSite();
  return homeSpot(s.lat + dLat, s.lon + dLon, h);
}
function barnSite() { return siteFor('barn'); }
function siteBuilt(key) {
  if (key === 'house') return Home.house > 0 || !!Home.build;
  if (key === 'well') return !!Home.well;
  if (key === 'barn') return Home.barn > 0;
  if (key === 'cabin') return !!Home.cabin;
  if (key === 'stall') return !!Home.stall;
  if (key === 'workshop') return !!Home.workshop;
  if (key === 'windmill') return !!Home.windmill;
  if (key === 'sawmill') return !!Home.sawmill;
  if (key === 'mill') return !!Home.mill;
  if (key === 'pump') return !!Home.pump;
  if (key === 'gunsmith') return !!Home.gunsmith;
  if (key === 'dock') return !!Home.dock;
  if (/^plot\d$/.test(key)) return !!Home.plots[Number(key.slice(4))]?.bought;
  return false;
}
function siteKeyFor(def) {
  if (!def) return null;
  if (def.houseTier) return 'house';
  if (def.id === 'barn1' || def.id === 'barn2') return 'barn';
  if (def.id === 'dock') return 'dock';
  if (/^plot\d$/.test(def.id)) return def.id;
  return ['well', 'cabin', 'stall', 'workshop', 'windmill', 'sawmill', 'mill', 'pump', 'gunsmith'].includes(def.id) ? def.id : null;
}
let homeFirePos = null;
const homeGroup = new THREE.Group();
scene.add(homeGroup);
const plotMesh = [];
function homeSpot(lat, lon, h = 0.05) {
  const b = latLonToVec3(lat, lon, 0);
  return latLonToVec3(lat, lon, heightFor(b.normalize()) + h);
}
function placeAt(obj, lat, lon, h = 0.05, yaw = 0) {
  orientOnSphere(obj, homeSpot(lat, lon, h), yaw);
  homeGroup.add(obj);
  return obj;
}
function addOccluder(obj) {
  occluders.push(obj);
  try { occluderBoxes.push(new THREE.Box3().setFromObject(obj).expandByScalar(0.7)); } catch { /* boxes not ready yet */ }
}
const HOUSE_BUILD_DUR = 4.5;
const HOUSE_BUILD_NAMES = { 1: 'Mud Hut', 2: 'Farmhouse', 3: 'Big Farmhouse', 4: 'Manor' };
let houseBuildParts = null;
// soil + crop visuals per plot
const soilDryM = () => mat(0x8a5a33);
const soilWetM = () => mat(0x5a3a22);
function buildPlotMesh(i, lat, lon) {
  const g = new THREE.Group();
  const soil = mesh(new THREE.CylinderGeometry(0.85, 0.95, 0.3, 8), soilDryM(), 0, 0.12, 0);
  g.add(soil);
  const cropG = new THREE.Group();
  g.add(cropG);
  placeAt(g, lat, lon, 0, 0);
  plotMesh[i] = { g, soil, cropG };
  updatePlotMesh(i);
}
function updatePlotMesh(i) {
  const pm = plotMesh[i];
  if (!pm) return;
  const p = Home.plots[i];
  pm.soil.material = p.water ? soilWetM() : soilDryM();
  while (pm.cropG.children.length) pm.cropG.remove(pm.cropG.children[0]);
  if (!p.crop) return;
  const sproutM = mat(0x3fae4e), pumpkinM = mat(0xe07b2a);
  if (p.growth >= 1) for (let k = 0; k < 3; k++)
    pm.cropG.add(mesh(new THREE.ConeGeometry(0.14, 0.5 + p.growth * 0.25, 5), sproutM, -0.4 + k * 0.4, 0.5, (k % 2) * 0.3 - 0.15, false));
  if (p.growth >= 3) for (let k = 0; k < 2; k++)
    pm.cropG.add(mesh(new THREE.IcosahedronGeometry(0.26, 0), pumpkinM, -0.25 + k * 0.5, 0.35, 0.25, false));
}
function refreshPlotMeshes() { for (let i = 0; i < 6; i++) updatePlotMesh(i); }
function houseStyle(t) {
  return {
    w: t >= 3 ? 4.3 : 3.3,
    d: t >= 3 ? 3.7 : 2.9,
    hgt: t >= 4 ? 3.2 : 2.3,
    wallM: mat(t >= 4 ? 0xf5ebd4 : 0x996b42),
    roofM: t >= 3 ? checkerRoofM(0x883834, 0xa84d46, 6, 5) : checkerRoofM(0x345c58, 0x4c7c73, 6, 5),
    trimM: mat(0x52341e),
    stoneM: mat(0x82868c),
  };
}
function pitchedRoofGeo(w, d, h, overhang = 0.38) {
  const s = new THREE.Shape();
  const hw = w * 0.5 + overhang;
  s.moveTo(-hw, 0); s.lineTo(hw, 0); s.lineTo(0, h); s.closePath();
  const geo = new THREE.ExtrudeGeometry(s, { depth: d + overhang * 2, bevelEnabled: false });
  geo.translate(0, 0, -(d * 0.5 + overhang));
  geo.computeVertexNormals();
  return geo;
}
function buildHouseMesh() {
  if (Home.build) { buildHouseConstructionMesh(); return; }
  const t = Home.house, broken = Home.dmg.house;
  const hs = houseSite();
  if (t === 0) {
    if (!Home.tent) return;
    const tg = new THREE.Group();
    const canvasM = mat(0xd88844);
    const poleM = mat(0x6e4a2b);
    const tentS = new THREE.Shape();
    tentS.moveTo(-1.35, 0); tentS.lineTo(1.35, 0); tentS.lineTo(0, 1.85); tentS.closePath();
    const tentGeo = new THREE.ExtrudeGeometry(tentS, { depth: 2.3, bevelEnabled: false });
    tentGeo.translate(0, 0, -1.15);
    tg.add(mesh(tentGeo, canvasM, 0, 0, 0));
    tg.add(mesh(new THREE.BoxGeometry(0.9, 1.15, 0.08), mat(0x281e18), 0, 0.58, 1.14, false)); // entrance flap
    tg.add(mesh(new THREE.CylinderGeometry(0.055, 0.065, 2.55, 6).rotateX(Math.PI / 2), poleM, 0, 1.88, 0, false));
    for (const sz of [-1.18, 1.18]) tg.add(mesh(new THREE.CylinderGeometry(0.05, 0.06, 1.95, 6), poleM, 0, 0.96, sz, false));
    const roll = mesh(new THREE.CylinderGeometry(0.18, 0.18, 0.92, 6).rotateZ(Math.PI / 2), mat(0x3a827e), 1.65, 0.18, 0.3, false);
    tg.add(roll);
    placeAt(tg, hs.lat, hs.lon, 0, 0.4);
    return;
  }
  const g = new THREE.Group();
  const { w, d, hgt, wallM, roofM, trimM, stoneM } = houseStyle(t);
  const deckM = mat(0x8b6239);
  const blueGlassM = mat(0x5ca4b8, { emissive: 0x265466, emissiveIntensity: 0.25 });
  // Stone foundation plinth
  g.add(mesh(new THREE.BoxGeometry(w + 0.36, 0.32, d + 0.36), stoneM, 0, 0.16, 0));
  // Front timber porch deck + 3 stepped grey stone stairs
  g.add(mesh(new THREE.BoxGeometry(w + 0.2, 0.16, 0.95), deckM, 0, 0.24, d / 2 + 0.52));
  for (let st = 0; st < 3; st++) {
    g.add(mesh(new THREE.BoxGeometry(1.18, 0.1, 0.28), stoneM, 0, 0.05 + (2 - st) * 0.09, d / 2 + 1.05 + st * 0.26, false));
  }
  // Main walls + half-timber corner framing posts
  g.add(mesh(new THREE.BoxGeometry(w, hgt, d), wallM, 0, 0.28 + hgt / 2, 0));
  for (const sx of [-w / 2, w / 2]) for (const sz of [-d / 2, d / 2])
    g.add(mesh(new THREE.BoxGeometry(0.22, hgt + 0.06, 0.22), trimM, sx, 0.28 + hgt / 2, sz, false));
  // Overhanging pitched gable roof + ridge beam
  const roofH = t >= 3 ? 1.75 : 1.48;
  g.add(mesh(pitchedRoofGeo(w, d, roofH, 0.38), roofM, 0, 0.26 + hgt, 0));
  g.add(mesh(new THREE.BoxGeometry(0.18, 0.18, d + 0.85), trimM, 0, 0.28 + hgt + roofH, 0, false));
  // Framed front door + brass handle
  g.add(mesh(new THREE.BoxGeometry(0.94, 1.42, 0.12), trimM, 0, 0.98, d / 2 + 0.02, false));
  g.add(mesh(new THREE.BoxGeometry(0.76, 1.28, 0.14), mat(0x6b4528), 0, 0.94, d / 2 + 0.03, false));
  g.add(mesh(new THREE.IcosahedronGeometry(0.05, 0), mat(0xe4be46), 0.24, 0.92, d / 2 + 0.12, false));
  // Mullioned blue-glass windows with wooden frames & flowerboxes
  for (const sx of [-1, 1]) {
    const wx = sx * (w * 0.3);
    g.add(mesh(new THREE.BoxGeometry(0.72, 0.72, 0.12), trimM, wx, 1.45, d / 2 + 0.02, false));
    g.add(mesh(new THREE.BoxGeometry(0.56, 0.56, 0.14), blueGlassM, wx, 1.45, d / 2 + 0.03, false));
    g.add(mesh(new THREE.BoxGeometry(0.58, 0.05, 0.16), trimM, wx, 1.45, d / 2 + 0.04, false));
    g.add(mesh(new THREE.BoxGeometry(0.05, 0.58, 0.16), trimM, wx, 1.45, d / 2 + 0.04, false));
    g.add(mesh(new THREE.BoxGeometry(0.76, 0.14, 0.22), trimM, wx, 1.04, d / 2 + 0.12, false));
    g.add(mesh(new THREE.IcosahedronGeometry(0.11, 0), mat(0x4aa854), wx - 0.16, 1.15, d / 2 + 0.14, false));
    g.add(mesh(new THREE.IcosahedronGeometry(0.11, 0), mat(0xf27a8e), wx + 0.12, 1.16, d / 2 + 0.14, false));
  }
  if (t >= 3) { // side wing with its own pitched roof + cellar door
    g.add(mesh(new THREE.BoxGeometry(2.35, 0.26, 2.35), stoneM, w / 2 + 0.85, 0.13, 0.35));
    g.add(mesh(new THREE.BoxGeometry(2.15, 1.85, 2.15), wallM, w / 2 + 0.85, 1.15, 0.35));
    const wingRoof = mesh(pitchedRoofGeo(2.15, 2.15, 1.1, 0.28), roofM, w / 2 + 0.85, 2.05, 0.35);
    wingRoof.rotation.y = Math.PI / 2; g.add(wingRoof);
    g.add(mesh(new THREE.BoxGeometry(0.9, 1.1, 0.14), trimM, -w / 2 + 0.6, 0.68, d / 2 + 0.03, false));
  }
  // Stone masonry chimney + cap
  const chim = mesh(new THREE.BoxGeometry(0.52, 1.6, 0.52), stoneM, w / 4, 0.26 + hgt + 1.15, -d / 4);
  g.add(chim);
  g.add(mesh(new THREE.BoxGeometry(0.66, 0.14, 0.66), stoneM, w / 4, 0.26 + hgt + 1.98, -d / 4, false));
  g.userData.chimney = new THREE.Vector3(w / 4, 0.26 + hgt + 2.1, -d / 4);
  if (broken) { g.rotation.z = 0.12; }
  placeAt(g, hs.lat, hs.lon, 0, 0.5);
  addOccluder(g);
  Home.chimneyG = g;
}
const windowGlowM = new THREE.MeshStandardMaterial({ color: 0xffe9a3, emissive: 0xffb35a, emissiveIntensity: 0.4, flatShading: true });

// House construction: a staged Age-of-Empires-style build (scaffold, hammering hands, rising walls).
function buildHouseConstructionMesh() {
  const b = Home.build;
  if (!b) return;
  const { w, d, hgt, wallM, roofM } = houseStyle(b.target);
  const g = new THREE.Group();
  const baseH = 0.12;
  const foundation = mesh(new THREE.BoxGeometry(w + 0.55, baseH, d + 0.55), mat(0x8d8f93), 0, baseH / 2, 0);
  g.add(foundation);

  const walls = new THREE.Group();
  walls.position.y = baseH;
  walls.add(mesh(new THREE.BoxGeometry(w, hgt, d), wallM, 0, hgt / 2, 0));
  if (b.target >= 3) walls.add(mesh(new THREE.BoxGeometry(2.2, 1.8, 2.2), wallM, w / 2 + 0.8, 0.9, 0.4));
  const windows = [
    mesh(new THREE.BoxGeometry(0.6, 0.6, 0.1), windowGlowM, -w / 4, 1.3, d / 2 + 0.02, false),
    mesh(new THREE.BoxGeometry(0.6, 0.6, 0.1), windowGlowM, w / 4, 1.3, d / 2 + 0.02, false),
  ];
  for (const win of windows) walls.add(win);
  g.add(walls);

  const roof = new THREE.Group();
  roof.position.y = baseH + hgt;
  const roofMesh = mesh(new THREE.ConeGeometry(Math.max(w, d) * 0.75, 1.5, 4), roofM, 0, 0.75, 0);
  roofMesh.rotation.y = Math.PI / 4;
  roof.add(roofMesh);
  g.add(roof);

  const chimney = mesh(new THREE.CylinderGeometry(0.22, 0.26, 1.4, 6), mat(0x8d8d94), w / 4, baseH + hgt + 1.2, -d / 4);
  g.add(chimney);

  const scaffold = new THREE.Group();
  const postM = mat(0x8a6238), plankM = mat(0x9a6b42);
  const pad = 0.5, postH = hgt + 1.15;
  for (const sx of [-1, 1]) for (const sz of [-1, 1])
    scaffold.add(mesh(new THREE.CylinderGeometry(0.055, 0.075, postH, 5), postM, sx * (w / 2 + pad), postH / 2, sz * (d / 2 + pad)));
  for (const y of [baseH + 0.65, baseH + hgt * 0.62, baseH + hgt + 0.25]) {
    scaffold.add(mesh(new THREE.BoxGeometry(w + pad * 2, 0.07, 0.07), postM, 0, y, d / 2 + pad, false));
    scaffold.add(mesh(new THREE.BoxGeometry(w + pad * 2, 0.07, 0.07), postM, 0, y, -d / 2 - pad, false));
    scaffold.add(mesh(new THREE.BoxGeometry(0.07, 0.07, d + pad * 2), postM, w / 2 + pad, y, 0, false));
    scaffold.add(mesh(new THREE.BoxGeometry(0.07, 0.07, d + pad * 2), postM, -w / 2 - pad, y, 0, false));
  }
  scaffold.add(mesh(new THREE.BoxGeometry(w + 0.2, 0.08, 0.45), plankM, 0, baseH + 0.7, d / 2 + pad + 0.22));
  g.add(scaffold);

  const workers = [];
  const specs = [
    { x: -w / 2 - 0.7, z: d / 2 + 0.9, yaw: 0.55, coat: 0x3f9a4c, phase: 0 },
    { x: w / 2 + 0.95, z: -0.2, yaw: -1.15, coat: 0xc9573a, phase: 2.2 },
  ];
  for (const spec of specs) {
    const v = makeVillager({ coat: spec.coat, hat: 'straw', hatColor: 0xe8d27a });
    v.userData.villager.mark.visible = false;
    v.position.set(spec.x, 0, spec.z);
    v.rotation.y = spec.yaw;
    const arm = v.userData.villager.arm;
    const hammer = new THREE.Group();
    hammer.position.set(0, -0.58, 0.04);
    hammer.rotation.x = 0.45;
    hammer.add(mesh(new THREE.CylinderGeometry(0.035, 0.045, 0.55, 5), mat(0x7a5230), 0, -0.08, 0, false));
    hammer.add(mesh(new THREE.BoxGeometry(0.12, 0.2, 0.34), mat(0x9aa0a6, { metalness: 0.5, roughness: 0.4 }), 0, -0.36, 0.05, false));
    arm.add(hammer);
    g.add(v);
    workers.push({ arm, phase: spec.phase, mesh: v });
  }

  placeAt(g, houseSite().lat, houseSite().lon, 0, 0.5);
  houseBuildParts = { walls, roof, chimney, windows, scaffold, workers };
  updateHouseConstruction(Math.min(1, b.t / b.dur));
}

function updateHouseConstruction(p) {
  const q = houseBuildParts;
  if (!q) return;
  const smooth = THREE.MathUtils.smoothstep;
  const wallP = Math.max(0.02, smooth(p, 0.08, 0.58));
  q.walls.scale.y = wallP;
  q.walls.visible = p > 0.04;
  const roofP = Math.max(0.02, smooth(p, 0.56, 0.9));
  q.roof.scale.set(roofP, roofP, roofP);
  q.roof.visible = p > 0.54;
  const chimP = Math.max(0.02, smooth(p, 0.82, 0.96));
  q.chimney.scale.y = chimP;
  q.chimney.visible = p > 0.82;
  for (const win of q.windows) win.visible = p > 0.55;
  q.scaffold.visible = p < 0.95;
  for (const w of q.workers) w.mesh.visible = p < 0.98;
}

function startHouseConstruction(target, site, def) {
  if (site) Home.sites.house = { lat: site.lat, lon: site.lon };
  Home.build = { target, t: 0, dur: HOUSE_BUILD_DUR / buildSpeedMult() };
  closeBuild();
  rebuildHomestead();
  const hs = houseSite();
  burst(homeSpot(hs.lat, hs.lon, 1.0), 0xd8c7a1, 12, 1.6);
  chime(380);
  toast(`🔨 ${HOUSE_BUILD_NAMES[target] || 'Home'} under construction — watch it rise!`);
  beginConstruction(def || { name: HOUSE_BUILD_NAMES[target] || 'Home' }, hs);
  saveCheckpoint();
}

function completeHouseConstruction() {
  const b = Home.build;
  if (!b) return;
  const name = HOUSE_BUILD_NAMES[b.target] || 'Home';
  Home.house = b.target;
  Home.build = null;
  rebuildHomestead();
  const hs = houseSite();
  const c = homeSpot(hs.lat, hs.lon, 1.4);
  burst(c, 0x9df0a8, 22, 2.4);
  burst(c, 0xffd97a, 10, 1.6);
  chime(760);
  toast(`🏠 ${name} complete!`);
  if (onGainXp) onGainXp(30, c);
  finishBuildTask();
  renderBuild();
  saveCheckpoint();
}

tickers.push((t, dt) => {
  const b = Home.build;
  if (!b) return;
  b.t = Math.min(b.dur, b.t + dt);
  if (activeBuild?.house) { activeBuild.t = b.t; activeBuild.dur = b.dur; }
  const p = b.dur > 0 ? b.t / b.dur : 1;
  updateHouseConstruction(p);
  for (const w of houseBuildParts?.workers || []) {
    w.arm.rotation.x = -0.95 + Math.sin(t * 8.5 + w.phase) * 0.85;
    w.arm.rotation.z = Math.sin(t * 4.2 + w.phase) * 0.08;
  }
  b.dust = (b.dust ?? 0) - dt;
  if (b.dust <= 0) {
    b.dust = 0.55;
    const hs = houseSite();
    burst(homeSpot(hs.lat, hs.lon, 0.6 + p * 1.4), 0xd8c7a1, 3, 1.0);
  }
  if (b.t >= b.dur) completeHouseConstruction();
});

function buildBarnMesh() {
  if (!Home.barn) return;
  const t = Home.barn, broken = Home.dmg.barn;
  const g = new THREE.Group();
  const s = t >= 2 ? 1.25 : 1;
  const barnRed = mat(0xc83a34);
  const trimW = mat(0xf5efe4), roofM = checkerRoofM(0x345c58, 0x4c7c73, 6, 5);
  const w = 3.5 * s, d = 2.75 * s;
  g.add(mesh(new THREE.BoxGeometry(w + 0.3, 0.24, d + 0.3), mat(0x7c8085), 0, 0.12, 0));
  g.add(mesh(new THREE.BoxGeometry(w, 2.35, d), barnRed, 0, 1.38, 0));
  // Gambrel roof silhouette
  const gs = new THREE.Shape();
  const hw = w * 0.5 + 0.28;
  gs.moveTo(-hw, 0); gs.lineTo(hw, 0); gs.lineTo(hw * 0.62, 0.95); gs.lineTo(0, 1.52); gs.lineTo(-hw * 0.62, 0.95); gs.closePath();
  const gGeo = new THREE.ExtrudeGeometry(gs, { depth: d + 0.56, bevelEnabled: false });
  gGeo.translate(0, 0, -(d * 0.5 + 0.28));
  g.add(mesh(gGeo, roofM, 0, 2.52, 0));
  // White corner trim + X-braced double barn doors + hayloft window + cupola
  for (const sx of [-w / 2, w / 2]) for (const sz of [-d / 2, d / 2])
    g.add(mesh(new THREE.BoxGeometry(0.16, 2.38, 0.16), trimW, sx, 1.38, sz, false));
  g.add(mesh(new THREE.BoxGeometry(1.42, 1.66, 0.12), trimW, 0, 1.05, d / 2 + 0.02, false));
  g.add(mesh(new THREE.BoxGeometry(1.26, 1.54, 0.14), barnRed, 0, 1.05, d / 2 + 0.03, false));
  for (const r of [0.68, -0.68]) {
    const brace = mesh(new THREE.BoxGeometry(0.1, 1.72, 0.16), trimW, 0, 1.05, d / 2 + 0.04, false);
    brace.rotation.z = r; g.add(brace);
  }
  g.add(mesh(new THREE.BoxGeometry(0.75, 0.65, 0.14), mat(0x2e2118), 0, 3.05, d / 2 + 0.02, false)); // hayloft
  g.add(mesh(new THREE.BoxGeometry(0.76, 0.64, 0.76), trimW, 0, 4.25, 0, false)); // cupola
  const cupRoof = mesh(new THREE.ConeGeometry(0.64, 0.52, 4), roofM, 0, 4.82, 0, false);
  cupRoof.rotation.y = Math.PI / 4; g.add(cupRoof);
  // Ribbed pale-grey 10-sided farm silo beside the barn
  const siloX = w * 0.5 + 1.15, siloZ = -0.35;
  g.add(mesh(new THREE.CylinderGeometry(0.75, 0.78, 3.3, 10), mat(0xd8dce0), siloX, 1.65, siloZ));
  for (const by of [0.85, 1.75, 2.65]) {
    g.add(mesh(new THREE.CylinderGeometry(0.79, 0.79, 0.08, 10), mat(0x525a62), siloX, by, siloZ, false));
  }
  g.add(mesh(new THREE.ConeGeometry(0.84, 0.65, 10), mat(0x883834), siloX, 3.62, siloZ, false));
  if (broken) g.rotation.z = -0.1;
  const site = siteFor('barn');
  placeAt(g, site.lat, site.lon, 0, -0.3);
  addOccluder(g);
}
function buildFenceMesh() {
  if (!Home.fences) return;
  const c = latLonToVec3(HOME.lat, HOME.lon, 0).normalize();
  const up = c.clone();
  const u = V3(-up.z, 0, up.x).normalize(), v = new THREE.Vector3().crossVectors(up, u).normalize();
  const postM = mat(Home.fences >= 3 ? 0x8d8d94 : 0x9a6b42);
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2;
    const p = c.clone().addScaledVector(u, Math.cos(a) * 4.2).addScaledVector(v, Math.sin(a) * 4.2).normalize();
    const post = mesh(new THREE.CylinderGeometry(0.09, 0.11, Home.fences >= 2 ? 1.3 : 0.9, 5), postM, 0, 0, 0);
    orientOnSphere(post, p.clone().multiplyScalar(R + heightFor(p) + 0.45), 0);
    homeGroup.add(post);
    if (Home.fences >= 2 && i % 2 === 0) { // rails between posts
      const a2 = ((i + 1) / 12) * Math.PI * 2;
      const p2 = c.clone().addScaledVector(u, Math.cos(a2) * 4.2).addScaledVector(v, Math.sin(a2) * 4.2).normalize();
      const mid = p.clone().add(p2).multiplyScalar(0.5).normalize();
      const rail = mesh(new THREE.BoxGeometry(2.3, 0.12, 0.12), postM, 0, 0, 0, false);
      orientOnSphere(rail, mid.clone().multiplyScalar(R + heightFor(mid) + 0.85), -a);
      homeGroup.add(rail);
    }
  }
}
function buildMiscMeshes() {
  if (Home.well) {
    const g = new THREE.Group();
    const stoneM = furM('well-stone', 0x8a8e94, ['#6d7278', '#a3a8ae', '#7a7e84'], { pattern: 'stone', n: 90 });
    const woodM = smat(0x764f2c, { roughness: 0.88 });
    g.add(mesh(new THREE.CylinderGeometry(0.76, 0.88, 0.92, 14), stoneM, 0, 0.46, 0));
    g.add(mesh(new THREE.TorusGeometry(0.76, 0.11, 7, 16).rotateX(Math.PI / 2), stoneM, 0, 0.92, 0, false));
    g.add(mesh(new THREE.CircleGeometry(0.65, 14).rotateX(-Math.PI / 2), smat(0x1f6278, { roughness: 0.12, metalness: 0.15 }), 0, 0.85, 0, false));
    g.add(mesh(new THREE.CylinderGeometry(0.075, 0.085, 1.85, 7), woodM, -0.68, 1.32, 0));
    g.add(mesh(new THREE.CylinderGeometry(0.075, 0.085, 1.85, 7), woodM, 0.68, 1.32, 0));
    g.add(mesh(new THREE.CylinderGeometry(0.06, 0.06, 1.48, 8).rotateZ(Math.PI / 2), woodM, 0, 1.62, 0, false)); // windlass
    g.add(mesh(new THREE.CylinderGeometry(0.018, 0.018, 0.5, 5), smat(0xd4c298), 0, 1.36, 0, false)); // rope
    g.add(mesh(new THREE.CylinderGeometry(0.18, 0.14, 0.28, 9), woodM, 0, 1.12, 0, false)); // bucket
    g.add(mesh(new THREE.ConeGeometry(1.14, 0.82, 8), smat(0x526b5c, { roughness: 0.86 }), 0, 2.48, 0));
    if (Home.dmg.well) g.rotation.z = 0.12;
    const s = siteFor('well');
    placeAt(g, s.lat, s.lon, 0, 0);
  }
  if (Home.cabin) {
    const g = new THREE.Group();
    g.add(mesh(new THREE.BoxGeometry(2.4, 1.9, 2.2), mat(0x8a6238), 0, 0.95, 0));
    const roof = mesh(new THREE.ConeGeometry(2.0, 1.0, 4), mat(0x4a5d5a), 0, 2.4, 0);
    roof.rotation.y = Math.PI / 4; g.add(roof);
    if (Home.dmg.cabin) g.rotation.z = -0.1;
    const s = siteFor('cabin');
    placeAt(g, s.lat, s.lon, 0, 0.2);
    addOccluder(g);
  }
  if (Home.stall) {
    const g = new THREE.Group();
    for (const sx of [-0.9, 0.9]) for (const sz of [-0.6, 0.6])
      g.add(mesh(new THREE.CylinderGeometry(0.08, 0.08, 2.2, 5), mat(0x7a5230), sx, 1.1, sz));
    for (let k = 0; k < 4; k++)
      g.add(mesh(new THREE.BoxGeometry(0.55, 0.08, 1.5), mat(k % 2 ? 0xc93a3a : 0xf3e9dc), -0.85 + k * 0.57, 2.25, 0, false));
    g.add(mesh(new THREE.BoxGeometry(1.8, 0.5, 0.9), mat(0x9a6b42), 0, 0.5, 0));
    if (Home.dmg.stall) g.rotation.z = 0.1;
    const s = siteFor('stall');
    placeAt(g, s.lat, s.lon, 0, 1.2);
  }
  for (let i = 0; i < Home.lanterns; i++) {
    const spots = [[-2, 54.5], [-4, 59], [-5.5, 53.5]];
    const g = new THREE.Group();
    g.add(mesh(new THREE.CylinderGeometry(0.07, 0.09, 2.0, 5), mat(0x4a3320), 0, 1.0, 0));
    const lampM = new THREE.MeshStandardMaterial({ color: 0xffe9a3, emissive: 0xffb35a, emissiveIntensity: 1.6, flatShading: true });
    g.add(mesh(new THREE.OctahedronGeometry(0.24, 0), lampM, 0, 2.15, 0, false));
    const li = new THREE.PointLight(0xffc93d, 6, 9);
    li.position.set(0, 2.3, 0); g.add(li);
    nightLights.push({ l: li, base: 6, home: true });
    placeAt(g, spots[i][0], spots[i][1], 0, 0);
  }
  if (Home.dog) {
    const g = new THREE.Group();
    g.add(mesh(new THREE.BoxGeometry(1.1, 0.8, 0.9), mat(0x8a6238), 0, 0.4, 0));
    g.add(mesh(new THREE.BoxGeometry(0.5, 0.5, 0.7), mat(0x8a6238), 0, 0.9, 0.5));
    placeAt(g, -5.5, 57.5, 0, 0.8);
  }
  // --- technology buildings ---
  if (Home.workshop) {
    const g = new THREE.Group();
    g.add(mesh(new THREE.BoxGeometry(2.6, 1.8, 2.2), mat(0x8a6238), 0, 0.9, 0));
    const roof = mesh(new THREE.ConeGeometry(2.0, 1.0, 4), mat(0x4a5d5a), 0, 2.2, 0);
    roof.rotation.y = Math.PI / 4; g.add(roof);
    g.add(mesh(new THREE.BoxGeometry(0.8, 1.2, 0.1), mat(0x4a3320), 0, 0.6, 1.12, false)); // door
    g.add(mesh(new THREE.BoxGeometry(2.2, 0.12, 0.6), mat(0x9a6b42), 0, 0.75, 1.3, false)); // bench
    g.add(mesh(new THREE.BoxGeometry(0.1, 0.5, 0.1), mat(0x7a5230), 0.8, 0.4, 1.3, false));
    g.add(mesh(new THREE.BoxGeometry(0.1, 0.5, 0.1), mat(0x7a5230), -0.8, 0.4, 1.3, false));
    g.add(mesh(new THREE.BoxGeometry(0.5, 0.08, 0.08), mat(0x9aa0a6), 0.6, 1.0, 1.3, false)); // tools
    g.add(mesh(new THREE.CylinderGeometry(0.12, 0.12, 1.4, 6), mat(0x8d8d94), -0.9, 2.5, -0.6)); // chimney
    const s = siteFor('workshop');
    placeAt(g, s.lat, s.lon, 0, 0.4);
    addOccluder(g);
  }
  if (Home.windmill) {
    const g = new THREE.Group();
    const plasterM = furM('wm-plaster', 0xf3e5ca, ['#e2d1b2', '#fff4df'], { pattern: 'stone', n: 80 });
    const timberM = smat(0x634022, { roughness: 0.88 });
    const sailClothM = smat(0xefe4c8, { side: THREE.DoubleSide, roughness: 0.86 });
    g.add(mesh(new THREE.CylinderGeometry(1.22, 1.36, 0.45, 14), smat(0x7e8388), 0, 0.22, 0));
    g.add(mesh(new THREE.CylinderGeometry(0.84, 1.22, 3.7, 14), plasterM, 0, 2.1, 0));
    g.add(mesh(new THREE.BoxGeometry(0.76, 1.25, 0.16), timberM, 0, 0.85, 1.15, false));
    g.add(mesh(new THREE.ConeGeometry(1.22, 1.12, 14), smat(0x4b635a, { roughness: 0.85 }), 0, 4.42, 0));
    const hub = new THREE.Group(); hub.position.set(0, 3.72, 1.05); g.add(hub);
    hub.add(mesh(new THREE.CylinderGeometry(0.2, 0.2, 0.34, 10).rotateX(Math.PI / 2), timberM, 0, 0, 0, false));
    for (let i = 0; i < 4; i++) {
      const arm = new THREE.Group();
      arm.rotation.z = i * Math.PI / 2;
      arm.add(mesh(new THREE.BoxGeometry(0.11, 2.75, 0.08), timberM, 0, 1.42, 0, false)); // spar
      arm.add(mesh(new THREE.BoxGeometry(0.68, 2.05, 0.03), sailClothM, 0.34, 1.65, 0.03, false)); // canvas sail
      for (let r = 0; r < 5; r++)
        arm.add(mesh(new THREE.BoxGeometry(0.7, 0.045, 0.055), timberM, 0.34, 0.72 + r * 0.45, 0.03, false)); // lattice bars
      hub.add(arm);
    }
    const s = siteFor('windmill');
    placeAt(g, s.lat, s.lon, 0, 0.2);
    addOccluder(g);
    tickers.push((t) => { if (g.parent) hub.rotation.z = t * 0.8; });
  }
  if (Home.sawmill) {
    const g = new THREE.Group();
    g.add(mesh(new THREE.BoxGeometry(2.4, 0.25, 1.8), mat(0x7a5230), 0, 0.12, 0));
    for (const sx of [-1, 1]) g.add(mesh(new THREE.CylinderGeometry(0.12, 0.12, 1.6, 5), mat(0x5a3e2b), sx, 0.9, -0.7));
    g.add(mesh(new THREE.BoxGeometry(2.4, 0.15, 1.8), mat(0x4a5d5a), 0, 1.8, 0));
    for (let i = 0; i < 4; i++) { const log = mesh(new THREE.CylinderGeometry(0.18, 0.18, 1.2, 7), mat(0x8a6238), 0, 0.4, 0); log.rotation.z = Math.PI / 2; log.position.set(-0.6 + i * 0.4, 0.35 + (i % 2) * 0.25, 0); g.add(log); }
    const saw = mesh(new THREE.CylinderGeometry(0.45, 0.45, 0.05, 12), mat(0x9aa0a6, { metalness: 0.5 }), 0.7, 0.9, 0.2, false);
    saw.rotation.x = Math.PI / 2; g.add(saw);
    const s = siteFor('sawmill');
    placeAt(g, s.lat, s.lon, 0.1, 0.3);
    addOccluder(g);
    tickers.push((t) => { if (g.parent) saw.rotation.z = t * 3; });
  }
  if (Home.mill) {
    const g = new THREE.Group();
    g.add(mesh(new THREE.CylinderGeometry(1.0, 1.2, 2.8, 10), mat(0xe8d9a8), 0, 1.4, 0));
    g.add(mesh(new THREE.ConeGeometry(1.3, 0.8, 10), mat(0x4a5d5a), 0, 3.0, 0));
    const wheel = mesh(new THREE.TorusGeometry(0.8, 0.08, 5, 16), mat(0x7a5230), 0, 1.1, 1.2, false);
    g.add(wheel);
    const s = siteFor('mill');
    placeAt(g, s.lat, s.lon, 0, 0.6);
    addOccluder(g);
    tickers.push((t) => { if (g.parent) wheel.rotation.z = t * 1.2; });
  }
  if (Home.pump) {
    const g = new THREE.Group();
    g.add(mesh(new THREE.CylinderGeometry(0.5, 0.6, 0.8, 8), mat(0x8d8d94), 0, 0.4, 0));
    g.add(mesh(new THREE.CylinderGeometry(0.12, 0.12, 2.2, 6), mat(0x5a3e2b), 0, 1.1, 0));
    g.add(mesh(new THREE.TorusGeometry(0.4, 0.06, 5, 12), mat(0x7a5230), 0, 2.1, 0.2, false));
    g.add(mesh(new THREE.CylinderGeometry(0.08, 0.08, 2.6, 5), mat(0x8d8d94), 0.6, 1.3, 0, false));
    const s = siteFor('pump');
    placeAt(g, s.lat, s.lon, 0, 0.2);
  }
  if (Home.gunsmith) {
    const g = new THREE.Group();
    g.add(mesh(new THREE.BoxGeometry(2.0, 1.5, 1.8), mat(0x4a4038), 0, 0.75, 0));
    g.add(mesh(new THREE.ConeGeometry(1.6, 0.8, 4), mat(0x2a2320), 0, 1.8, 0));
    g.add(mesh(new THREE.CylinderGeometry(0.5, 0.6, 0.5, 8), mat(0x2a2320), 0.9, 0.25, 1.0, false)); // barrel
    g.add(mesh(new THREE.BoxGeometry(0.7, 0.35, 0.5), mat(0x5d5d66), -0.6, 0.5, 1.0)); // anvil
    const s = siteFor('gunsmith');
    placeAt(g, s.lat, s.lon, 0, -0.4);
    addOccluder(g);
  }
  if (Home.telegraph) {
    const g = new THREE.Group();
    g.userData.prop = 'telegraph';
    g.add(mesh(new THREE.CylinderGeometry(0.07, 0.09, 3.4, 6), mat(0x6b4a2f), 0, 1.7, 0));
    g.add(mesh(new THREE.BoxGeometry(1.2, 0.08, 0.08), mat(0x8a6238), 0, 3.0, 0));
    g.add(mesh(new THREE.BoxGeometry(1.0, 0.06, 0.06), mat(0x8a6238), 0, 2.75, 0));
    g.add(mesh(new THREE.BoxGeometry(0.18, 0.24, 0.12), mat(0x4a5d5a), 0.35, 2.2, 0.05, false)); // key box
    for (const sx of [-1, 1]) g.add(mesh(new THREE.CylinderGeometry(0.02, 0.02, 0.16, 4), mat(0xd9f2ff, { emissive: 0x9fdcff, emissiveIntensity: 0.8 }), sx * 0.4, 3.08, 0, false));
    placeAt(g, 6.5, 56.5, 0, 0);
    addOccluder(g);
  }
  if (Home.radio) {
    const g = new THREE.Group();
    g.userData.prop = 'radio';
    g.add(mesh(new THREE.BoxGeometry(0.8, 0.6, 0.5), mat(0x4a4038), 0, 0.95, 0));
    g.add(mesh(new THREE.CylinderGeometry(0.02, 0.02, 2.8, 4), mat(0x8e9aa3, { metalness: 0.6 }), 0, 2.4, 0));
    for (let i = 0; i < 3; i++) g.add(mesh(new THREE.TorusGeometry(0.3 + i * 0.22, 0.015, 4, 12), mat(0x9aa0a6), 0, 2.4, 0, false));
    g.add(mesh(new THREE.SphereGeometry(0.05, 5, 4), mat(0xffe596, { emissive: 0xffb03a, emissiveIntensity: 1.2 }), 0.3, 1.15, 0.26, false));
    placeAt(g, 6.5, 59.2, 0, 0.3);
    addOccluder(g);
  }
  if (Home.lightningRod) {
    const g = new THREE.Group();
    g.userData.prop = 'lightningRod';
    g.add(mesh(new THREE.CylinderGeometry(0.05, 0.07, 3.6, 6), mat(0x8e9aa3, { metalness: 0.7 }), 0, 1.8, 0));
    g.add(mesh(new THREE.ConeGeometry(0.12, 0.4, 6), mat(0xd9b34a, { metalness: 0.8 }), 0, 3.75, 0));
    g.add(mesh(new THREE.CylinderGeometry(0.02, 0.02, 0.5, 4), mat(0x5a5a66), 0.12, 3.3, 0, false));
    placeAt(g, -3.8, 57.5, 0, 0);
    addOccluder(g);
  }
  if (Home.sandbags) {
    const g = new THREE.Group();
    g.userData.prop = 'sandbags';
    for (let i = 0; i < 5; i++) {
      const bag = mesh(new THREE.SphereGeometry(0.26, 7, 5), mat(0x9a8a62), (i % 2) * 0.34 - 0.17, 0.18 + Math.floor(i / 2) * 0.3, 0, false);
      bag.scale.set(1.3, 0.7, 0.8);
      g.add(bag);
    }
    placeAt(g, -4.6, 52.5, 0, 0.15);
  }
  if (Home.hailNetting) {
    const g = new THREE.Group();
    g.userData.prop = 'hailNetting';
    for (const sx of [-1, 1]) g.add(mesh(new THREE.CylinderGeometry(0.04, 0.04, 1.6, 4), mat(0x7a5230), sx * 1.5, 0.8, 0));
    g.add(mesh(new THREE.PlaneGeometry(3.1, 2.2).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: 0xd9f2ff, transparent: true, opacity: 0.22, side: THREE.DoubleSide, depthWrite: false }), 0, 1.55, 0, false));
    placeAt(g, -5.5, 57, 0, 0.1);
  }
  if (Home.scarecrow) {
    const g = new THREE.Group();
    g.userData.prop = 'scarecrow';
    g.add(mesh(new THREE.CylinderGeometry(0.06, 0.08, 1.9, 5), mat(0x6b4a2f), 0, 0.95, 0));
    g.add(mesh(new THREE.BoxGeometry(1.3, 0.08, 0.08), mat(0x6b4a2f), 0, 1.45, 0));
    g.add(mesh(new THREE.BoxGeometry(0.42, 0.55, 0.22), mat(0xa6472f), 0, 1.2, 0, false));
    g.add(mesh(new THREE.SphereGeometry(0.19, 8, 6), mat(0xd9c48a), 0, 1.7, 0, false));
    g.add(mesh(new THREE.ConeGeometry(0.3, 0.24, 8), mat(0x8a6b3a), 0, 1.86, 0, false));
    placeAt(g, 4.2, 60.5, 0, 0.2);
    addOccluder(g);
  }
  if (Home.campfire) {
    const g = new THREE.Group();
    for (let i = 0; i < 6; i++)
      g.add(mesh(new THREE.DodecahedronGeometry(0.2, 0), mat(0x8d8d94), Math.cos(i) * 0.8, 0.12, Math.sin(i) * 0.8));
    for (let i = 0; i < 3; i++) {
      const log = mesh(new THREE.CylinderGeometry(0.12, 0.12, 1.2, 5), mat(0x7a5230), 0, 0.25, 0);
      log.rotation.z = Math.PI / 2; log.rotation.y = (i / 3) * Math.PI; g.add(log);
    }
    const fl = mesh(new THREE.ConeGeometry(0.4, 0.9, 6), new THREE.MeshStandardMaterial({ color: 0xff8c2e, emissive: 0xff5a00, emissiveIntensity: 1.4, flatShading: true }), 0, 0.7, 0, false);
    g.add(fl);
    const li = new THREE.PointLight(0xff9a3d, 8, 12);
    li.position.set(0, 1.4, 0); g.add(li);
    nightLights.push({ l: li, base: 8, home: true });
    g.userData.flame = fl;
    tickers.push((t) => { const s = 1 + Math.sin(t * 9) * 0.12; fl.scale.set(s, 1 + Math.sin(t * 11) * 0.18, s); });
    placeAt(g, -3, 58, 0, 0);
    homeFirePos = homeSpot(-3, 58, 1);
  }
}
function dockSiteData() {
  const s = siteFor('dock');
  const n = latLonToVec3(s.lat, s.lon, 0).normalize();
  const fwd = shoreWaterDir(n);
  return { s, n, fwd };
}
function buildDockMesh() {
  if (!Home.dock) return;
  const d = dockSiteData();
  if (!d.fwd) return;
  const up = d.n, fwd = d.fwd;
  const right = new THREE.Vector3().crossVectors(up, fwd).normalize();
  const g = new THREE.Group();
  const wood = mat(0x9a6b42), dark = mat(0x6e4e2c), rope = mat(0xd9c9a8);
  for (let i = 0; i < 7; i++) g.add(mesh(new THREE.BoxGeometry(1.9, 0.1, 0.72), i % 2 ? wood : dark, 0, 0.32, -0.5 + i * 0.72, false));
  for (const sx of [-0.82, 0.82]) for (const z of [0, 2.1, 4.2]) {
    const post = mesh(new THREE.CylinderGeometry(0.07, 0.09, 1.55, 6), dark, sx, -0.35, z, false);
    g.add(post);
    g.add(mesh(new THREE.TorusGeometry(0.12, 0.025, 4, 8).rotateX(Math.PI / 2), rope, sx, 0.23, z, false));
  }
  g.add(mesh(new THREE.BoxGeometry(1.95, 0.09, 0.12), wood, 0, 0.4, 4.1, false));
  const lampM = new THREE.MeshStandardMaterial({ color: 0xffe9a3, emissive: 0xffb35a, emissiveIntensity: 1.2, flatShading: true });
  g.add(mesh(new THREE.CylinderGeometry(0.035, 0.045, 0.75, 5), dark, 0.82, 0.75, 4.35, false));
  g.add(mesh(new THREE.OctahedronGeometry(0.15, 0), lampM, 0.82, 1.18, 4.35, false));
  g.add(mesh(new THREE.BoxGeometry(0.7, 0.45, 0.5), wood, -0.55, 0.62, 3.5, false)); // tackle crate
  g.position.copy(d.n.clone().multiplyScalar(R + heightFor(d.n) + 0.02));
  g.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(right, up, fwd));
  homeGroup.add(g);
}
function makeRaft() {
  const g = new THREE.Group();
  const wood = mat(0x9a6b42), dark = mat(0x6e4e2c), rope = mat(0xd9c9a8);
  for (let i = 0; i < 5; i++) {
    const log = mesh(new THREE.CylinderGeometry(0.15, 0.17, 2.8, 8), i % 2 ? wood : dark, -0.62 + i * 0.31, 0.13, 0, false);
    log.rotation.x = Math.PI / 2;
    g.add(log);
    g.add(mesh(new THREE.TorusGeometry(0.18, 0.022, 4, 8).rotateX(Math.PI / 2), rope, -0.62 + i * 0.31, 0.2, -1.0, false));
    g.add(mesh(new THREE.TorusGeometry(0.18, 0.022, 4, 8).rotateX(Math.PI / 2), rope, -0.62 + i * 0.31, 0.2, 1.0, false));
  }
  for (let i = 0; i < 3; i++) g.add(mesh(new THREE.BoxGeometry(1.75, 0.09, 0.16), wood, 0, 0.28, -0.85 + i * 0.85, false));
  g.add(mesh(new THREE.CylinderGeometry(0.045, 0.06, 1.5, 6), dark, 0, 0.95, -0.85, false));
  const flag = mesh(new THREE.BoxGeometry(0.5, 0.24, 0.02), mat(0xe0654a, { side: THREE.DoubleSide }), 0.25, 1.55, -0.85, false);
  g.add(flag);
  g.add(mesh(new THREE.BoxGeometry(0.55, 0.42, 0.45), wood, 0.48, 0.5, 0.9, false)); // fish crate
  const paddle = mesh(new THREE.CylinderGeometry(0.035, 0.045, 1.5, 5), wood, -0.58, 0.35, 0.55, false);
  paddle.rotation.x = 0.35; g.add(paddle);
  const rig = new THREE.Group(); rig.visible = false; g.add(rig);
  const rodBase = V3(0.45, 0.3, 0.75), rodTip = V3(1.15, 1.7, 0.35);
  const rod = mesh(new THREE.CylinderGeometry(0.022, 0.04, 1.65, 5), wood);
  rod.position.copy(rodBase).lerp(rodTip, 0.5);
  rod.quaternion.setFromUnitVectors(UP, rodTip.clone().sub(rodBase).normalize());
  rig.add(rod);
  const bobberHome = V3(1.4, 0.1, 2.15);
  const bobber = new THREE.Group(); bobber.position.copy(bobberHome); rig.add(bobber);
  bobber.add(mesh(new THREE.SphereGeometry(0.1, 7, 6), mat(0xe04a3a), 0, 0, 0, false));
  const line = mesh(new THREE.CylinderGeometry(0.008, 0.008, 1, 4), mat(0xffffff, { transparent: true, opacity: 0.8 }), 0, 0, 0, false);
  rig.add(line);
  g.userData = { rig, bobber, bobberHome, rodTip, line, flag };
  return g;
}
function ensureDockInteract() {
  if (!Home.dock) {
    if (dockInteract) {
      const ix = interactables.indexOf(dockInteract);
      if (ix >= 0) interactables.splice(ix, 1);
      dockInteract = null;
    }
    return;
  }
  const d = dockSiteData();
  const pos = homeSpot(d.s.lat, d.s.lon, 1.15);
  if (!dockInteract) {
    dockInteract = {
      id: 'home-dock', pos, radius: 6.0, kind: '⚓ DOCK',
      label: () => {
        if (inBoat && craftMode === 'dock') return fishStage === 1 ? 'Reel in the line' : nearestLand(boatN) ? 'Step ashore' : 'Cast a line';
        if (inBoat) return 'Already aboard the sea skiff';
        if (!Home.raft && !Home.boat) return 'Build a raft at the board (H)';
        return `Board the ${Home.boat ? 'boat' : 'raft'}`;
      },
      onUse: () => dockUse(),
    };
    addInteract(dockInteract);
    dockInteract = interactables[interactables.length - 1];
  } else {
    dockInteract.pos.copy(pos);
  }
}
function dockUse() {
  if (playerDead) return;
  if (inBoat) {
    if (craftMode === 'dock') return boatUse('dock');
    return toast('⛵ You are already aboard the sea skiff.');
  }
  if (!Home.raft && !Home.boat) {
    toast('⚓ Build a raft first — open the homestead board (H).');
    openBuild();
    return;
  }
  boardBoat('dock');
}
function rebuildDockCraft() {
  if (dockCraftG) {
    scene.remove(dockCraftG);
    disposeTree(dockCraftG);
    dockCraftG = null;
  }
  dockCraftKind = null;
  dockMoorN = null;
  dockMoorHeading = null;
  if (!Home.dock) { ensureDockInteract(); return; }
  const d = dockSiteData();
  if (!d.fwd) { ensureDockInteract(); return; }
  const right = new THREE.Vector3().crossVectors(d.n, d.fwd).normalize();
  let moorN = null;
  for (const side of [1, -1]) {
    for (const dist of [3.9, 5.6, 7.2]) {
      const candidate = d.n.clone().addScaledVector(d.fwd, dist / R).addScaledVector(right, side * 2.25 / R).normalize();
      if (heightFor(candidate) < 0.12) { moorN = candidate; break; }
    }
    if (moorN) break;
  }
  if (!moorN) { ensureDockInteract(); return; }
  dockMoorN = moorN;
  dockMoorHeading = d.fwd.clone();
  if (!Home.raft && !Home.boat) { ensureDockInteract(); return; }
  dockCraftKind = Home.boat ? 'boat' : 'raft';
  dockCraftG = Home.boat ? makeSkiff() : makeRaft();
  dockCraftG.name = 'dock-' + dockCraftKind;
  if (Home.boat) dockCraftG.scale.setScalar(0.92);
  dockCraftG.position.copy(moorN.clone().multiplyScalar(R + 0.02));
  faceAlong(dockCraftG, dockCraftG.position, dockMoorHeading);
  scene.add(dockCraftG);
  ensureDockInteract();
}
function rebuildHomestead() {
  // drop homestead lights registered by the previous build (meshes are rebuilt below)
  for (let i = nightLights.length - 1; i >= 0; i--) if (nightLights[i].home) nightLights.splice(i, 1);
  Home.chimneyG = null;
  houseBuildParts = null;
  while (homeGroup.children.length) homeGroup.remove(homeGroup.children[0]);
  for (let i = plotMesh.length; i < 6; i++) plotMesh.push(null);
  buildHouseMesh();
  buildBarnMesh();
  buildFenceMesh();
  buildMiscMeshes();
  buildDockMesh();
  for (let i = 0; i < 6; i++) {
    if (Home.plots[i].bought) { const s = siteFor('plot' + i); buildPlotMesh(i, s.lat, s.lon); }
    else plotMesh[i] = null;
  }
  rebuildDockCraft();
  syncHomeInteractPositions();
  renderStats();
}

// --- homestead interactions (registered once; meshes rebuild around them) ---
function beds() { return [1, 2, 3, 4, 6][Home.house] ?? 1; }
function residents() { return 1 + (Life.spouse ? 1 : 0) + Life.kids.length; }
addInteract({
  id: 'home-workshop', pos: homeSpot(2.6, 55, 1), kind: '🔧 WORKSHOP',
  label: () => (Home.workshop ? 'Research & craft (K)' : 'Workshop — build it (H)'),
  onUse: () => openWorkshop(),
});
addInteract({
  id: 'home-bounty', pos: homeSpot(0, 59.5, 1), kind: '🎯 BOUNTY BOARD',
  label: () => `Bounties (B) · ${Threats.robbersDrivenOff} robbers driven off`,
  onUse: () => openBounty(),
});
addInteract({
  id: 'home-bed', pos: homeSpot(-2, 56, 1.2), kind: '🛏️ REST',
  label: () => (shelterBuilt() ? 'Sleep until dawn' : 'Pitch a tent first (H)'),
  onUse: () => (shelterBuilt() ? sleepUntilMorning() : openBuild()),
});
addInteract({
  id: 'home-fire', pos: homeSpot(-3, 58, 1), kind: '🔥 CAMPFIRE',
  label: () => (Home.campfire ? 'Cook a meal (2 produce)' : 'Light a campfire first (H)'),
  onUse: () => (Home.campfire ? cookMeal() : openBuild()),
});

addInteract({
  id: 'home-well', pos: homeSpot(-1.5, 54, 1), kind: '🪣 WELL',
  label: () => (Home.well ? 'Cool drink (+5⚡)' : (wellUnlocked() ? 'Dig a well (see board)' : 'Water well — after your first night')),
  onUse: () => {
    if (!wellUnlocked()) return toast('💧 Survive your first night, then the well can be dug.');
    if (!Home.well) return openBuild();
    if (Home.dmg.well) return toast('🪣 The well is choked with storm debris — repair it (H).');
    if (meters.energy > 95) return toast('💧 Not thirsty.');
    meters.energy = Math.min(100, meters.energy + 5);
    chime(560); toast('💧 Cool well water. (+5⚡)'); renderStats();
  },
});
for (let pi = 0; pi < 6; pi++) {
  const i = pi;
  addInteract({
    id: 'plot' + i, pos: homeSpot(-4.5, 53.5 + i, 0.9), kind: '🌱 PLOT', radius: 3.0,
    label: () => plotLabel(i), onUse: () => plotCycle(i),
  });
}
addInteract({
  id: 'home-barn', pos: homeSpot(-5, 55, 1.5), kind: '🐄 BARN',
  label: () => (Home.barn
    ? `Herd: ${animals.length} animals — ${animals.filter((a) => a.fed).length}/${animals.length} fed · buy more (H)`
    : 'Raise a barn (see board)'),
  onUse: () => { if (!Home.barn || !animals.length) return openBuild(); feedAnimals(); },
});
addInteract({
  id: 'home-stall', pos: homeSpot(-2.5, 59.5, 1.2), kind: '🏪 STALL',
  label: () => (Home.stall ? 'Surplus auto-sells at dawn' : 'Build a stall (see board)'),
  onUse: () => (Home.stall ? toast('🏪 Anything above 8🍎 sells itself overnight (2🍎→1🪙).') : openBuild()),
});
addInteract({
  id: 'home-door', pos: homeSpot(-2, 56, 1.6), kind: '🏠 HOME',
  label: () => (tornadoEnt ? '🌪️ TAKE SHELTER!' : 'Family & upgrades'),
  onUse: () => {
    if (tornadoEnt) {
      if (Home.house < 1) return toast('🌪️ A tent won’t save you — run clear of the funnel!');
      Life.sheltered = true;
      if (Home.house >= 3 && !Home.dmg.house) { toast('🌪️ You hunker down in the cellar. Safe.'); chime(600); }
      else { toast('🌪️ You brace inside. (A cellar would be safer!)'); chime(400); }
      return;
    }
    openBuild();
  },
});
addInteract({
  id: 'home-storage', pos: homeSpot(-2.8, 57.5, 1.2), kind: '🎒 STORAGE',
  label: () => (shelterBuilt() ? `Shelter storage (${storageUsed()}/${storageCap()})` : 'Pitch a tent first (H)'),
  onUse: () => (shelterBuilt() ? openStorage() : toast('⛺ Pitch a tent (or build a hut) to store goods at home.')),
});
function syncHomeInteractPositions() {
  const move = (id, key, h) => {
    const it = interactables.find((x) => x.id === id);
    if (!it) return;
    const s = siteFor(key);
    it.pos.copy(homeSpot(s.lat, s.lon, h));
  };
  move('home-door', 'house', 1.6);
  move('home-bed', 'house', 1.2);
  move('home-storage', 'house', 1.2);
  for (const k of ['well', 'barn', 'stall', 'workshop']) move('home-' + k, k, k === 'barn' ? 1.5 : 1);
  for (let i = 0; i < 6; i++) move('plot' + i, 'plot' + i, 0.9);
}
function feedAnimals() {
  if (playerDead) return;
  if (!animals.length) return toast('🥣 Empty barn — buy hens, sheep or cows on the build board (H).');
  const need = Math.ceil(animals.length / 2);
  if ((inv.food || 0) < need) return toast(`🥣 Need ${need}🍎 scraps to feed ${animals.length} animals.`);
  inv.food -= need;
  for (const a of animals) { a.fed = true; a.sick = false; }
  const bs = barnSite();
  burst(homeSpot(bs.lat, bs.lon, 1), 0xe8c96a, 10, 1.4);
  chime(600); toast('🥣 Animals fed! Expect produce at dawn.');
  renderStats();
}
function plotLabel(i) {
  const bought = Home.plots[i].bought;
  if (!bought) return 'Empty soil — buy this plot (H)';
  const p = Home.plots[i];
  if (p.crop && p.growth >= 3) return 'Ripe! Harvest (E)';
  if (p.crop && !p.water) return Home.well ? 'Thirsty — water (E)' : 'Thirsty — haul water (E, 5⚡)';
  if (!p.crop) return 'Sow seeds — 1🍎 (E)';
  return 'Growing… watered ✓';
}
function plotCycle(i) {
  if (playerDead) return;
  if (!Home.plots[i].bought) return openBuild();
  const p = Home.plots[i];
  if (p.crop && p.growth >= 3) {
    const yieldN = harvestYield();
    const room = Math.max(0, packCap() - packSize());
    const gotN = Math.min(yieldN, room);
    const overN = yieldN - gotN;
    const firstHarvest = !byId('harvest').done;
    p.crop = false; p.growth = 0; p.water = false;
    for (let n = 0; n < gotN; n++) addItem('food', 1);
    Life.stats.harvests++;
    startChop(null, 'pick');
    const plotPos = plotMesh[i] ? plotMesh[i].g.position.clone() : homeSpot(siteFor('plot' + i).lat, siteFor('plot' + i).lon, 1);
    if (overN > 0) dropCrate('food', overN, plotPos);
    for (let n = 0; n < yieldN; n++) {
      flyPickup(plotPos.clone().add(V3(rand(-0.45, 0.45), 0.55 + n * 0.12, rand(-0.45, 0.45))), 'crop', 0xe07b2a);
    }
    if (onPopup) onPopup(plotPos.clone().add(V3(0, 0.9, 0)), `+${yieldN} 🍎`, '#ffe596');
    burst(plotPos, 0x8fd06a, 12, 1.6);
    chime(600); toast(`🌾 Harvest! (+${gotN}🍎${overN ? `, ${overN} crated📦` : ''})${farmingTier() >= 2 ? ` · ${['hoe', 'plough', 'seed drill', 'thresher'][farmingTier()]}` : ''}`);
    if (onGainXp) onGainXp(12, plotPos);
    if (firstHarvest) { byId('harvest').stage = 3; completeWonder('harvest'); }
  } else if (p.crop && !p.water) {
    const noWell = !Home.well || Home.dmg.well;
    if (noWell && meters.energy < 3) return toast('😮‍💨 Too tired to haul water from the pond.');
    if (noWell) meters.energy = Math.max(0, meters.energy - 3);
    p.water = true;
    chime(500); toast('💧 Watered.');
  } else if (!p.crop) {
    if ((inv.food || 0) < 1) return toast('🌱 Need 1🍎 as seed to plant.');
    inv.food--; p.crop = true; p.growth = 0; p.water = false;
    chime(520); toast('🌱 Planted! Water it (E).');
  } else toast('💧 Already watered — see you at dawn.');
  updatePlotMesh(i);
  renderStats();
}
function autoWaterCount() {
  let n = 0;
  if (Life.spouse) n += 2;
  for (const k of Life.kids) n += k.stage === 2 ? 2 : (k.stage >= 3 ? 4 : 0);
  for (const w of Life.workers) n += 4;
  return n;
}
function overnightCrops() {
  const winter = seasonNow() === 3;
  const fast = (Life.bless?.harvest ? 2 : 1) + (hasTech('plough') ? 1 : 0) + (farmingTier() >= 2 ? 1 : 0) + (Research.farmBonus > 1 ? 1 : 0) + heroPerk().growth;
  let auto = autoWaterCount();
  if (Home.irrigation) auto += 6;
  for (const p of Home.plots) { if (p.bought && p.crop && !p.water && auto > 0) { p.water = true; auto--; } }
  for (const p of Home.plots) {
    if (!p.bought || !p.crop) continue;
    if (winter && !Life.bless?.flame && !Home.greenhouse) { p.water = false; continue; } // dormant unless greenhouse
    if (Life.drought && !(Home.well && !Home.dmg.well) && !Life.bless?.oasis && !Home.irrigation) { p.water = false; continue; }
    if (Life.flood && !Home.pump && !Home.irrigation && !Home.sandbags && !Home.fences) { p.crop = false; p.growth = 0; p.water = false; continue; }
    if (p.water) p.growth = Math.min(3, p.growth + fast);
    p.water = false;
  }
  refreshPlotMeshes();
}
function overnightTech() {
  if (Home.sawmill && !Home.dmg.sawmill) { inv.wood += 2; }
  if (Home.mill && !Home.dmg.mill) { inv.food += 2; }
  if (Home.pump) { Home.dmg.well = false; Life.flood = false; }
  if (Home.gunsmith && !Home.dmg.gunsmith) Ammo.bullets += 1;
  if (hasTech('fish-trap')) inv.fish = (inv.fish || 0) + 1;
  if ((Threats.kind || 0) >= 5) inv.food = (inv.food || 0) + 1; // neighbours share with the kind
  if (Home.telegraph) grantInsight(1, 'Telegraph dispatch');
  if (Home.radio) meters.morale = Math.min(100, (meters.morale || 70) + 4);
}
function overnightStall() {
  if (!Home.stall || Home.dmg.stall) return;
  let sold = 0;
  while (inv.food > 8 && sold < 3) { inv.food -= 2; inv.gold++; sold++; Life.stats.goldEarned++; }
}
// chimney smoke (one ticker for the whole homestead)
let smokeT = 0;
tickers.push((t, dt) => {
  if (Home.house < 2 || !Home.chimneyG || isNight()) { smokeT = 0.2; return; }
  smokeT -= dt;
  if (smokeT <= 0) {
    smokeT = 0.5;
    burst(Home.chimneyG.localToWorld(Home.chimneyG.userData.chimney.clone()), 0x9aa0a6, 2, 0.7);
  }
});
// --- build menu ---
let buildOpen = false;
function houseReq(target, missingWhy) {
  if (Home.house >= target) return { ok: false, why: 'Built ✓' };
  if (Home.build) return { ok: false, why: 'Construction in progress…' };
  if (Home.house === target - 1) return { ok: true };
  return { ok: false, why: missingWhy };
}
function wellUnlocked() { return !!Home.well || Life.nights >= 1; }
function shelterBuilt() { return !!Home.tent || Home.house >= 1; }
const BUILD_DEFS = [
  { id: 'campfire', name: 'Campfire', cost: { wood: 1 }, blurb: 'Warmth and cooking for the first night.', req: () => (!Home.campfire ? { ok: true } : { ok: false, why: 'Lit ✓' }), apply: () => { Home.campfire = true; } },
  { id: 'tent', name: 'Tent', cost: { wood: 2 }, blurb: 'A dry place to sleep through the first night.', req: () => (!Home.tent && Home.house === 0 ? { ok: true } : { ok: false, why: Home.house > 0 ? 'Replaced by your house' : 'Pitched ✓' }), apply: () => { Home.tent = true; } },
  { id: 'hut', name: 'Mud Hut', cost: { wood: 3 }, blurb: 'First real roof. Better sleep.', houseTier: 1, req: () => (Home.house === 0 && !Home.tent ? { ok: false, why: 'Pitch a tent first' } : houseReq(1, '')) },
  { id: 'dock', name: 'Dock', cost: { wood: 8, stone: 3 }, blurb: 'A shore landing for a raft. Click a shoreline site.', shoreOnly: true, req: () => (!Home.dock ? { ok: true } : { ok: false, why: 'Built ✓' }), apply: () => { Home.dock = true; } },
  { id: 'raft', name: 'Raft', cost: { wood: 8 }, blurb: 'A simple raft moored at your dock. Fish the coastal grounds.', req: () => (!Home.dock ? { ok: false, why: 'Build a dock first' } : Home.raft || Home.boat ? { ok: false, why: 'Moored ✓' } : { ok: true }), apply: () => { Home.raft = true; } },
  { id: 'boat', name: 'Boat', cost: { wood: 10, wool: 2, gold: 4 }, blurb: 'Upgrade the raft to a swift boat with a sail.', req: () => (!Home.raft ? { ok: false, why: 'Build a raft first' } : Home.boat ? { ok: false, why: 'Upgraded ✓' } : !hasTech('boatbuilding') ? { ok: false, why: 'Research Boatbuilding first' } : { ok: true }), apply: () => { Home.boat = true; } },
  { id: 'house1', name: 'Farmhouse', cost: { wood: 8, stone: 4 }, blurb: '3 beds, cooking corner. Marriage-ready.', houseTier: 2, req: () => houseReq(2, 'Needs hut first') },
  { id: 'house2', name: 'Big Farmhouse + cellar', cost: { wood: 10, stone: 8, gold: 10 }, blurb: '4 beds. Cellar keeps food, shelters tornadoes.', houseTier: 3, req: () => houseReq(3, 'Needs farmhouse first') },
  { id: 'house3', name: 'Manor', cost: { wood: 12, stone: 10, gold: 25 }, blurb: '6 beds. The talk of the planet.', houseTier: 4, req: () => houseReq(4, 'Needs big farmhouse first') },
  { id: 'pack', name: 'Big Pack', cost: { wood: 4, wool: 2 }, blurb: 'Stitched pockets. +8 pack room.', req: () => (packBonus >= 8 ? { ok: false, why: 'Roomy ✓' } : { ok: true }), apply: () => { packBonus += 8; } },
  { id: 'well', name: 'Stone Well', cost: { stone: 4 }, blurb: 'Free watering. Drought-proof crops.', req: () => (!Home.well ? (wellUnlocked() ? { ok: true } : { ok: false, why: 'Survive your first night first' }) : { ok: false, why: 'Dug ✓' }), apply: () => { Home.well = true; } },
  { id: 'barn1', name: 'Barn', cost: { wood: 8, stone: 4 }, blurb: 'Shelter for 4 animals.', req: () => (Home.barn === 0 ? { ok: true } : { ok: false, why: 'Built ✓' }), apply: () => { Home.barn = 1; } },
  { id: 'barn2', name: 'Big Barn', cost: { wood: 10, stone: 6, gold: 10 }, blurb: 'Room for 8 animals.', req: () => (Home.barn === 1 ? { ok: true } : { ok: false, why: Home.barn > 1 ? 'Built ✓' : 'Needs barn first' }), apply: () => { Home.barn = 2; } },
  { id: 'buy-hen', name: 'Buy Hen', cost: { gold: 3 }, blurb: 'Lays eggs at dawn (if fed).', livestock: true, req: () => livestockReq(), apply: () => { buyAnimal('hen'); } },
  { id: 'buy-sheep', name: 'Buy Sheep', cost: { gold: 5 }, blurb: 'Gives wool at dawn (if fed).', livestock: true, req: () => livestockReq(), apply: () => { buyAnimal('sheep'); } },
  { id: 'buy-cow', name: 'Buy Cow', cost: { gold: 8 }, blurb: 'Gives milk at dawn (if fed).', livestock: true, req: () => livestockReq(), apply: () => { buyAnimal('cow'); } },
  { id: 'fence1', name: 'Wooden Fences', cost: { wood: 3 }, blurb: 'Wolves sometimes bounce off.', req: () => (Home.fences === 0 ? { ok: true } : { ok: false, why: 'Built ✓' }), apply: () => { Home.fences = 1; } },
  { id: 'fence2', name: 'Tall Fences', cost: { wood: 4, stone: 2 }, blurb: 'Wolves often bounce off.', req: () => (Home.fences === 1 ? { ok: true } : { ok: false, why: Home.fences > 1 ? 'Built ✓' : 'Needs fences first' }), apply: () => { Home.fences = 2; } },
  { id: 'fence3', name: 'Stone Walls', cost: { wood: 5, stone: 4, gold: 5 }, blurb: 'Wolves rarely get through.', req: () => (Home.fences === 2 ? { ok: true } : { ok: false, why: Home.fences > 2 ? 'Built ✓' : 'Needs tall fences first' }), apply: () => { Home.fences = 3; } },
  { id: 'cabin', name: 'Worker Cabin', cost: { wood: 6, stone: 4 }, blurb: 'Bunks for 2 hired hands.', req: () => (!Home.cabin ? { ok: true } : { ok: false, why: 'Built ✓' }), apply: () => { Home.cabin = true; } },
  { id: 'stall', name: 'Market Stall', cost: { wood: 4, gold: 2 }, blurb: 'Surplus 🍎 auto-sells at dawn.', req: () => (!Home.stall ? { ok: true } : { ok: false, why: 'Built ✓' }), apply: () => { Home.stall = true; } },
  { id: 'lantern', name: 'Lantern Post', cost: { wood: 2, stone: 1 }, blurb: `Light that repels wolves (${Home.lanterns}/3).`, req: () => (Home.lanterns < 3 ? { ok: true } : { ok: false, why: 'All lit ✓' }), apply: () => { Home.lanterns++; } },
  { id: 'dog', name: 'Adopt Stray Dog', cost: { food: 8, gold: 2 }, blurb: 'Loyal guardian. Chases wolves.', req: () => (!Home.dog ? { ok: true } : { ok: false, why: 'Adopted ✓' }), apply: () => { Home.dog = true; spawnDog(); } },
  { id: 'tunic', name: 'Sew Tunic', cost: { wool: 3 }, blurb: 'First real clothes. Warmer.', req: () => (Life.clothes === 0 ? { ok: true } : { ok: false, why: 'Owned ✓' }), apply: () => { Life.clothes = 1; } },
  { id: 'parka', name: 'Sew Parka', cost: { wool: 4, gold: 2 }, blurb: 'Cold gain nearly halved.', req: () => (Life.clothes === 1 ? { ok: true } : { ok: false, why: Life.clothes > 1 ? 'Owned ✓' : 'Needs tunic first' }), apply: () => { Life.clothes = 2; } },
  { id: 'festive', name: 'Festive Garb', cost: { wool: 2, gold: 5 }, blurb: 'Wedding-grade. Toastiest.', req: () => (Life.clothes === 2 && Life.spouse ? { ok: true } : { ok: false, why: Life.spouse ? 'Needs parka first' : 'Marry first 💛' }), apply: () => { Life.clothes = 3; } },
  { id: 'ring', name: 'Sunstone Ring', cost: { stone: 2, gold: 5 }, blurb: 'Propose at 4❤️ (farmhouse needed).', req: () => (!Life.ring ? (Home.house >= 2 ? { ok: true } : { ok: false, why: 'Needs farmhouse' }) : { ok: false, why: 'Forged ✓' }), apply: () => { Life.ring = true; } },
  { id: 'child', name: 'Welcome a Child', cost: { food: 5 }, blurb: 'A new mouth — and joy (bed needed).', req: () => childReq(), apply: () => haveChild() },
  { id: 'hire', name: 'Hire Farmhand', cost: { gold: 5 }, blurb: 'Waters + feeds daily (2🍎+1🪙/day).', req: () => hireReq(), apply: () => hireWorker() },
  { id: 'decor', name: 'Decorate Home', cost: { gold: 2, wood: 1 }, blurb: `Cozy corners (+morale, ${Home.decor}/5).`, req: () => (Home.decor < 5 ? { ok: true } : { ok: false, why: 'Lovely ✓' }), apply: () => { Home.decor++; } },
];
for (let pii = 0; pii < 6; pii++) {
  const i = pii;
  BUILD_DEFS.push({
    id: 'plot' + i, name: `Field Plot ${i + 1}`, cost: { wood: 2 }, blurb: 'Till soil for crops.',
    req: () => (!Home.plots[i].bought ? { ok: true } : { ok: false, why: 'Tilled ✓' }),
    apply: () => { Home.plots[i].bought = true; },
  });
}
// technology buildings (visible once the matching research is unlocked)
BUILD_DEFS.push(
  { id: 'workshop', name: 'Workshop', cost: { wood: 8, stone: 4 }, blurb: 'Research bench, ammo crafting, tools.', req: () => (!hasTech('workshop') ? { ok: false, why: 'Research Workshop first (K)' } : Home.workshop ? { ok: false, why: 'Built ✓' } : { ok: true }), apply: () => { Home.workshop = true; } },
  { id: 'windmill', name: 'Windmill', cost: { wood: 8, stone: 4, gold: 2 }, blurb: 'Research +20%; homestead landmark.', req: () => (!hasTech('windmill') ? { ok: false, why: 'Research Windmill first' } : Home.windmill ? { ok: false, why: 'Built ✓' } : { ok: true }), apply: () => { Home.windmill = true; } },
  { id: 'sawmill', name: 'Sawmill', cost: { wood: 10, stone: 6 }, blurb: '+2 wood every dawn, automatically.', req: () => (!hasTech('sawmill') ? { ok: false, why: 'Research Sawmill first' } : Home.sawmill ? { ok: false, why: 'Built ✓' } : { ok: true }), apply: () => { Home.sawmill = true; } },
  { id: 'mill', name: 'Grain Mill', cost: { wood: 8, stone: 8 }, blurb: '+2 food every dawn.', req: () => (!hasTech('grain-mill') ? { ok: false, why: 'Research Grain Mill first' } : Home.mill ? { ok: false, why: 'Built ✓' } : { ok: true }), apply: () => { Home.mill = true; } },
  { id: 'pump', name: 'Steam Pump', cost: { stone: 10, gold: 4 }, blurb: 'Floods drain; wells never choke.', req: () => (!hasTech('steam-pump') ? { ok: false, why: 'Research Steam Pump first' } : Home.pump ? { ok: false, why: 'Built ✓' } : { ok: true }), apply: () => { Home.pump = true; } },
  { id: 'gunsmith', name: 'Gunsmith', cost: { wood: 8, stone: 6, gold: 8 }, blurb: 'Craft firearms, ammo and repairs.', req: () => (!hasTech('gunsmith') ? { ok: false, why: 'Research Gunsmith first' } : Home.gunsmith ? { ok: false, why: 'Built ✓' } : { ok: true }), apply: () => { Home.gunsmith = true; } },
);
function livestockReq() {
  if (!Home.barn) return { ok: false, why: 'Build a barn first' };
  if (animals.length >= animalCap()) return { ok: false, why: 'Barn full' };
  return { ok: true };
}
function buildAfford(b) {
  const r = b.req();
  if (!r.ok) return r;
  for (const [k, need] of Object.entries(b.cost)) {
    if ((inv[k] || 0) < need) return { ok: false, why: `Need ${need - (inv[k] || 0)} more ${ITEM_ICON[k] || k}` };
  }
  return { ok: true };
}
function doBuild(b) {
  if (playerDead || !buildOpen) return false;
  const aff = buildAfford(b);
  if (!aff.ok) { toast(`🔨 ${aff.why}.`); return false; }
  const key = siteKeyFor(b);
  if (key) { startPlacement(b); return true; }
  if (!removeItems(b.cost)) { toast('🔨 Not enough materials.'); return false; }
  b.apply();
  rebuildHomestead();
  if (b.livestock) { renderBuild(); saveCheckpoint(); renderStats(); return true; }
  const atDock = b.id === 'raft' || b.id === 'boat';
  const sp = atDock ? siteFor('dock') : { lat: HOME.lat, lon: HOME.lon };
  const p = homeSpot(sp.lat, sp.lon, 1.5);
  burst(p, 0x9df0a8, 18, 2.4);
  chime(700);
  toast(b.id === 'raft' ? '🛶 Raft moored at the dock!' : b.id === 'boat' ? '⛵ The raft is now a proper boat!' : `🔨 ${b.name} done!`);
  if (onGainXp) onGainXp(20, p);
  renderBuild();
  saveCheckpoint();
  renderStats();
  return true;
}
function openBuild() {
  if (playerDead || buildOpen || npcOpen || placement) return;
  if (activeBuild || Home.build) { toast('🔨 Finish the current structure first.'); return; }
  buildOpen = true;
  document.getElementById('build-overlay').classList.remove('hidden');
  renderBuild();
  chime(520);
}
function renderBuild() {
  if (!buildOpen) return;
  const era = hearthEra();
  document.getElementById('build-title').textContent = `Gen ${Life.gen} · ${era.name}`;
  document.getElementById('build-sub').textContent = era.blurb;
  const gb = document.getElementById('build-goals');
  gb.innerHTML = '';
  for (const g of era.goals) {
    const d = document.createElement('div');
    d.className = 'goal-row' + (g.done() ? ' done' : '');
    d.innerHTML = `<span class="goal-era">${g.done() ? '✓' : '○'}</span><span>${g.text()}</span>`;
    gb.appendChild(d);
  }
  const box = document.getElementById('build-list');
  box.innerHTML = '';
  const defs = [...BUILD_DEFS];
  for (const id of Object.keys(Home.dmg)) {
    if (!Home.dmg[id]) continue;
    defs.unshift({
      id: 'repair-' + id, name: `🛠️ Repair ${id}`, cost: { wood: 3, stone: 2 }, blurb: 'Storm damage. Restore function.',
      req: () => ({ ok: true }), apply: () => { Home.dmg[id] = false; },
    });
  }
  for (const b of defs) {
    const aff = buildAfford(b);
    const el = document.createElement('button');
    el.className = 'npc-trade';
    el.disabled = !aff.ok;
    el.innerHTML = `<span class="trade-main"><span class="trade-route">${b.name} — ${fmtItems(b.cost)}</span>` +
      `<span class="trade-blurb"><br>${b.blurb}${siteKeyFor(b) ? ' · 📍 choose a site' : ''}${aff.ok ? '' : ` — ${aff.why}`}</span></span>`;
    el.onclick = () => doBuild(b);
    box.appendChild(el);
  }
  for (const k of Life.kids) {
    if (k.stage < 3) continue;
    const el = document.createElement('button');
    el.className = 'npc-trade';
    el.innerHTML = `<span class="trade-main"><span class="trade-route">🎒 ${k.name} leaves the nest (+5🪙)</span><span class="trade-blurb"><br>Adult child, with your blessing. +morale.</span></span>`;
    el.onclick = () => releaseKid(k.name);
    box.appendChild(el);
  }
  const retire = hearthRetireReady();
  if (retire.ok) {
    const el = document.createElement('button');
    el.className = 'npc-trade';
    el.innerHTML = `<span class="trade-main"><span class="trade-route">🌅 Retire into your heir</span><span class="trade-blurb"><br>${retire.why}</span></span>`;
    el.onclick = () => retireToHeir();
    box.appendChild(el);
  }
}
function closeBuild() {
  if (!buildOpen) return;
  buildOpen = false;
  document.getElementById('build-overlay').classList.add('hidden');
}

// --- choose-a-site construction: ghost preview, walk over, hammer it up ---
let placement = null;
let activeBuild = null;
let placementGhost = null;
let buildSiteSeq = 0;
function siteRadius(key) { const d = SITE_DEFAULTS[key]; return d ? d.r : 1.4; }
function buildDims(key) {
  if (/^plot/.test(key)) return { r: 1.05, h: 0.34, posts: 0.55, roof: false, soil: true };
  if (key === 'dock') return { r: 1.15, h: 0.45, posts: 1.0, roof: false };
  if (key === 'well') return { r: 1.15, h: 1.0, posts: 1.55, roof: true };
  if (key === 'pump') return { r: 0.95, h: 1.15, posts: 1.6, roof: false };
  if (key === 'windmill') return { r: 1.5, h: 2.8, posts: 3.4, roof: true };
  if (key === 'barn') return { r: 2.1, h: 2.2, posts: 2.8, roof: true };
  if (key === 'house') return { r: 2.1, h: 2.2, posts: 2.8, roof: true };
  return { r: 1.4, h: 1.65, posts: 2.2, roof: true };
}
function normalToLatLon(n) {
  const lat = Math.asin(THREE.MathUtils.clamp(n.y, -1, 1)) / DEG;
  let lon = Math.atan2(n.z, n.x) / DEG;
  if (lon < 0) lon += 360;
  return { lat, lon };
}
// Pick the tangent direction from a shore point that leads into open water.
function shoreWaterDir(n) {
  const up = n.clone().normalize();
  const east = new THREE.Vector3().crossVectors(up, UP);
  if (east.lengthSq() < 1e-6) east.set(1, 0, 0);
  east.normalize();
  const north = new THREE.Vector3().crossVectors(up, east).normalize();
  let best = null, bestScore = -1, bestWater = 0;
  for (let i = 0; i < 16; i++) {
    const a = (i / 16) * Math.PI * 2;
    const dir = east.clone().multiplyScalar(Math.cos(a)).addScaledVector(north, Math.sin(a));
    let score = 0, water = 0;
    for (const dist of [1.5, 3, 4.5, 6]) {
      const p = up.clone().addScaledVector(dir, dist / R).normalize();
      const h = heightFor(p);
      if (h < 0.12) { score += 1 + (0.12 - h); water++; }
      else score -= 0.4;
    }
    if (score > bestScore) { bestScore = score; best = dir; bestWater = water; }
  }
  return bestWater >= 2 && best ? best.normalize() : null;
}
function disposeTree(obj) {
  obj.traverse((o) => {
    if (!o.isMesh && !o.isLine) return;
    o.geometry?.dispose?.();
    if (Array.isArray(o.material)) o.material.forEach((m) => m.dispose?.());
    else o.material?.dispose?.();
  });
}
function makePlacementGhost(key) {
  const dim = buildDims(key);
  const r = Math.max(0.7, dim.r * 0.92);
  const h = dim.h;
  const g = new THREE.Group();
  const lineM = new THREE.MeshBasicMaterial({ color: 0x9df0a8, transparent: true, opacity: 0.9, depthWrite: false });
  const fillM = new THREE.MeshBasicMaterial({ color: 0x9df0a8, transparent: true, opacity: 0.18, depthWrite: false, side: THREE.DoubleSide });
  const boxM = new THREE.MeshBasicMaterial({ color: 0x9df0a8, transparent: true, opacity: 0.1, depthWrite: false });
  const edgeM = new THREE.LineBasicMaterial({ color: 0x9df0a8, transparent: true, opacity: 0.7 });
  const disc = new THREE.Mesh(new THREE.CircleGeometry(r, 28).rotateX(-Math.PI / 2), fillM);
  disc.position.y = 0.02; g.add(disc);
  const ring = new THREE.Mesh(new THREE.TorusGeometry(r, 0.05, 6, 32).rotateX(Math.PI / 2), lineM);
  ring.position.y = 0.04; g.add(ring);
  const post = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.04, 1.45, 6), lineM);
  post.position.y = 0.73; g.add(post);
  const flag = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.26, 0.03), lineM);
  flag.position.set(0.23, 1.35, 0); g.add(flag);
  const box = new THREE.Mesh(new THREE.BoxGeometry(r * 1.5, h, r * 1.5), boxM);
  box.position.y = h / 2 + 0.05; g.add(box);
  const edges = new THREE.LineSegments(new THREE.EdgesGeometry(box.geometry), edgeM);
  edges.position.copy(box.position); g.add(edges);
  g.visible = false;
  scene.add(g);
  return { g, lineM, fillM, boxM, edgeM };
}
function placementValidAt(n, key, def) {
  if (!n) return { ok: false, why: 'Point at the ground' };
  const ownR = siteRadius(key);
  if (heightFor(n) < 0.14) return { ok: false, why: 'Choose dry land' };
  if (def?.shoreOnly) {
    const waterDir = shoreWaterDir(n);
    if (!waterDir) return { ok: false, why: 'Place the dock at the shoreline' };
    const wet = [2, 3.5, 5].filter((d) => heightFor(n.clone().addScaledVector(waterDir, d / R).normalize()) < 0.12).length;
    if (wet < 2) return { ok: false, why: 'Place the dock at the shoreline' };
  } else {
    const homeN = latLonToVec3(HOME.lat, HOME.lon, 0).normalize();
    if (n.distanceTo(homeN) * R > 17) return { ok: false, why: 'Choose a site near the homestead' };
  }
  const occupied = [];
  for (const k of Object.keys(SITE_DEFAULTS)) {
    if (k === key || !siteBuilt(k)) continue;
    if (/^plot/.test(key) && /^plot/.test(k)) continue; // tilled rows sit shoulder to shoulder
    const s = siteFor(k);
    occupied.push({ lat: s.lat, lon: s.lon, r: siteRadius(k), label: SITE_DEFAULTS[k].label });
  }
  for (const f of HOME_FIXED) occupied.push({ ...f });
  for (const o of occupied) {
    const d = n.distanceTo(latLonToVec3(o.lat, o.lon, 0).normalize()) * R;
    const gap = o.fixed ? (o.r + ownR) * 0.32 + 0.1 : (o.r + ownR) * 0.45 + 0.2;
    if (d < gap) return { ok: false, why: `Too close to ${o.label}` };
  }
  return { ok: true };
}
function renderPlacementHint() {
  const hint = document.getElementById('place-hint');
  const title = document.getElementById('place-title');
  const sub = document.getElementById('place-sub');
  if (!hint || !title || !sub) return;
  if (!placement) { hint.classList.add('hidden'); return; }
  hint.classList.remove('hidden');
  hint.classList.toggle('invalid', !placement.valid);
  title.textContent = placement.valid ? `Build ${placement.def.name} here` : (placement.why || `Choose a site for ${placement.def.name}`);
  sub.textContent = placement.valid
    ? (placement.def.shoreOnly ? 'Click the waterline to moor the dock · Esc to cancel' : 'Click the ground to confirm · Esc to cancel')
    : (placement.def.shoreOnly ? 'Click where land meets water · Esc to cancel' : 'Move to a clear, dry spot near the homestead · Esc to cancel');
}
function updatePlacementGhost(x, y) {
  if (!placement || !placementGhost) return;
  clickRay.setFromCamera({ x: (x / innerWidth) * 2 - 1, y: -(y / innerHeight) * 2 + 1 }, camera);
  const hit = planetMesh ? clickRay.intersectObject(planetMesh, false)[0] : null;
  if (!hit) {
    placementGhost.g.visible = false;
    placement.valid = false; placement.n = null; placement.why = 'Point at the ground';
    renderPlacementHint();
    return;
  }
  const n = hit.point.clone().normalize();
  placementGhost.g.visible = true;
  orientOnSphere(placementGhost.g, n.clone().multiplyScalar(R + heightFor(n) + 0.06), 0);
  const v = placementValidAt(n, placement.key, placement.def);
  placement.n = n; placement.valid = v.ok; placement.why = v.why || '';
  const col = v.ok ? 0x9df0a8 : 0xff6b6b;
  placementGhost.lineM.color.setHex(col);
  placementGhost.fillM.color.setHex(col);
  placementGhost.boxM.color.setHex(col);
  placementGhost.edgeM.color.setHex(col);
  renderPlacementHint();
}
function startPlacement(def) {
  if (placement) return false;
  if (activeBuild || Home.build) { toast('🔨 Finish the current structure first.'); return false; }
  const key = siteKeyFor(def);
  if (!key) return false;
  if (placementGhost) { scene.remove(placementGhost.g); disposeTree(placementGhost.g); placementGhost = null; }
  placement = { def, key, n: null, valid: false, why: '' };
  placementGhost = makePlacementGhost(key);
  closeBuild();
  clearAutoTask();
  cursorDirty = true;
  renderPlacementHint();
  const x = cursorX || innerWidth / 2, y = cursorY || innerHeight / 2;
  updatePlacementGhost(x, y);
  chime(540);
  return true;
}
function cancelPlacement(silent) {
  if (!placement) return;
  if (placementGhost) { scene.remove(placementGhost.g); disposeTree(placementGhost.g); placementGhost = null; }
  placement = null;
  document.getElementById('place-hint')?.classList.add('hidden');
  cursorDirty = true;
  cursorIconNow = null;
  if (!silent) toast('📍 Site cancelled — materials untouched.');
}
function placeSiteAt(latDeg, lonDeg) {
  if (!placement) return false;
  const n = latLonToVec3(Number(latDeg) || 0, Number(lonDeg) || 0, 0).normalize();
  const v = placementValidAt(n, placement.key, placement.def);
  placement.n = n; placement.valid = v.ok; placement.why = v.why || '';
  if (!v.ok) { renderPlacementHint(); toast(`📍 ${v.why}.`); return false; }
  return confirmPlacement();
}
function confirmPlacement() {
  if (!placement) return false;
  const b = placement.def, key = placement.key;
  if (!placement.valid || !placement.n) {
    toast(`📍 ${placement.why || 'Choose a clear, dry spot.'}`);
    return false;
  }
  const aff = buildAfford(b);
  if (!aff.ok) { toast(`🔨 ${aff.why}.`); cancelPlacement(true); return false; }
  if (!removeItems(b.cost)) { toast('🔨 Not enough materials.'); cancelPlacement(true); return false; }
  const site = normalToLatLon(placement.n);
  Home.sites[key] = { lat: site.lat, lon: site.lon };
  cancelPlacement(true);
  syncHomeInteractPositions();
  if (b.houseTier) {
    startHouseConstruction(b.houseTier, site, b);
  } else {
    b.apply();
    syncHomeInteractPositions();
    beginConstruction(b, site);
    saveCheckpoint();
  }
  renderStats();
  return true;
}
function makeBuildScaffold(site, key) {
  const dim = buildDims(key);
  const r = Math.max(0.8, dim.r * 0.95);
  const h = dim.h;
  const g = new THREE.Group();
  const base = new THREE.Mesh(new THREE.CylinderGeometry(r * 1.02, r * 1.08, 0.1, 20), mat(dim.soil ? 0x6b4a2f : 0x8d8f93));
  base.position.y = 0.05; base.receiveShadow = true; g.add(base);
  const postM = mat(0x8a6238);
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    const post = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.065, dim.posts, 5), postM);
    post.position.set(sx * (r * 0.78), dim.posts / 2, sz * (r * 0.78));
    post.castShadow = true; g.add(post);
  }
  const work = new THREE.Group();
  work.position.y = 0.12; g.add(work);
  let wall;
  if (dim.soil) {
    wall = new THREE.Mesh(new THREE.CylinderGeometry(r * 1.05, r * 1.12, h, 16), mat(0x8a5a33));
    wall.position.y = h / 2;
    wall.receiveShadow = true;
  } else {
    wall = new THREE.Mesh(new THREE.BoxGeometry(r * 1.35, h, r * 1.35), mat(0xc9b28a));
    wall.position.y = h / 2; wall.castShadow = true; wall.receiveShadow = true;
  }
  work.add(wall);
  const roof = new THREE.Mesh(new THREE.ConeGeometry(r * 1.05, 0.7, 4), mat(0x8a6b3a));
  roof.position.y = h + 0.34; roof.rotation.y = Math.PI / 4; roof.castShadow = true;
  work.add(roof);
  work.scale.y = 0.02;
  orientOnSphere(g, homeSpot(site.lat, site.lon, 0.02), rand(Math.PI * 2));
  scene.add(g);
  return { g, work, roof, r, h, hasRoof: dim.roof };
}
function updateBuildScaffold(b) {
  if (!b || !b.group) return;
  const p = THREE.MathUtils.clamp(b.t / Math.max(0.2, b.dur), 0, 1);
  const g = b.group;
  g.work.visible = p > 0.02;
  g.work.scale.y = Math.max(0.02, Math.min(1, b.group.hasRoof ? p * 1.12 : 0.25 + p * 0.85));
  g.roof.visible = b.group.hasRoof && p > 0.72;
  if (g.roof.visible) g.roof.scale.setScalar(Math.min(1, (p - 0.72) / 0.28 + 0.2));
}
function buildImpact(b) {
  const s = b?.site;
  if (!s) return;
  const p = homeSpot(s.lat, s.lon, 0.95);
  burst(p, 0xd8c7a1, 5, 1.0);
  chime(140 + Math.round(rand(0, 30)));
  addShake(0.03);
}
function beginConstruction(def, site) {
  if (activeBuild) return;
  const key = def.houseTier ? 'house' : siteKeyFor(def);
  const isHouse = !!def.houseTier;
  const dur = isHouse ? (Home.build?.dur || HOUSE_BUILD_DUR) : 3.2 / buildSpeedMult();
  const it = {
    id: 'buildsite' + (++buildSiteSeq), pos: homeSpot(site.lat, site.lon, 1),
    kind: '🏗️ BUILD SITE', radius: 4.6, label: () => `Build ${def.name}`,
    buildSite: true, onUse: () => {},
  };
  addInteract(it);
  const reg = interactables[interactables.length - 1];
  activeBuild = { def, site, key, house: isHouse, interact: reg, t: isHouse ? (Home.build?.t || 0) : 0, dur, group: null, dust: 0 };
  reg.buildSite = activeBuild;
  if (!isHouse) activeBuild.group = makeBuildScaffold(site, key);
  if (!isHouse) toast(`📍 Site chosen — ${def.name} is going up!`);
  heroBuildHold = true;
  setAutoTask(reg);
  saveCheckpoint();
}
function finishBuildTask() {
  const b = activeBuild;
  if (!b) { heroBuildHold = false; return; }
  if (b.group) { scene.remove(b.group.g); disposeTree(b.group.g); }
  const ix = interactables.indexOf(b.interact);
  if (ix >= 0) interactables.splice(ix, 1);
  if (activeTask?.interact === b.interact) clearAutoTask();
  activeBuild = null;
  heroBuildHold = false;
  if (!b.house) {
    rebuildHomestead();
    const p = homeSpot(b.site.lat, b.site.lon, 1.2);
    burst(p, 0x9df0a8, 22, 2.4);
    burst(p, 0xffd97a, 10, 1.6);
    chime(760);
    toast(`🔨 ${b.def.name} complete!`);
    if (onGainXp) onGainXp(20, p);
    renderBuild();
    saveCheckpoint();
    renderStats();
  }
}
tickers.push((t, dt) => {
  const b = activeBuild;
  if (!b || b.house) return;
  b.t = Math.min(b.dur, b.t + dt);
  updateBuildScaffold(b);
  b.dust = (b.dust ?? 0) - dt;
  if (b.dust <= 0) {
    b.dust = 0.75;
    burst(homeSpot(b.site.lat, b.site.lon, 0.7), 0xd8c7a1, 2, 0.7);
  }
  if (b.t >= b.dur) finishBuildTask();
});

// first light: raise the homestead + a stone path from the farm trail
rebuildHomestead();
steppingStones([[-1, 52], [-2, 54], [-3, 56]], 0xf0d68a, 0.45);

// --- farm animals, guard dog, wolves (sphere-walking entities) ---
const animals = [];
const wolves = [];
let dogEnt = null;
const ANIMAL_INFO = {
  hen: { name: 'Hen', price: 3, produce: 'egg', icon: '🥚' },
  sheep: { name: 'Sheep', price: 5, produce: 'wool', icon: '🐑' },
  cow: { name: 'Cow', price: 8, produce: 'milk', icon: '🥛' },
};
function animalCap() { return 2 + Home.barn * 3; }
function tangentStep(pos, dir, dist) {
  const n = pos.clone().normalize();
  const d = dir.clone().addScaledVector(n, -dir.dot(n));
  if (d.lengthSq() < 1e-6) return null;
  d.normalize();
  const ax = new THREE.Vector3().crossVectors(n, d).normalize();
  pos.applyAxisAngle(ax, dist / R);
  const nn = pos.clone().normalize();
  pos.copy(nn).multiplyScalar(R + heightFor(nn) + 0.1);
  return d;
}
function faceAlong(obj, pos, dir) {
  const n = pos.clone().normalize();
  const m = new THREE.Matrix4().lookAt(V3(0, 0, 0), dir.clone().negate(), n);
  obj.quaternion.setFromRotationMatrix(m);
}
function makeHen() {
  const g = new THREE.Group();
  const featherM = furM('hen', 0xf7f3ec, ['#e6ddc9', '#ffffff', '#efe6d4'], { n: 150, rMin: 1, rMax: 2.6 });
  const wingM = mat(0xefe8d8);
  const combM = mat(0xd93a3a), beakM = mat(0xe8a33d), legM = mat(0xe8b25f);
  const body = new THREE.Group(); body.position.set(0, 0.4, 0); g.add(body);
  body.add(mesh(new THREE.SphereGeometry(0.3, 12, 9), featherM, 0, 0, -0.02));
  body.add(mesh(new THREE.SphereGeometry(0.22, 10, 8), featherM, 0, 0.13, -0.17, false)); // back pouf
  // tail feathers, fanned up and back
  const tail = new THREE.Group(); tail.position.set(0, 0.16, -0.26); body.add(tail);
  for (let k = -1; k <= 1; k++) {
    const f = mesh(new THREE.BoxGeometry(0.09, 0.34, 0.03), k ? mat(0xc9bda0) : featherM, 0, 0.15, -0.02, false);
    f.rotation.x = -0.85 + Math.abs(k) * 0.18; f.rotation.z = k * 0.35;
    tail.add(f);
  }
  // folded wings (flank pivots, so they can flutter)
  const wings = [];
  for (const sx of [-1, 1]) {
    const wg = new THREE.Group(); wg.position.set(sx * 0.14, 0.05, -0.02); wg.userData.base = 0;
    const w = mesh(new THREE.SphereGeometry(0.2, 10, 8), wingM, sx * 0.1, 0, 0, false);
    w.scale.set(0.4, 1.0, 1.5); wg.add(w);
    body.add(wg); wings.push(wg);
  }
  // neck + head with comb, wattle, beak
  const head = new THREE.Group(); head.position.set(0, 0.24, 0.2); body.add(head);
  head.add(mesh(new THREE.CylinderGeometry(0.07, 0.1, 0.2, 8), featherM, 0, -0.08, -0.04, false));
  head.add(mesh(new THREE.SphereGeometry(0.14, 10, 8), featherM, 0, 0.06, 0.02));
  for (let k = -1; k <= 1; k++)
    head.add(mesh(new THREE.SphereGeometry(k ? 0.045 : 0.06, 7, 6), combM, 0, 0.19 - Math.abs(k) * 0.015, -0.06 + k * 0.09, false));
  head.add(mesh(new THREE.SphereGeometry(0.045, 7, 6), combM, 0, 0.08, 0.15, false)); // wattle
  const beak = mesh(new THREE.ConeGeometry(0.055, 0.16, 6), beakM, 0, 0.03, 0.18, false);
  beak.rotation.x = Math.PI / 2; head.add(beak);
  for (const sx of [-1, 1])
    head.add(mesh(new THREE.SphereGeometry(0.032, 6, 5), mat(0x1a1512), sx * 0.08, 0.09, 0.1, false));
  // legs with three-toed feet
  const legs = [];
  for (const sx of [-1, 1]) {
    const hip = new THREE.Group(); hip.position.set(sx * 0.09, 0.24, 0.02); g.add(hip);
    hip.add(mesh(new THREE.CylinderGeometry(0.028, 0.028, 0.2, 6), legM, 0, -0.1, 0, false));
    hip.add(mesh(new THREE.BoxGeometry(0.1, 0.03, 0.13), legM, 0, -0.21, 0.03, false));
    for (let k = -1; k <= 1; k++)
      hip.add(mesh(new THREE.BoxGeometry(0.02, 0.03, 0.09), legM, k * 0.035, -0.21, 0.11, false));
    legs.push(hip);
  }
  g.scale.setScalar(0.85);
  g.userData.anim = {
    legs, head, tail, body, wings, bodyBob: 0.03, cadence: 11, amp: 0.7,
    graze: 1.0, grazeSpeed: 1.25, headDrop: 0.22, tailAmp: 0.5, tailSpeed: 4, flap: 11, flapAmp: 0.14,
  };
  return g;
}
function makeFarmSheep() {
  return makeSheep(0.9);
}
function makeCow() {
  const g = new THREE.Group();
  const hideM = furM('cow', 0x9a6b42, ['#f3ece2', '#7a5230'], { n: 8, rMin: 9, rMax: 16, aMin: 0.5, aMax: 0.85 }); // big patches
  const creamM = mat(0xf3ece2), pinkM = mat(0xe8a9a0), hoofM = mat(0x4a4038);
  const body = new THREE.Group(); g.add(body);
  const torso = mesh(new THREE.SphereGeometry(0.62, 14, 10), hideM, 0, 0.95, 0);
  torso.scale.set(1.0, 1.0, 1.55); body.add(torso);
  body.add(mesh(new THREE.SphereGeometry(0.44, 12, 9), hideM, 0, 1.02, 0.62, false)); // shoulders
  body.add(mesh(new THREE.SphereGeometry(0.2, 10, 8), pinkM, 0, 0.6, -0.62, false)); // udder
  const head = new THREE.Group(); head.position.set(0, 1.12, 1.0); body.add(head);
  const skull = mesh(new THREE.SphereGeometry(0.28, 12, 9), hideM, 0, 0.04, 0);
  skull.scale.set(0.95, 1, 1.2); head.add(skull);
  head.add(mesh(new THREE.BoxGeometry(0.3, 0.24, 0.3), creamM, 0, -0.08, 0.24, false)); // muzzle
  head.add(mesh(new THREE.SphereGeometry(0.1, 8, 6), pinkM, 0, -0.06, 0.4, false)); // nose
  for (const sx of [-1, 1]) {
    head.add(mesh(new THREE.SphereGeometry(0.05, 6, 5), mat(0x191512), sx * 0.15, 0.1, 0.21, false));
    const ear = mesh(new THREE.SphereGeometry(0.12, 8, 6), hideM, sx * 0.3, 0.05, 0, false);
    ear.scale.set(0.55, 0.35, 1); ear.rotation.z = sx * 0.5; head.add(ear);
    const horn = mesh(new THREE.ConeGeometry(0.05, 0.22, 6), creamM, sx * 0.2, 0.23, -0.02, false);
    horn.rotation.z = -sx * 0.6; head.add(horn);
  }
  // tail with a dark switch
  const tail = new THREE.Group(); tail.position.set(0, 1.12, -0.95); body.add(tail);
  tail.add(mesh(new THREE.CylinderGeometry(0.035, 0.05, 0.8, 6), hideM, 0, -0.4, 0, false));
  tail.add(mesh(new THREE.ConeGeometry(0.07, 0.24, 6), mat(0x4a382a), 0, -0.88, 0, false));
  // legs + hooves (FL, FR, BL, BR)
  const legs = [];
  for (const [lx, lz] of [[0.32, 0.5], [-0.32, 0.5], [0.32, -0.5], [-0.32, -0.5]]) {
    const hip = new THREE.Group(); hip.position.set(lx, 0.62, lz);
    hip.add(mesh(new THREE.CylinderGeometry(0.1, 0.085, 0.6, 8), hideM, 0, -0.28, 0, false));
    hip.add(mesh(new THREE.BoxGeometry(0.17, 0.14, 0.19), hoofM, 0, -0.55, 0.01, false));
    g.add(hip); legs.push(hip);
  }
  g.userData.anim = {
    legs, head, tail, body, bodyBob: 0.035, cadence: 6, amp: 0.45,
    graze: 0.75, grazeSpeed: 0.45, headDrop: 0.2, tailAmp: 0.55, tailSpeed: 2.4,
  };
  return g;
}
function makeDeer(opts = {}) {
  const g = new THREE.Group();
  const hideM = mat(opts.base ?? 0xa86f42);
  const creamM = mat(0xf3e9dc), darkM = mat(0x2a211b), antlerM = mat(0x6e543b);
  const body = new THREE.Group(); body.position.set(0, 1.12, 0); g.add(body);
  const torso = mesh(new THREE.IcosahedronGeometry(0.55, 1), hideM, 0, 0, 0);
  torso.scale.set(0.9, 0.9, 1.55); body.add(torso);
  body.add(mesh(new THREE.IcosahedronGeometry(0.4, 1), hideM, 0, 0.04, 0.58, false));
  for (const [sx, sz] of [[-0.22, 0.1], [0.24, -0.25], [0, -0.6]])
    body.add(mesh(new THREE.IcosahedronGeometry(0.075, 0), creamM, sx, 0.43, sz, false));
  const neck = new THREE.Group(); neck.position.set(0, 0.2, 0.55); neck.rotation.x = -0.38; body.add(neck);
  neck.add(mesh(new THREE.CylinderGeometry(0.18, 0.25, 0.9, 6), hideM, 0, 0.42, 0));
  const head = new THREE.Group(); head.position.set(0, 0.92, 0.02); neck.add(head);
  const skull = mesh(new THREE.IcosahedronGeometry(0.24, 1), hideM, 0, 0, 0.06);
  skull.scale.set(0.9, 0.95, 1.2); head.add(skull);
  head.add(mesh(new THREE.IcosahedronGeometry(0.16, 0), creamM, 0, -0.05, 0.28, false));
  head.add(mesh(new THREE.IcosahedronGeometry(0.06, 0), darkM, 0, -0.04, 0.41, false));
  for (const sx of [-1, 1]) {
    head.add(mesh(new THREE.IcosahedronGeometry(0.045, 0), darkM, sx * 0.13, 0.08, 0.22, false));
    const ear = mesh(new THREE.ConeGeometry(0.1, 0.34, 4), hideM, sx * 0.2, 0.2, 0, false);
    ear.rotation.z = sx * 0.7; ear.rotation.x = -0.25; head.add(ear);
    if (opts.antlers !== false) {
      const ant = new THREE.Group(); ant.position.set(sx * 0.11, 0.2, 0); head.add(ant);
      ant.add(mesh(new THREE.CylinderGeometry(0.025, 0.035, 0.52, 5), antlerM, 0, 0.24, 0, false));
      const tine = mesh(new THREE.CylinderGeometry(0.018, 0.028, 0.32, 5), antlerM, sx * 0.1, 0.36, 0, false);
      tine.rotation.z = -sx * 0.65; ant.add(tine);
      const tine2 = mesh(new THREE.CylinderGeometry(0.015, 0.022, 0.26, 5), antlerM, -sx * 0.08, 0.12, 0, false);
      tine2.rotation.z = sx * 0.8; ant.add(tine2);
    }
  }
  const tail = new THREE.Group(); tail.position.set(0, 0.15, -0.82); body.add(tail);
  tail.add(mesh(new THREE.ConeGeometry(0.1, 0.38, 4), creamM, 0, -0.15, -0.03, false));
  const legs = [];
  for (const [lx, lz] of [[0.28, 0.52], [-0.28, 0.52], [0.28, -0.52], [-0.28, -0.52]]) {
    const hip = new THREE.Group(); hip.position.set(lx, 0.72, lz);
    hip.add(mesh(new THREE.CylinderGeometry(0.07, 0.055, 0.62, 5), hideM, 0, -0.3, 0, false));
    hip.add(mesh(new THREE.BoxGeometry(0.13, 0.1, 0.18), darkM, 0, -0.63, 0.02, false));
    g.add(hip); legs.push(hip);
  }
  g.userData.anim = {
    legs, head, tail, body, bodyBob: 0.04, cadence: 5.5, amp: 0.5,
    graze: 0.65, grazeSpeed: 0.3, headDrop: 0.16, tailAmp: 0.3, tailSpeed: 2.2,
  };
  if (opts.scale) g.scale.setScalar(opts.scale);
  return g;
}
function makeBoar() {
  const g = new THREE.Group();
  const hideM = mat(0x4a3a2e);
  const darkM = mat(0x221a14), tuskM = mat(0xf3e9dc);
  const body = new THREE.Group(); body.position.set(0, 0.78, 0); g.add(body);
  const torso = mesh(new THREE.IcosahedronGeometry(0.5, 1), hideM, 0, 0, 0);
  torso.scale.set(1.05, 0.85, 1.45); body.add(torso);
  body.add(mesh(new THREE.IcosahedronGeometry(0.34, 1), hideM, 0, 0.08, 0.58, false));
  const head = new THREE.Group(); head.position.set(0, 0.02, 0.8); body.add(head);
  head.add(mesh(new THREE.IcosahedronGeometry(0.26, 1), hideM, 0, 0, 0.1, false));
  head.add(mesh(new THREE.CylinderGeometry(0.16, 0.2, 0.28, 6), hideM, 0, -0.04, 0.3, false));
  head.add(mesh(new THREE.BoxGeometry(0.24, 0.08, 0.12), darkM, 0, -0.08, 0.46, false));
  for (const sx of [-1, 1]) {
    head.add(mesh(new THREE.IcosahedronGeometry(0.04, 0), darkM, sx * 0.17, 0.08, 0.2, false));
    const tusk = mesh(new THREE.ConeGeometry(0.035, 0.22, 4), tuskM, sx * 0.12, -0.14, 0.34, false);
    tusk.rotation.x = -1.1; tusk.rotation.z = sx * 0.25; head.add(tusk);
    const ear = mesh(new THREE.ConeGeometry(0.1, 0.22, 4), hideM, sx * 0.24, 0.19, 0.02, false);
    ear.rotation.z = sx * 0.9; head.add(ear);
  }
  const tail = new THREE.Group(); tail.position.set(0, 0.16, -0.72); body.add(tail);
  tail.add(mesh(new THREE.CylinderGeometry(0.03, 0.02, 0.35, 5), darkM, 0, -0.12, -0.08, false));
  const legs = [];
  for (const [lx, lz] of [[0.26, 0.48], [-0.26, 0.48], [0.28, -0.45], [-0.28, -0.45]]) {
    const hip = new THREE.Group(); hip.position.set(lx, 0.52, lz);
    hip.add(mesh(new THREE.CylinderGeometry(0.09, 0.06, 0.42, 5), hideM, 0, -0.2, 0, false));
    hip.add(mesh(new THREE.BoxGeometry(0.14, 0.09, 0.16), darkM, 0, -0.44, 0.02, false));
    g.add(hip); legs.push(hip);
  }
  g.userData.anim = {
    legs, head, tail, body, bodyBob: 0.035, cadence: 6, amp: 0.5,
    graze: 0.5, grazeSpeed: 0.4, headDrop: 0.12, tailAmp: 0.25, tailSpeed: 2.5,
  };
  return g;
}
// ---------- southern megafauna ----------
function makeLion(scale = 1) {
  const g = new THREE.Group();
  const fur = furM('lion', 0xc9964c, ['#b48036', '#deb46d', '#a4722c'], { n: 140, rMin: 1.2, rMax: 3.0 });
  const maneM = furM('lion-mane', 0x6f401a, ['#4e2b0e', '#8f5a28', '#5e3616'], { n: 160, rMin: 1.4, rMax: 3.4, roughness: 0.95 });
  const cream = smat(0xf3e2c4, { roughness: 0.88 }), dark = smat(0x20160f, { roughness: 0.2 });
  const body = new THREE.Group(); body.position.set(0, 0.78, 0); g.add(body);
  const torso = mesh(new THREE.CapsuleGeometry(0.42, 0.72, 6, 14).rotateX(Math.PI / 2), fur, 0, 0, 0);
  torso.scale.set(0.95, 0.96, 1.05); body.add(torso);
  body.add(mesh(new THREE.SphereGeometry(0.36, 12, 10), fur, 0, 0.07, 0.52, false)); // muscular chest
  body.add(mesh(new THREE.SphereGeometry(0.32, 12, 10), fur, 0, 0.02, -0.52, false)); // haunches
  const head = new THREE.Group(); head.position.set(0, 0.34, 0.92); body.add(head);
  head.add(mesh(new THREE.SphereGeometry(0.29, 14, 10), fur, 0, 0, 0.02));
  // Layered regal mane ruff
  const maneCore = mesh(new THREE.SphereGeometry(0.41, 14, 10), maneM, 0, 0.02, -0.14, false);
  maneCore.scale.set(1.06, 1.12, 0.82); head.add(maneCore);
  for (let i = 0; i < 14; i++) {
    const a = (i / 14) * Math.PI * 2;
    const tuft = mesh(new THREE.SphereGeometry(i % 2 ? 0.16 : 0.21, 9, 7), maneM,
      Math.cos(a) * 0.33, Math.sin(a) * 0.34, -0.08, false);
    tuft.scale.set(0.95, 0.95, 0.75);
    head.add(tuft);
  }
  const muzzle = mesh(new THREE.SphereGeometry(0.17, 10, 8), cream, 0, -0.07, 0.25, false);
  muzzle.scale.set(1.1, 0.85, 1.05); head.add(muzzle);
  head.add(mesh(new THREE.SphereGeometry(0.06, 8, 6), dark, 0, -0.02, 0.41, false));
  for (const sx of [-1, 1]) {
    head.add(mesh(new THREE.SphereGeometry(0.044, 8, 6), smat(0xd4962a, { roughness: 0.15 }), sx * 0.125, 0.085, 0.24, false));
    head.add(mesh(new THREE.SphereGeometry(0.025, 7, 6), dark, sx * 0.125, 0.085, 0.272, false));
    head.add(mesh(new THREE.SphereGeometry(0.078, 9, 7), fur, sx * 0.24, 0.24, -0.04, false));
  }
  const tail = new THREE.Group(); tail.position.set(0, 0.18, -0.74); body.add(tail);
  tail.add(mesh(new THREE.CylinderGeometry(0.028, 0.04, 0.62, 8), fur, 0, -0.24, -0.06, false));
  const tuftT = mesh(new THREE.SphereGeometry(0.11, 9, 7), maneM, 0, -0.56, -0.08, false);
  tuftT.scale.set(0.85, 1.35, 0.85); tail.add(tuftT);
  const legs = [];
  for (const [lx, lz] of [[0.27, 0.5], [-0.27, 0.5], [0.28, -0.5], [-0.28, -0.5]]) {
    const hip = new THREE.Group(); hip.position.set(lx, 0.58, lz);
    hip.add(mesh(new THREE.CylinderGeometry(0.105, 0.075, 0.6, 10), fur, 0, -0.28, 0, false));
    const paw = mesh(new THREE.SphereGeometry(0.115, 10, 8), cream, 0, -0.57, 0.04, false);
    paw.scale.set(0.95, 0.55, 1.25); hip.add(paw);
    g.add(hip); legs.push(hip);
  }
  g.scale.setScalar(scale);
  g.userData.anim = { legs, head, tail, body, bodyBob: 0.04, cadence: 5, amp: 0.45, graze: 0.5, grazeSpeed: 0.35, headDrop: 0.1, tailAmp: 0.4, tailSpeed: 2.2 };
  return g;
}
function makeWildebeest(scale = 1) {
  const g = new THREE.Group();
  const fur = furM('wildebeest', 0x5b5148, ['#3f3832', '#7a6b5c', '#8a7a68'], { n: 110, rMin: 1, rMax: 2.8 });
  const maneM = furM('wildebeest-mane', 0x2f2a25, ['#1f1b18', '#4a423a', '#3a332c'], { n: 90, rMin: 1, rMax: 2.4 });
  const hornM = mat(0x3a3128), dark = mat(0x1f1a16), cream = mat(0xcfc4ae);
  const body = new THREE.Group(); body.position.set(0, 0.92, 0); g.add(body);
  const torso = mesh(new THREE.SphereGeometry(0.48, 11, 9), fur, 0, 0, 0);
  torso.scale.set(1.02, 0.9, 1.55); body.add(torso);
  body.add(mesh(new THREE.SphereGeometry(0.38, 10, 8), fur, 0, 0.14, 0.55, false));
  // shaggy mane along the neck
  for (let i = 0; i < 5; i++) body.add(mesh(new THREE.ConeGeometry(0.08, 0.24, 4), maneM, 0, 0.34 - i * 0.1, 0.15 + i * 0.12, false));
  const head = new THREE.Group(); head.position.set(0, -0.02, 0.94); body.add(head);
  head.add(mesh(new THREE.SphereGeometry(0.27, 10, 8), fur, 0, 0, 0.08, false));
  head.add(mesh(new THREE.CylinderGeometry(0.15, 0.2, 0.34, 7), fur, 0, -0.07, 0.34, false));
  head.add(mesh(new THREE.BoxGeometry(0.2, 0.09, 0.1), dark, 0, -0.08, 0.5, false));
  head.add(mesh(new THREE.ConeGeometry(0.1, 0.3, 5), maneM, 0, -0.28, 0.2, false)); // beard
  for (const sx of [-1, 1]) {
    head.add(mesh(new THREE.SphereGeometry(0.04, 6, 5), dark, sx * 0.13, 0.08, 0.25, false));
    const ear = mesh(new THREE.ConeGeometry(0.09, 0.22, 5), fur, sx * 0.22, 0.2, 0, false);
    ear.rotation.z = sx * 0.9; head.add(ear);
    const horn = mesh(new THREE.CylinderGeometry(0.035, 0.05, 0.42, 6), hornM, sx * 0.1, 0.28, 0.02, false);
    horn.rotation.z = -sx * 0.7; horn.rotation.x = 0.3; head.add(horn);
    const hook = mesh(new THREE.CylinderGeometry(0.025, 0.035, 0.22, 5), hornM, sx * 0.25, 0.48, 0.02, false);
    hook.rotation.z = sx * 0.8; head.add(hook);
  }
  const tail = new THREE.Group(); tail.position.set(0, 0.24, -0.78); body.add(tail);
  tail.add(mesh(new THREE.CylinderGeometry(0.035, 0.05, 0.65, 6), fur, 0, -0.25, -0.05, false));
  tail.add(mesh(new THREE.ConeGeometry(0.1, 0.3, 5), maneM, 0, -0.6, -0.06, false));
  const legs = [];
  for (const [lx, lz] of [[0.28, 0.52], [-0.28, 0.52], [0.3, -0.52], [-0.3, -0.52]]) {
    const hip = new THREE.Group(); hip.position.set(lx, 0.68, lz);
    hip.add(mesh(new THREE.CylinderGeometry(0.09, 0.065, 0.72, 7), fur, 0, -0.32, 0, false));
    hip.add(mesh(new THREE.BoxGeometry(0.16, 0.1, 0.2), dark, 0, -0.7, 0.03, false));
    g.add(hip); legs.push(hip);
  }
  g.scale.setScalar(scale);
  g.userData.anim = { legs, head, tail, body, bodyBob: 0.035, cadence: 6, amp: 0.5, graze: 0.6, grazeSpeed: 0.4, headDrop: 0.14, tailAmp: 0.35, tailSpeed: 2.6 };
  return g;
}
function makeGiraffe(scale = 1) {
  const g = new THREE.Group();
  // Procedural reticulated giraffe coat instead of floating spheres
  const fur = furM('giraffe-retic', 0xefe0b8, ['#9e5b20', '#b86c28', '#844818'], { pattern: 'giraffe' });
  const maneM = smat(0x6e3e18, { roughness: 0.92 }), cream = smat(0xf4e6c8, { roughness: 0.88 }), dark = smat(0x221914, { roughness: 0.18 }), hornM = smat(0x6b4d32);
  const body = new THREE.Group(); body.position.set(0, 1.75, 0); g.add(body);
  const torso = mesh(new THREE.CapsuleGeometry(0.46, 0.68, 6, 14).rotateX(Math.PI / 2), fur, 0, 0, 0);
  torso.scale.set(0.95, 0.95, 1.08); body.add(torso);
  body.add(mesh(new THREE.SphereGeometry(0.38, 12, 9), fur, 0, 0.16, 0.54, false)); // high withers
  const neck = new THREE.Group(); neck.position.set(0, 0.15, 0.58); neck.rotation.x = -0.18; body.add(neck);
  neck.add(mesh(new THREE.CylinderGeometry(0.145, 0.25, 1.65, 10), fur, 0, 0.82, 0));
  // Short upright mane along the back of the neck
  neck.add(mesh(new THREE.BoxGeometry(0.05, 1.38, 0.09), maneM, 0, 0.82, -0.19, false));
  const head = new THREE.Group(); head.position.set(0, 1.66, 0.03); neck.add(head);
  const skull = mesh(new THREE.SphereGeometry(0.21, 12, 9), fur, 0, 0, 0.06);
  skull.scale.set(0.9, 0.95, 1.25); head.add(skull);
  head.add(mesh(new THREE.SphereGeometry(0.135, 10, 8), cream, 0, -0.06, 0.26, false));
  head.add(mesh(new THREE.SphereGeometry(0.052, 8, 6), dark, 0, -0.045, 0.37, false));
  for (const sx of [-1, 1]) {
    head.add(mesh(new THREE.SphereGeometry(0.042, 8, 6), dark, sx * 0.11, 0.08, 0.2, false));
    const ear = mesh(new THREE.ConeGeometry(0.068, 0.22, 7), fur, sx * 0.18, 0.15, -0.02, false);
    ear.rotation.z = sx * 0.85; head.add(ear);
    const oss = mesh(new THREE.CylinderGeometry(0.024, 0.034, 0.26, 7), hornM, sx * 0.08, 0.24, 0, false);
    oss.rotation.z = -sx * 0.18; head.add(oss);
    head.add(mesh(new THREE.SphereGeometry(0.052, 8, 6), maneM, sx * 0.085, 0.37, 0, false));
  }
  const tail = new THREE.Group(); tail.position.set(0, 0.12, -0.74); body.add(tail);
  tail.add(mesh(new THREE.CylinderGeometry(0.024, 0.038, 0.78, 7), fur, 0, -0.32, -0.04, false));
  tail.add(mesh(new THREE.ConeGeometry(0.08, 0.24, 7), maneM, 0, -0.72, -0.05, false));
  const legs = [];
  for (const [lx, lz] of [[0.23, 0.48], [-0.23, 0.48], [0.24, -0.48], [-0.24, -0.48]]) {
    const hip = new THREE.Group(); hip.position.set(lx, 1.22, lz);
    hip.add(mesh(new THREE.CylinderGeometry(0.082, 0.052, 1.18, 8), fur, 0, -0.56, 0, false));
    hip.add(mesh(new THREE.CylinderGeometry(0.065, 0.082, 0.11, 8), dark, 0, -1.16, 0.01, false));
    g.add(hip); legs.push(hip);
  }
  g.scale.setScalar(scale);
  g.userData.anim = { legs, head, tail, body, bodyBob: 0.035, cadence: 4, amp: 0.4, graze: 0.35, grazeSpeed: 0.2, headDrop: 0.08, tailAmp: 0.3, tailSpeed: 1.8 };
  return g;
}
function makeRhino(scale = 1) {
  const g = new THREE.Group();
  const hide = furM('rhino', 0x86867e, ['#6b6b64', '#a4a49b', '#797970'], { n: 130, rMin: 1.2, rMax: 3.0, roughness: 0.92 });
  const foldM = smat(0x6e6e67, { roughness: 0.94 });
  const hornM = smat(0xdfd4b2, { roughness: 0.58 }), dark = smat(0x26221e, { roughness: 0.3 });
  const body = new THREE.Group(); body.position.set(0, 0.95, 0); g.add(body);
  const torso = mesh(new THREE.CapsuleGeometry(0.52, 0.68, 6, 14).rotateX(Math.PI / 2), hide, 0, 0, 0);
  torso.scale.set(1.06, 0.96, 1.08); body.add(torso);
  // Iconic armored shoulder & haunch hide folds
  body.add(mesh(new THREE.TorusGeometry(0.51, 0.055, 6, 16), foldM, 0, 0.02, 0.32, false));
  body.add(mesh(new THREE.TorusGeometry(0.49, 0.05, 6, 16), foldM, 0, 0.01, -0.34, false));
  const head = new THREE.Group(); head.position.set(0, -0.02, 0.78); body.add(head);
  head.add(mesh(new THREE.SphereGeometry(0.32, 12, 10), hide, 0, 0, 0.08, false));
  head.add(mesh(new THREE.CylinderGeometry(0.18, 0.25, 0.38, 10).rotateX(Math.PI / 2), hide, 0, -0.06, 0.36, false));
  const horn = mesh(new THREE.ConeGeometry(0.105, 0.54, 9), hornM, 0, 0.05, 0.54, false);
  horn.rotation.x = Math.PI / 2 - 0.55; head.add(horn);
  const horn2 = mesh(new THREE.ConeGeometry(0.072, 0.28, 8), hornM, 0, 0.19, 0.40, false);
  horn2.rotation.x = Math.PI / 2 - 0.85; head.add(horn2);
  for (const sx of [-1, 1]) {
    head.add(mesh(new THREE.SphereGeometry(0.04, 8, 6), dark, sx * 0.16, 0.09, 0.28, false));
    const ear = mesh(new THREE.ConeGeometry(0.078, 0.22, 7), hide, sx * 0.24, 0.22, -0.02, false);
    ear.rotation.z = sx * 0.8; head.add(ear);
  }
  const tail = new THREE.Group(); tail.position.set(0, 0.1, -0.76); body.add(tail);
  tail.add(mesh(new THREE.CylinderGeometry(0.032, 0.048, 0.52, 7), hide, 0, -0.22, -0.04, false));
  const legs = [];
  for (const [lx, lz] of [[0.3, 0.48], [-0.3, 0.48], [0.31, -0.48], [-0.31, -0.48]]) {
    const hip = new THREE.Group(); hip.position.set(lx, 0.62, lz);
    hip.add(mesh(new THREE.CylinderGeometry(0.135, 0.105, 0.56, 10), hide, 0, -0.25, 0, false));
    hip.add(mesh(new THREE.CylinderGeometry(0.115, 0.135, 0.11, 10), dark, 0, -0.55, 0.02, false));
    g.add(hip); legs.push(hip);
  }
  g.scale.setScalar(scale);
  g.userData.anim = { legs, head, tail, body, bodyBob: 0.03, cadence: 5, amp: 0.4, graze: 0.45, grazeSpeed: 0.3, headDrop: 0.1, tailAmp: 0.3, tailSpeed: 2 };
  return g;
}
// Shared smooth curved elephant trunk + ivory tusk geometries
const _elephantTrunkGeo = (() => {
  const curve = new THREE.CatmullRomCurve3([
    V3(0, -0.06, 0.28), V3(0, -0.34, 0.46), V3(0, -0.68, 0.52), V3(0, -0.92, 0.44), V3(0, -0.98, 0.56),
  ]);
  const geo = new THREE.TubeGeometry(curve, 14, 0.12, 9, false);
  const p = geo.attributes.position;
  for (let i = 0; i < p.count; i++) {
    const y = p.getY(i);
    const t = THREE.MathUtils.clamp((-y - 0.06) / 0.94, 0, 1);
    const shrink = 1.0 - t * 0.55;
    const cx = 0, cy = y, cz = 0.28 + Math.sin(t * Math.PI * 0.7) * 0.24;
    p.setXYZ(i, (p.getX(i) - cx) * shrink + cx, cy, (p.getZ(i) - cz) * shrink + cz);
  }
  geo.computeVertexNormals();
  return geo;
})();
function makeElephant(scale = 1) {
  const g = new THREE.Group();
  const hide = furM('elephant', 0x83848c, ['#686970', '#9f9fa8', '#75767e'], { n: 150, rMin: 1.2, rMax: 3.2, roughness: 0.92 });
  const cream = smat(0xefe6d0, { roughness: 0.65 }), dark = smat(0x221f1f, { roughness: 0.15 }), tuskM = smat(0xf6eedc, { roughness: 0.35 });
  const body = new THREE.Group(); body.position.set(0, 1.32, 0); g.add(body);
  const torso = mesh(new THREE.CapsuleGeometry(0.64, 0.78, 7, 16).rotateX(Math.PI / 2), hide, 0, 0, 0);
  torso.scale.set(1.06, 1.0, 1.08); body.add(torso);
  body.add(mesh(new THREE.SphereGeometry(0.52, 14, 10), hide, 0, 0.16, 0.56, false));
  const head = new THREE.Group(); head.position.set(0, 0.18, 0.96); body.add(head);
  head.add(mesh(new THREE.SphereGeometry(0.41, 14, 11), hide, 0, 0.04, 0));
  for (const sx of [-1, 1]) {
    const ear = mesh(new THREE.SphereGeometry(0.42, 12, 10), hide, sx * 0.42, 0.08, -0.06, false);
    ear.scale.set(0.18, 1.18, 0.94); ear.rotation.y = -sx * 0.3; head.add(ear);
    head.add(mesh(new THREE.SphereGeometry(0.046, 8, 6), dark, sx * 0.18, 0.12, 0.3, false));
    // Curved ivory tusks
    const tCurve = new THREE.CatmullRomCurve3([V3(sx * 0.16, -0.14, 0.24), V3(sx * 0.22, -0.34, 0.46), V3(sx * 0.24, -0.26, 0.72)]);
    head.add(mesh(new THREE.TubeGeometry(tCurve, 8, 0.042, 7, false), tuskM, 0, 0, 0, false));
  }
  head.add(mesh(_elephantTrunkGeo, hide, 0, 0, 0, false));
  const tail = new THREE.Group(); tail.position.set(0, 0.1, -0.96); body.add(tail);
  tail.add(mesh(new THREE.CylinderGeometry(0.03, 0.048, 0.6, 7), hide, 0, -0.24, -0.04, false));
  tail.add(mesh(new THREE.ConeGeometry(0.06, 0.18, 6), dark, 0, -0.56, -0.05, false));
  const legs = [];
  for (const [lx, lz] of [[0.34, 0.52], [-0.34, 0.52], [0.35, -0.52], [-0.35, -0.52]]) {
    const hip = new THREE.Group(); hip.position.set(lx, 0.84, lz);
    hip.add(mesh(new THREE.CylinderGeometry(0.17, 0.15, 0.8, 10), hide, 0, -0.36, 0, false));
    hip.add(mesh(new THREE.CylinderGeometry(0.155, 0.17, 0.12, 10), hide, 0, -0.76, 0.02, false));
    for (let k = -1; k <= 1; k++)
      hip.add(mesh(new THREE.SphereGeometry(0.042, 6, 5), cream, k * 0.07, -0.8, 0.14, false)); // toenails
    g.add(hip); legs.push(hip);
  }
  g.scale.setScalar(scale);
  g.userData.anim = { legs, head, tail, body, bodyBob: 0.03, cadence: 4, amp: 0.35, graze: 0.45, grazeSpeed: 0.25, headDrop: 0.12, tailAmp: 0.3, tailSpeed: 1.8 };
  return g;
}
function makeTiger(scale = 1) {
  const g = new THREE.Group();
  // Real striped tiger fur canvas texture instead of floating boxes!
  const fur = furM('tiger-striped', 0xdf7b24, ['#c46016', '#f29e44', '#b05212'], { pattern: 'stripes', stripeColor: '#1e120a', n: 120 });
  const stripe = smat(0x22140c, { roughness: 0.9 }), cream = smat(0xf6ead4, { roughness: 0.88 }), dark = smat(0x1b120d, { roughness: 0.15 });
  const body = new THREE.Group(); body.position.set(0, 0.82, 0); g.add(body);
  const torso = mesh(new THREE.CapsuleGeometry(0.42, 0.74, 6, 14).rotateX(Math.PI / 2), fur, 0, 0, 0);
  torso.scale.set(0.96, 0.94, 1.06); body.add(torso);
  body.add(mesh(new THREE.SphereGeometry(0.32, 12, 10), fur, 0, 0.06, 0.56, false));
  body.add(mesh(new THREE.SphereGeometry(0.28, 10, 8), cream, 0, -0.18, 0.18, false)); // pale belly
  const head = new THREE.Group(); head.position.set(0, 0.32, 0.9); body.add(head);
  head.add(mesh(new THREE.SphereGeometry(0.29, 14, 10), fur, 0, 0, 0));
  const cheekL = mesh(new THREE.SphereGeometry(0.15, 10, 8), cream, 0.19, -0.06, 0.08, false);
  const cheekR = mesh(new THREE.SphereGeometry(0.15, 10, 8), cream, -0.19, -0.06, 0.08, false);
  cheekL.scale.set(0.8, 0.7, 0.85); cheekR.scale.set(0.8, 0.7, 0.85); head.add(cheekL, cheekR);
  head.add(mesh(new THREE.SphereGeometry(0.17, 10, 8), cream, 0, -0.07, 0.24, false));
  head.add(mesh(new THREE.SphereGeometry(0.055, 8, 6), smat(0xd4786e, { roughness: 0.45 }), 0, -0.03, 0.4, false)); // pink-dark nose
  for (const sx of [-1, 1]) {
    head.add(mesh(new THREE.SphereGeometry(0.044, 8, 6), smat(0xe5ad32, { roughness: 0.12 }), sx * 0.12, 0.085, 0.22, false));
    head.add(mesh(new THREE.SphereGeometry(0.024, 6, 5), dark, sx * 0.12, 0.085, 0.252, false));
    const ear = mesh(new THREE.SphereGeometry(0.095, 9, 7), fur, sx * 0.22, 0.22, -0.02, false);
    ear.scale.set(0.85, 0.85, 0.4); head.add(ear);
  }
  const tail = new THREE.Group(); tail.position.set(0, 0.2, -0.76); body.add(tail);
  tail.add(mesh(new THREE.CylinderGeometry(0.034, 0.048, 0.94, 8), fur, 0, -0.32, -0.05, false));
  for (let i = 0; i < 4; i++) tail.add(mesh(new THREE.TorusGeometry(0.044, 0.014, 5, 10).rotateX(Math.PI / 2), stripe, 0, -0.12 - i * 0.2, -0.05, false));
  tail.add(mesh(new THREE.SphereGeometry(0.065, 8, 6), stripe, 0, -0.78, -0.05, false));
  const legs = [];
  for (const [lx, lz] of [[0.26, 0.5], [-0.26, 0.5], [0.28, -0.5], [-0.28, -0.5]]) {
    const hip = new THREE.Group(); hip.position.set(lx, 0.62, lz);
    hip.add(mesh(new THREE.CylinderGeometry(0.095, 0.07, 0.6, 9), fur, 0, -0.3, 0, false));
    const paw = mesh(new THREE.SphereGeometry(0.105, 9, 7), cream, 0, -0.6, 0.04, false);
    paw.scale.set(0.95, 0.55, 1.25); hip.add(paw);
    g.add(hip); legs.push(hip);
  }
  g.scale.setScalar(scale);
  g.userData.anim = { legs, head, tail, body, bodyBob: 0.04, cadence: 5.5, amp: 0.5, graze: 0.35, grazeSpeed: 0.25, headDrop: 0.08, tailAmp: 0.45, tailSpeed: 2.4 };
  return g;
}
function makeMonkey(scale = 1) {
  const g = new THREE.Group();
  const fur = furM('monkey', 0x7a5230, ['#5f3d22', '#9a6b45', '#6b4a2f'], { n: 90, rMin: 1, rMax: 2.6 });
  const face = mat(0xe8c9a0), dark = mat(0x241a12), pink = mat(0xd98a7a);
  const body = new THREE.Group(); body.position.set(0, 0.72, 0); g.add(body);
  body.add(mesh(new THREE.SphereGeometry(0.24, 10, 8), fur, 0, 0, 0));
  body.add(mesh(new THREE.SphereGeometry(0.16, 8, 6), face, 0, 0.02, 0.16, false));
  const head = new THREE.Group(); head.position.set(0, 0.32, 0.04); body.add(head);
  head.add(mesh(new THREE.SphereGeometry(0.2, 10, 8), fur, 0, 0, 0));
  head.add(mesh(new THREE.SphereGeometry(0.14, 8, 6), face, 0, -0.03, 0.14, false));
  head.add(mesh(new THREE.SphereGeometry(0.04, 6, 5), dark, 0, -0.02, 0.26, false));
  for (const sx of [-1, 1]) {
    head.add(mesh(new THREE.SphereGeometry(0.035, 6, 5), dark, sx * 0.08, 0.05, 0.16, false));
    head.add(mesh(new THREE.SphereGeometry(0.075, 7, 6), fur, sx * 0.18, 0.04, 0, false));
  }
  for (const sx of [-1, 1]) {
    const arm = mesh(new THREE.CylinderGeometry(0.05, 0.04, 0.42, 6), fur, sx * 0.22, 0.02, 0.03, false);
    arm.rotation.z = sx * 0.35; body.add(arm);
    body.add(mesh(new THREE.SphereGeometry(0.055, 6, 5), face, sx * 0.28, -0.2, 0.06, false));
  }
  const tail = new THREE.Group(); tail.position.set(0, 0.02, -0.2); body.add(tail);
  tail.add(mesh(new THREE.CylinderGeometry(0.025, 0.04, 0.65, 6), fur, 0, 0.15, -0.25, false));
  const curl = mesh(new THREE.TorusGeometry(0.16, 0.025, 5, 10, Math.PI * 1.3), fur, 0, 0.42, -0.45, false);
  curl.rotation.x = Math.PI / 2; tail.add(curl);
  const legs = [];
  for (const sx of [-1, 1]) {
    const hip = new THREE.Group(); hip.position.set(sx * 0.12, 0.52, 0.02);
    hip.add(mesh(new THREE.CylinderGeometry(0.05, 0.04, 0.35, 6), fur, 0, -0.17, 0, false));
    hip.add(mesh(new THREE.BoxGeometry(0.1, 0.06, 0.16), face, 0, -0.36, 0.04, false));
    g.add(hip); legs.push(hip);
  }
  g.scale.setScalar(scale);
  g.userData.anim = { legs, head, tail, body, bodyBob: 0.03, cadence: 7, amp: 0.4, graze: 0.2, grazeSpeed: 0.8, headDrop: 0.04, tailAmp: 0.5, tailSpeed: 3 };
  return g;
}
function makeCrocodile(scale = 1) {
  const g = new THREE.Group();
  const hide = furM('crocodile', 0x3b6742, ['#26492d', '#588550', '#447448'], { n: 150, rMin: 1.2, rMax: 2.8, roughness: 0.72 });
  const belly = smat(0xc1b67f, { roughness: 0.8 }), dark = smat(0x1a261a, { roughness: 0.45 }), tooth = smat(0xf6efe0, { roughness: 0.35 });
  const body = new THREE.Group(); body.position.set(0, 0.24, 0); g.add(body);
  const torso = mesh(new THREE.CapsuleGeometry(0.32, 0.92, 6, 12).rotateX(Math.PI / 2), hide, 0, 0, 0);
  torso.scale.set(1.12, 0.62, 1.15); body.add(torso);
  const crocBelly = mesh(new THREE.SphereGeometry(0.24, 10, 8), belly, 0, -0.15, 0.08, false);
  crocBelly.scale.set(1.0, 0.55, 2.0); body.add(crocBelly);
  const head = new THREE.Group(); head.position.set(0, 0.03, 0.76); body.add(head);
  const skull = mesh(new THREE.SphereGeometry(0.22, 10, 8), hide, 0, 0.03, -0.02, false);
  skull.scale.set(1.05, 0.65, 1.15); head.add(skull);
  // Tapered sculpted snout (upper + lower jaw)
  const upperJaw = mesh(new THREE.CylinderGeometry(0.11, 0.19, 0.64, 8).rotateX(Math.PI / 2), hide, 0, 0.02, 0.34, false);
  upperJaw.scale.set(1.05, 0.56, 1.0); head.add(upperJaw);
  const lowerJaw = mesh(new THREE.CylinderGeometry(0.095, 0.16, 0.58, 8).rotateX(Math.PI / 2), belly, 0, -0.08, 0.32, false);
  lowerJaw.scale.set(1.0, 0.42, 1.0); head.add(lowerJaw);
  for (let i = 0; i < 5; i++) {
    for (const sx of [-1, 1]) head.add(mesh(new THREE.ConeGeometry(0.02, 0.075, 5), tooth, sx * (0.14 - i * 0.012), -0.045, 0.12 + i * 0.1, false));
  }
  for (const sx of [-1, 1]) {
    head.add(mesh(new THREE.SphereGeometry(0.052, 8, 6), hide, sx * 0.11, 0.12, 0.02, false)); // eye ridge
    head.add(mesh(new THREE.SphereGeometry(0.034, 8, 6), smat(0xd4b632, { roughness: 0.12 }), sx * 0.125, 0.135, 0.05, false));
  }
  const tail = new THREE.Group(); tail.position.set(0, 0, -0.68); body.add(tail);
  const tailCone = mesh(new THREE.ConeGeometry(0.22, 1.35, 9), hide, 0, -0.01, -0.58, false);
  tailCone.rotation.x = -Math.PI / 2; tailCone.scale.set(0.85, 1.0, 0.65); tail.add(tailCone);
  // Armored dorsal scutes along back and tail
  for (let i = 0; i < 7; i++) {
    for (const sx of [-0.09, 0.09])
      body.add(mesh(new THREE.ConeGeometry(0.045, 0.11, 4), dark, sx, 0.19, -0.56 + i * 0.19, false));
  }
  for (let i = 0; i < 5; i++)
    tail.add(mesh(new THREE.ConeGeometry(0.04, 0.13 - i * 0.015, 4), dark, 0, 0.14 - i * 0.02, -0.15 - i * 0.22, false));
  const legs = [];
  for (const [lx, lz] of [[0.3, 0.36], [-0.3, 0.36], [0.3, -0.36], [-0.3, -0.36]]) {
    const hip = new THREE.Group(); hip.position.set(lx, 0.14, lz);
    hip.add(mesh(new THREE.CylinderGeometry(0.062, 0.05, 0.3, 7), hide, 0, -0.12, 0, false));
    const foot = mesh(new THREE.SphereGeometry(0.09, 8, 6), hide, 0, -0.26, 0.04, false);
    foot.scale.set(1.15, 0.35, 1.35); hip.add(foot);
    g.add(hip); legs.push(hip);
  }
  g.scale.setScalar(scale);
  g.userData.anim = { legs, head, tail, body, bodyBob: 0.02, cadence: 5, amp: 0.3, graze: 0.1, grazeSpeed: 0.4, headDrop: 0.02, tailAmp: 0.55, tailSpeed: 2.2 };
  return g;
}
function makeHippo(scale = 1) {
  const g = new THREE.Group();
  const hide = furM('hippo', 0x80727e, ['#665964', '#9d8f9b', '#746672'], { n: 130, rMin: 1.2, rMax: 3.0, roughness: 0.72 });
  const pink = smat(0xdca9a0, { roughness: 0.65 }), dark = smat(0x261e22, { roughness: 0.15 }), cream = smat(0xf2e6cc, { roughness: 0.45 });
  const body = new THREE.Group(); body.position.set(0, 0.72, 0); g.add(body);
  const torso = mesh(new THREE.CapsuleGeometry(0.58, 0.68, 6, 14).rotateX(Math.PI / 2), hide, 0, 0, 0);
  torso.scale.set(1.08, 0.92, 1.08); body.add(torso);
  const head = new THREE.Group(); head.position.set(0, 0.18, 0.76); body.add(head);
  head.add(mesh(new THREE.SphereGeometry(0.4, 14, 10), hide, 0, 0.02, 0));
  // Broad sculpted hippo muzzle with nostril bumps & ivory tusks
  const snout = mesh(new THREE.CapsuleGeometry(0.22, 0.24, 5, 10).rotateZ(Math.PI / 2), hide, 0, -0.09, 0.38, false);
  snout.scale.set(1.0, 0.82, 1.05); head.add(snout);
  const jaw = mesh(new THREE.CapsuleGeometry(0.18, 0.2, 5, 8).rotateZ(Math.PI / 2), pink, 0, -0.22, 0.35, false);
  jaw.scale.set(1.0, 0.55, 0.95); head.add(jaw);
  for (const sx of [-1, 1]) {
    head.add(mesh(new THREE.SphereGeometry(0.044, 8, 6), dark, sx * 0.17, 0.14, 0.3, false));
    const hEar = mesh(new THREE.SphereGeometry(0.068, 8, 6), hide, sx * 0.26, 0.31, -0.04, false);
    hEar.scale.set(0.85, 0.85, 0.45); head.add(hEar);
    head.add(mesh(new THREE.SphereGeometry(0.045, 7, 5), dark, sx * 0.11, 0.02, 0.54, false)); // nostril
    head.add(mesh(new THREE.ConeGeometry(0.03, 0.11, 6), cream, sx * 0.16, -0.17, 0.44, false)); // lower tusk
  }
  const tail = new THREE.Group(); tail.position.set(0, 0.1, -0.88); body.add(tail);
  tail.add(mesh(new THREE.ConeGeometry(0.055, 0.3, 7), hide, 0, -0.12, -0.04, false));
  const legs = [];
  for (const [lx, lz] of [[0.32, 0.48], [-0.32, 0.48], [0.33, -0.48], [-0.33, -0.48]]) {
    const hip = new THREE.Group(); hip.position.set(lx, 0.55, lz);
    hip.add(mesh(new THREE.CylinderGeometry(0.14, 0.115, 0.48, 9), hide, 0, -0.22, 0, false));
    hip.add(mesh(new THREE.CylinderGeometry(0.12, 0.135, 0.1, 9), cream, 0, -0.47, 0.02, false));
    g.add(hip); legs.push(hip);
  }
  g.scale.setScalar(scale);
  g.userData.anim = { legs, head, tail, body, bodyBob: 0.03, cadence: 4.5, amp: 0.35, graze: 0.35, grazeSpeed: 0.3, headDrop: 0.08, tailAmp: 0.3, tailSpeed: 2 };
  return g;
}
function makeImpala(scale = 1) {
  return makeDeer({ key: 'impala', base: 0xc99a5a, tones: ['#b8854a', '#e8c98a', '#f3e9dc'], antlers: false, scale: 0.72 * scale });
}
function makeHare(base = 0xc9a070, tones = ['#b9885a', '#f3e9dc']) {
  const g = new THREE.Group();
  const fur = furM('hare' + base, base, tones, { n: 55, rMin: 1, rMax: 2.2, aMax: 0.25 });
  const creamM = mat(0xf3e9dc), darkM = mat(0x2a211b), pinkM = mat(0xe8a9a0);
  const body = new THREE.Group(); body.position.set(0, 0.5, 0); g.add(body);
  const torso = mesh(new THREE.SphereGeometry(0.28, 10, 8), fur, 0, 0, 0);
  torso.scale.set(0.95, 0.9, 1.25); body.add(torso);
  const head = new THREE.Group(); head.position.set(0, 0.22, 0.28); body.add(head);
  head.add(mesh(new THREE.SphereGeometry(0.18, 9, 7), fur, 0, 0, 0));
  head.add(mesh(new THREE.SphereGeometry(0.1, 7, 6), creamM, 0, -0.04, 0.16, false));
  head.add(mesh(new THREE.SphereGeometry(0.035, 6, 5), pinkM, 0, -0.01, 0.25, false));
  const ears = [], earBase = [];
  for (const sx of [-1, 1]) {
    head.add(mesh(new THREE.SphereGeometry(0.03, 6, 5), darkM, sx * 0.1, 0.06, 0.12, false));
    const ear = new THREE.Group(); ear.position.set(sx * 0.08, 0.13, -0.02); head.add(ear);
    ear.add(mesh(new THREE.CapsuleGeometry(0.055, 0.32, 3, 6), fur, 0, 0.2, 0, false));
    ear.add(mesh(new THREE.CapsuleGeometry(0.028, 0.26, 3, 5), pinkM, 0, 0.2, 0.03, false));
    ear.rotation.z = sx * 0.15; ear.rotation.x = -0.12;
    ears.push(ear); earBase.push(ear.rotation.z);
  }
  const tail = new THREE.Group(); tail.position.set(0, 0.08, -0.3); body.add(tail);
  tail.add(mesh(new THREE.SphereGeometry(0.1, 7, 6), creamM, 0, 0, 0, false));
  const legs = [];
  for (const [lx, lz] of [[0.14, 0.18], [-0.14, 0.18], [0.16, -0.2], [-0.16, -0.2]]) {
    const hip = new THREE.Group(); hip.position.set(lx, 0.38, lz);
    hip.add(mesh(new THREE.CylinderGeometry(0.04, 0.035, 0.25, 5), fur, 0, -0.13, 0, false));
    hip.add(mesh(new THREE.BoxGeometry(0.09, 0.06, 0.14), creamM, 0, -0.26, 0.03, false));
    g.add(hip); legs.push(hip);
  }
  g.userData.anim = {
    legs, head, tail, ears, earBase, body, bodyBob: 0.1, cadence: 8, amp: 0.65,
    graze: 0.45, grazeSpeed: 1.4, headDrop: 0.06, tailAmp: 0.15, tailSpeed: 3.5,
  };
  return g;
}
function makeFennec() {
  const g = new THREE.Group();
  const fur = furM('fennec', 0xe3b77a, ['#c99758', '#f3e2b8', '#6e4e30'], { n: 70, rMin: 1, rMax: 2.4, aMax: 0.3 });
  const creamM = mat(0xf3e9dc), darkM = mat(0x2a211b), pinkM = mat(0xd98f86);
  const body = new THREE.Group(); body.position.set(0, 0.56, 0); g.add(body);
  const torso = mesh(new THREE.SphereGeometry(0.3, 10, 8), fur, 0, 0, 0);
  torso.scale.set(0.85, 0.8, 1.3); body.add(torso);
  const head = new THREE.Group(); head.position.set(0, 0.22, 0.33); body.add(head);
  head.add(mesh(new THREE.SphereGeometry(0.22, 10, 8), fur, 0, 0, 0));
  head.add(mesh(new THREE.SphereGeometry(0.12, 8, 6), creamM, 0, -0.06, 0.18, false));
  head.add(mesh(new THREE.SphereGeometry(0.04, 6, 5), darkM, 0, -0.035, 0.29, false));
  const ears = [], earBase = [];
  for (const sx of [-1, 1]) {
    head.add(mesh(new THREE.SphereGeometry(0.035, 6, 5), darkM, sx * 0.12, 0.07, 0.14, false));
    const ear = new THREE.Group(); ear.position.set(sx * 0.14, 0.14, 0); head.add(ear);
    const outer = mesh(new THREE.ConeGeometry(0.13, 0.55, 5), fur, 0, 0.25, 0, false);
    outer.rotation.z = -sx * 0.12; ear.add(outer);
    const inner = mesh(new THREE.ConeGeometry(0.075, 0.4, 5), pinkM, 0, 0.24, 0.035, false);
    inner.rotation.z = -sx * 0.12; ear.add(inner);
    ear.rotation.z = sx * 0.18;
    ears.push(ear); earBase.push(ear.rotation.z);
  }
  const tail = new THREE.Group(); tail.position.set(0, 0.12, -0.35); body.add(tail);
  tail.add(mesh(new THREE.CapsuleGeometry(0.085, 0.42, 3, 7), fur, 0, -0.22, -0.05, false));
  tail.add(mesh(new THREE.SphereGeometry(0.09, 7, 6), creamM, 0, -0.45, -0.05, false));
  const legs = [];
  for (const [lx, lz] of [[0.16, 0.2], [-0.16, 0.2], [0.16, -0.22], [-0.16, -0.22]]) {
    const hip = new THREE.Group(); hip.position.set(lx, 0.42, lz);
    hip.add(mesh(new THREE.CylinderGeometry(0.045, 0.038, 0.34, 5), fur, 0, -0.17, 0, false));
    hip.add(mesh(new THREE.BoxGeometry(0.1, 0.06, 0.15), darkM, 0, -0.35, 0.03, false));
    g.add(hip); legs.push(hip);
  }
  g.userData.anim = {
    legs, head, tail, ears, earBase, body, bodyBob: 0.035, cadence: 7, amp: 0.55,
    graze: 0.4, grazeSpeed: 1.0, headDrop: 0.06, tailAmp: 0.35, tailSpeed: 2.8,
  };
  return g;
}
function makeEmberLizard() {
  const g = new THREE.Group();
  const hideM = furM('ember-lizard', 0x4a3a32, ['#2e2420', '#7a4a32', '#d96a2f'], { n: 65, rMin: 1, rMax: 2.2, aMax: 0.35 });
  const emberM = mat(0xff7a3d, { emissive: 0xff4a1a, emissiveIntensity: 0.8 });
  const darkM = mat(0x221a16);
  const body = new THREE.Group(); body.position.set(0, 0.24, 0); g.add(body);
  const torso = mesh(new THREE.SphereGeometry(0.3, 10, 7), hideM, 0, 0, 0);
  torso.scale.set(1.1, 0.52, 1.65); body.add(torso);
  const head = new THREE.Group(); head.position.set(0, 0.03, 0.52); body.add(head);
  const skull = mesh(new THREE.SphereGeometry(0.2, 9, 7), hideM, 0, 0, 0);
  skull.scale.set(0.95, 0.7, 1.1); head.add(skull);
  for (const sx of [-1, 1]) head.add(mesh(new THREE.SphereGeometry(0.038, 6, 5), emberM, sx * 0.11, 0.08, 0.12, false));
  const tail = new THREE.Group(); tail.position.set(0, 0, -0.45); body.add(tail);
  tail.add(mesh(new THREE.CylinderGeometry(0.11, 0.04, 0.85, 6), hideM, 0, 0, -0.4, false));
  for (let i = 0; i < 3; i++) body.add(mesh(new THREE.ConeGeometry(0.045, 0.18, 4), emberM, 0, 0.22, 0.25 - i * 0.24, false));
  const legs = [];
  for (const [lx, lz] of [[0.38, 0.3], [-0.38, 0.3], [0.38, -0.28], [-0.38, -0.28]]) {
    const hip = new THREE.Group(); hip.position.set(lx, 0.18, lz);
    hip.add(mesh(new THREE.BoxGeometry(0.3, 0.07, 0.1), hideM, lx > 0 ? 0.13 : -0.13, 0, 0, false));
    hip.add(mesh(new THREE.BoxGeometry(0.11, 0.055, 0.18), darkM, lx > 0 ? 0.28 : -0.28, 0, 0.04, false));
    g.add(hip); legs.push(hip);
  }
  g.userData.anim = {
    legs, head, tail, body, legAxis: 'z', bodyBob: 0.02, cadence: 11, amp: 0.45,
    graze: 0.1, grazeSpeed: 1.8, tailAmp: 0.65, tailSpeed: 4,
  };
  return g;
}
function makeSeaTurtle() {
  const g = new THREE.Group();
  const shellM = mat(0x3f9a6b, { roughness: 0.8 }), rimM = mat(0x2f6e4f), skinM = mat(0x7da88a);
  const creamM = mat(0xd9e6c8);
  const shell = mesh(new THREE.SphereGeometry(0.6, 12, 7, 0, Math.PI * 2, 0, Math.PI / 2), shellM, 0, 0.18, 0);
  shell.scale.set(1, 0.45, 1.25); g.add(shell);
  const rim = mesh(new THREE.TorusGeometry(0.55, 0.06, 5, 12), rimM, 0, 0.18, 0, false);
  rim.rotation.x = Math.PI / 2; rim.scale.z = 1.2; g.add(rim);
  const belly = mesh(new THREE.SphereGeometry(0.5, 10, 6), creamM, 0, 0.14, 0, false);
  belly.scale.set(1, 0.22, 1.2); g.add(belly);
  for (const [x, z] of [[-0.2, 0.2], [0.2, 0.1], [-0.1, -0.3], [0.24, -0.35]])
    g.add(mesh(new THREE.BoxGeometry(0.22, 0.035, 0.18), rimM, x, 0.42, z, false)); // shell scutes
  const head = new THREE.Group(); head.position.set(0, 0.2, 0.62); g.add(head);
  head.add(mesh(new THREE.SphereGeometry(0.18, 9, 7), skinM, 0, 0, 0));
  head.add(mesh(new THREE.SphereGeometry(0.045, 6, 5), mat(0x191512), 0.1, 0.06, 0.14, false));
  head.add(mesh(new THREE.SphereGeometry(0.045, 6, 5), mat(0x191512), -0.1, 0.06, 0.14, false));
  const flippers = [], bases = [], sides = [];
  for (const [sx, z, ph] of [[1, 0.28, 1], [-1, 0.28, -1], [1, -0.35, 1], [-1, -0.35, -1]]) {
    const pivot = new THREE.Group(); pivot.position.set(sx * 0.48, 0.14, z);
    const fin = mesh(new THREE.BoxGeometry(0.48, 0.07, 0.22), skinM, sx * 0.24, 0, 0, false);
    fin.scale.z = ph > 0 ? 1 : 0.7; pivot.add(fin);
    pivot.rotation.z = sx * -0.12;
    g.add(pivot); flippers.push(pivot); bases.push(pivot.rotation.z); sides.push(sx);
  }
  const tail = mesh(new THREE.ConeGeometry(0.09, 0.24, 5), skinM, 0, 0.14, -0.62, false);
  tail.rotation.x = -Math.PI / 2; g.add(tail);
  g.userData.turtle = { flippers, bases, sides, head };
  return g;
}
function makeFish(color = 0x7ad9ff, s = 1) {
  const g = new THREE.Group();
  const bodyM = mat(color, { emissive: color, emissiveIntensity: 0.12 });
  const finM = mat(0xd9f2ff, { side: THREE.DoubleSide });
  const body = mesh(new THREE.IcosahedronGeometry(0.14, 1), bodyM, 0, 0, 0, false);
  body.scale.set(0.9, 1.0, 2.1); g.add(body);
  g.add(mesh(new THREE.ConeGeometry(0.075, 0.2, 3), finM, 0, 0.15, -0.02, false));
  const tail = new THREE.Group(); tail.position.set(0, 0, -0.33); g.add(tail);
  const fan = mesh(new THREE.ConeGeometry(0.16, 0.28, 3), finM, 0, 0, -0.12, false);
  fan.rotation.x = -Math.PI / 2; fan.scale.z = 0.45; tail.add(fan);
  for (const sx of [-1, 1]) {
    g.add(mesh(new THREE.IcosahedronGeometry(0.028, 0), mat(0x191512), sx * 0.1, 0.05, 0.14, false));
    const side = mesh(new THREE.ConeGeometry(0.06, 0.16, 3), finM, sx * 0.2, 0.01, 0.02, false);
    side.rotation.z = sx * 0.8; g.add(side);
  }
  g.userData.tail = tail;
  g.scale.setScalar(s);
  return g;
}
function registerEntInteract(ent, id, kind, labelFn, onUse) {
  addInteract({ id, pos: ent.mesh.position.clone(), kind, label: labelFn, onUse, radius: 3.4 });
  ent.interact = interactables[interactables.length - 1];
}
function spawnAnimal(kind, silent) {
  if (!ANIMAL_INFO[kind]) return null;
  if (animals.length >= animalCap()) return null;
  const builders = { hen: makeHen, sheep: makeFarmSheep, cow: makeCow };
  const m = builders[kind]();
  const bs = barnSite();
  const home = homeSpot(bs.lat + rand(-1, 1), bs.lon + rand(-1.5, 1.5), 0);
  const n = home.clone().normalize();
  const a = { kind, mesh: m, pos: home.clone(), facing: V3(-n.z, 0, n.x).normalize(), fed: false, sick: false, hp: 20, phase: rand(6), wt: 0, tgt: null };
  m.position.copy(home);
  scene.add(m);
  animals.push(a);
  registerEntInteract(a, 'animal' + animals.length + kind + Date.now() % 1000, '🐄 LIVESTOCK',
    () => `${ANIMAL_INFO[kind].name} ${a.sick ? '🤒 sick — feed!' : (a.fed ? '😋 fed' : '🍽️ hungry')}`,
    () => { meters.morale = Math.min(100, (meters.morale ?? 80) + 3); burst(a.mesh.position.clone(), 0xf7a8c4, 6, 1); chime(760); toast(`💛 The ${kind} nuzzles you. (+morale)`); renderStats(); });
  if (!silent) { burst(home, 0x9df0a8, 12, 1.6); chime(660); renderStats(); }
  return a;
}
function buyAnimal(kind) {
  if (animals.length >= animalCap()) {
    inv.gold += ANIMAL_INFO[kind].price; renderStats();
    return toast('🐄 No room — build/upgrade the barn first! (refunded)');
  }
  spawnAnimal(kind);
  toast(`🐄 A new ${ANIMAL_INFO[kind].name.toLowerCase()} joins the homestead!`);
}
function clearAnimals() {
  for (const a of animals) {
    scene.remove(a.mesh);
    if (a.interact) { const ix = interactables.indexOf(a.interact); if (ix >= 0) interactables.splice(ix, 1); }
  }
  animals.length = 0;
  if (dogEnt) {
    scene.remove(dogEnt.mesh);
    if (dogEnt.interact) { const ix = interactables.indexOf(dogEnt.interact); if (ix >= 0) interactables.splice(ix, 1); }
    dogEnt = null;
  }
}
function overnightAnimals() {
  const winter = seasonNow() === 3;
  const ready = {};
  for (const a of animals) if (a.fed && !a.sick) ready[a.kind] = (ready[a.kind] || 0) + 1;
  for (const a of animals) {
    if (!a.fed) { a.sick = true; continue; }
    a.sick = false;
    if (winter && !Home.barn && !Life.bless?.aurora) continue; // too cold unsheltered
    if (Life.blizzard) continue;
    const got = ANIMAL_INFO[a.kind].produce;
    if (!addItem(got, 1)) toast('🎒 Pack full — morning produce left in the barn.');
    a.fed = false;
  }
  // A well-fed pair may raise one new animal. The barn cap still applies.
  const kinds = Object.keys(ANIMAL_INFO).filter((k) => (ready[k] || 0) >= 2 && animals.filter((a) => a.kind === k).length >= 2);
  if (kinds.length && animals.length < animalCap() && Math.random() < 0.35) {
    const kind = kinds[(Math.random() * kinds.length) | 0];
    const baby = spawnAnimal(kind, true);
    if (baby) {
      baby.fed = true;
      overnightNews.push(`🐣 a new ${ANIMAL_INFO[kind].name.toLowerCase()} was born`);
    }
  }
}
// Wild populations replenish overnight: prey is born, and dead predators
// return to their territories. Hunting stays viable without emptying the map.
const PREY_CAP = { deer: 6, hare: 8, boar: 4 };
const PREY_BIOMES = { deer: ['forest', 'farm'], hare: ['farm', 'forest'], boar: ['forest'] };
function overnightWildlife() {
  const born = {};
  for (const kind of Object.keys(PREY_CAP)) {
    const alive = Prey.filter((p) => p.kind === kind && !p.dead).length;
    const count = Math.min(2, PREY_CAP[kind] - alive);
    for (let i = 0; i < count; i++) {
      const spot = randomLandSpot(PREY_BIOMES[kind], -18, 55, 0.2);
      if (!spot) continue;
      spawnPrey(kind, spot[0], spot[1]);
      born[kind] = (born[kind] || 0) + 1;
    }
  }
  const preyPlural = { deer: 'deer', hare: 'hares', boar: 'boars' };
  const preyLine = Object.entries(born).map(([k, n]) => `${n} ${preyPlural[k] || PREY_INFO[k].name.toLowerCase()}`).join(', ');
  if (preyLine) overnightNews.push(`🦌 ${preyLine} returned`);
  let restored = 0;
  for (const e of ambientWanderers) {
    if (!e.dead || !e.hunt?.apex) continue;
    if (e.respawnTimer) { clearTimeout(e.respawnTimer); e.respawnTimer = null; }
    reviveAmbient(e);
    restored++;
  }
  if (restored) overnightNews.push(`🐾 ${restored} predator${restored === 1 ? '' : 's'} returned`);
  const aliveBears = bears.filter((b) => !b.dead).length;
  if (aliveBears < 3 && bears.length < 5 && Math.random() < 0.45) {
    const nb = spawnBear(rand(54, 62), rand(100, 140), rand(0.95, 1.1), false, scene);
    registerBearInteract(nb);
    overnightNews.push('🐻‍❄️ a young polar bear wandered in from the floes');
  }
}
tickers.push((t, dt) => {
  if (playerDead) return;
  const bs = barnSite();
  const barnC = homeSpot(bs.lat, bs.lon, 0);
  for (const a of animals) {
    a.wt -= dt;
    a.sheltering = !!Life.wildlifeShelter;
    if (a.stranded) {
      a.mesh.position.copy(a.pos).addScaledVector(a.pos.clone().normalize(), 0.03);
      if (a.interact) a.interact.pos.copy(a.mesh.position);
      continue;
    }
    if (Life.wildlifeShelter) {
      // hazard sign: herd and flock head for the barn
      a.tgt = barnC.clone().add(V3(((a.phase || 0) % 1) * 2 - 1, 0, ((a.phase || 0) % 1) * 2 - 1));
    } else if (a.wt <= 0) { a.wt = rand(2, 5); a.tgt = barnC.clone().add(V3(rand(-2.5, 2.5), 0, rand(-2.5, 2.5))); }
    const toT = a.tgt.clone().sub(a.pos);
    const walking = toT.length() > 0.4;
    if (walking) {
      const d = tangentStep(a.pos, toT, dt * (a.sheltering ? 2.2 : 1.1));
      if (d) a.facing.lerp(d, 0.2).normalize();
    }
    const n = a.pos.clone().normalize();
    a.mesh.position.copy(a.pos).addScaledVector(n, Math.abs(Math.sin(t * 5 + a.phase)) * (walking ? 0.12 : 0.03));
    a.facing.addScaledVector(n, -a.facing.dot(n)).normalize();
    faceAlong(a.mesh, a.pos, a.facing);
    a.mesh.rotateZ(Math.sin(t * 5 + a.phase) * 0.05 * (walking ? 0.3 : 1));
    animateAnimal(a.mesh, t, walking ? Math.min(1, toT.length() / 2.5) : 0, dt);
    if (a.interact) a.interact.pos.copy(a.mesh.position);
  }
});
// --- guard dog ---
function makeDog() {
  const g = new THREE.Group();
  const fur = furM('dog', 0x9a6b42, ['#7a5230', '#b8855a', '#f3e9dc'], { n: 150, rMin: 1.2, rMax: 3 });
  const creamM = mat(0xf3e9dc), darkM = mat(0x33291f);
  const body = new THREE.Group(); body.position.set(0, 0.5, 0); g.add(body);
  const torso = mesh(new THREE.SphereGeometry(0.26, 12, 9), fur, 0, 0, 0);
  torso.scale.set(0.95, 1, 1.6); body.add(torso);
  body.add(mesh(new THREE.SphereGeometry(0.22, 10, 8), fur, 0, 0.02, 0.3, false)); // chest
  body.add(mesh(new THREE.SphereGeometry(0.2, 10, 8), fur, 0, 0.04, -0.28, false)); // haunches
  body.add(mesh(new THREE.SphereGeometry(0.14, 10, 8), creamM, 0, -0.12, 0.36, false)); // white bib
  const head = new THREE.Group(); head.position.set(0, 0.3, 0.4); body.add(head);
  head.add(mesh(new THREE.SphereGeometry(0.22, 12, 9), fur, 0, 0.02, 0));
  head.add(mesh(new THREE.BoxGeometry(0.15, 0.13, 0.18), fur, 0, -0.03, 0.2, false)); // muzzle
  head.add(mesh(new THREE.SphereGeometry(0.05, 7, 6), darkM, 0, -0.01, 0.3, false)); // nose
  head.add(mesh(new THREE.SphereGeometry(0.13, 8, 6), creamM, 0, -0.06, 0.24, false)); // muzzle blaze
  const ears = [];
  for (const sx of [-1, 1]) {
    const ear = mesh(new THREE.ConeGeometry(0.085, 0.26, 6), darkM, sx * 0.17, 0.05, 0.02, false);
    ear.rotation.x = 2.0; ear.rotation.z = -sx * 0.45; // floppy, hanging forward
    head.add(ear); ears.push(ear);
    head.add(mesh(new THREE.SphereGeometry(0.035, 6, 5), mat(0x1a1512), sx * 0.09, 0.07, 0.16, false));
  }
  const tail = new THREE.Group(); tail.position.set(0, 0.12, -0.42); body.add(tail);
  const t1 = mesh(new THREE.CylinderGeometry(0.045, 0.035, 0.3, 6), fur, 0, 0.13, -0.05);
  t1.rotation.x = 0.75; tail.add(t1);
  const t2 = mesh(new THREE.CylinderGeometry(0.035, 0.02, 0.24, 6), creamM, 0, 0.32, -0.14, false);
  t2.rotation.x = 1.05; tail.add(t2);
  const legs = [];
  for (const [lx, lz] of [[0.17, -0.3], [0.17, 0.3], [-0.17, -0.3], [-0.17, 0.3]]) {
    const hip = new THREE.Group(); hip.position.set(lx, 0.42, lz);
    hip.add(mesh(new THREE.CylinderGeometry(0.06, 0.05, 0.34, 7), fur, 0, -0.17, 0, false));
    hip.add(mesh(new THREE.SphereGeometry(0.07, 8, 6), creamM, 0, -0.34, 0.02, false)); // paw
    g.add(hip); legs.push(hip);
  }
  g.userData.tail = tail;
  g.userData.anim = {
    legs, head, tail, body, ears, earBase: ears.map((e) => e.rotation.z),
    bodyBob: 0.03, cadence: 10, amp: 0.6, graze: 0.35, grazeSpeed: 1.6, headDrop: 0.07, tailAmp: 0.45, tailSpeed: 4,
  };
  return g;
}
function spawnDog() {
  if (dogEnt) return;
  const m = makeDog();
  const bs = barnSite();
  const home = homeSpot(bs.lat - 0.5, bs.lon + 2.5, 0);
  const n = home.clone().normalize();
  dogEnt = { mesh: m, pos: home.clone(), facing: V3(-n.z, 0, n.x).normalize(), phase: rand(6), barkCd: 0 };
  m.position.copy(home);
  scene.add(m);
  registerEntInteract(dogEnt, 'dog', '🐕 GUARD DOG',
    () => 'Good dog — pets wolves away',
    () => { meters.morale = Math.min(100, (meters.morale ?? 80) + 3); burst(dogEnt.mesh.position.clone(), 0xf7a8c4, 6, 1); chime(880); toast('🐕 *happy barking* (+morale)'); renderStats(); });
}
tickers.push((t, dt) => {
  const d = dogEnt;
  if (!d || playerDead) return;
  let goal = null, speed = 1.4;
  if (wolves.length) {
    let best = null, bd = 1e9;
    for (const w of wolves) { const dd = d.pos.distanceTo(w.pos); if (dd < bd) { bd = dd; best = w; } }
    if (best && bd < 12) { goal = best.pos.clone().sub(d.pos); speed = 5.5; }
  }
  if (!goal) {
    d.wt = (d.wt ?? 0) - dt;
    if (d.wt <= 0) { d.wt = rand(3, 6); goal = homeSpot(-2 + rand(-2, 2), 56 + rand(-2, 2), 0).sub(d.pos); }
    else goal = (d.tgt ?? d.facing.clone());
    d.tgt = goal.clone();
  }
  const stepped = tangentStep(d.pos, goal, dt * speed);
  if (stepped) d.facing.lerp(stepped, 0.25).normalize();
  const moved = d.lastPos ? d.pos.distanceTo(d.lastPos) : 0;
  (d.lastPos || (d.lastPos = d.pos.clone())).copy(d.pos);
  const n = d.pos.clone().normalize();
  d.mesh.position.copy(d.pos).addScaledVector(n, Math.abs(Math.sin(t * 8 + d.phase)) * (moved > 0.002 ? 0.08 : 0.02));
  d.facing.addScaledVector(n, -d.facing.dot(n)).normalize();
  faceAlong(d.mesh, d.pos, d.facing);
  const m01 = Math.min(1, moved / Math.max(1e-4, dt * 5.5));
  animateAnimal(d.mesh, t, m01, dt);
  if (m01 < 0.3) d.mesh.userData.anim.tail.rotation.y += Math.sin(t * 12) * 0.3 * (1 - m01); // happy wag at rest
  if (d.interact) d.interact.pos.copy(d.mesh.position);
});
// --- wolves: stalk the herd at night, bounce off fences & lanterns ---
function makeWolf() {
  const g = new THREE.Group();
  const fur = mat(0x5a5a66);
  const darkM = mat(0x2e2e36);
  const body = new THREE.Group(); body.position.set(0, 0.52, 0); g.add(body);
  const torso = mesh(new THREE.IcosahedronGeometry(0.28, 1), fur, 0, 0, 0);
  torso.scale.set(0.95, 1, 1.7); body.add(torso);
  body.add(mesh(new THREE.IcosahedronGeometry(0.24, 1), fur, 0, 0.08, 0.34, false));
  body.add(mesh(new THREE.IcosahedronGeometry(0.21, 1), fur, 0, 0.03, -0.32, false));
  const head = new THREE.Group(); head.position.set(0, 0.3, 0.46); body.add(head);
  head.add(mesh(new THREE.IcosahedronGeometry(0.2, 1), fur, 0, 0.02, 0));
  const snout = mesh(new THREE.ConeGeometry(0.11, 0.34, 5), fur, 0, -0.03, 0.24, false);
  snout.rotation.x = Math.PI / 2; head.add(snout);
  head.add(mesh(new THREE.IcosahedronGeometry(0.05, 0), darkM, 0, -0.04, 0.4, false));
  head.add(mesh(new THREE.IcosahedronGeometry(0.1, 0), mat(0xd8d2c8), 0, -0.1, 0.24, false));
  for (const sx of [-1, 1]) {
    const ear = mesh(new THREE.ConeGeometry(0.09, 0.26, 4), fur, sx * 0.13, 0.18, -0.02, false);
    ear.rotation.z = -sx * 0.22; ear.rotation.x = -0.12; head.add(ear);
    const inner = mesh(new THREE.ConeGeometry(0.05, 0.16, 4), darkM, sx * 0.13, 0.17, 0.02, false);
    inner.rotation.z = -sx * 0.22; head.add(inner);
  }
  const eyeM = mat(0xe03131, { emissive: 0x7a1010, emissiveIntensity: 0.8 });
  for (const sx of [-0.12, 0.12])
    head.add(mesh(new THREE.IcosahedronGeometry(0.045, 0), eyeM, sx, 0.06, 0.17, false));
  const tail = new THREE.Group(); tail.position.set(0, 0.08, -0.5); body.add(tail);
  const t1 = mesh(new THREE.ConeGeometry(0.14, 0.4, 5), fur, 0, 0.1, -0.14, false);
  t1.rotation.x = -2.25; tail.add(t1);
  const t2 = mesh(new THREE.ConeGeometry(0.1, 0.3, 5), darkM, 0, 0.04, -0.44, false);
  t2.rotation.x = -1.75; tail.add(t2);
  const legs = [];
  for (const [lx, lz] of [[0.17, -0.34], [0.17, 0.34], [-0.17, -0.34], [-0.17, 0.34]]) {
    const hip = new THREE.Group(); hip.position.set(lx, 0.46, lz);
    hip.add(mesh(new THREE.CylinderGeometry(0.07, 0.055, 0.4, 5), fur, 0, -0.2, 0, false));
    hip.add(mesh(new THREE.IcosahedronGeometry(0.075, 0), darkM, 0, -0.38, 0.02, false));
    g.add(hip); legs.push(hip);
  }
  g.userData.anim = {
    legs, head, tail, body, bodyBob: 0.03, cadence: 9, amp: 0.6,
    graze: 0.3, grazeSpeed: 0.8, headDrop: 0.05, tailAmp: 0.25, tailSpeed: 2,
  };
  return g;
}
function lanternWard(pos) {
  const spots = [[-2, 54.5], [-4, 59], [-5.5, 53.5]];
  const r = 6 + (Life.bless?.light ? 2 : 0);
  for (let i = 0; i < Home.lanterns; i++) {
    if (pos.distanceTo(homeSpot(spots[i][0], spots[i][1], 1)) < r) return true;
  }
  return false;
}
function spawnWolves(n) {
  n += Math.max(0, Math.floor((threatLevel - 1) / 4));
  const c = homeSpot(HOME.lat, HOME.lon, 0);
  const up = c.clone().normalize();
  const u = V3(-up.z, 0, up.x).normalize(), v = new THREE.Vector3().crossVectors(up, u).normalize();
  for (let k = 0; k < n; k++) {
    const a = rand(Math.PI * 2);
    const p = c.clone().addScaledVector(u, Math.cos(a) * rand(10, 13)).addScaledVector(v, Math.sin(a) * rand(10, 13)).normalize();
    const m = makeWolf();
    const pos = p.clone().multiplyScalar(R + heightFor(p) + 0.1);
    const hp = Math.round(30 * threatScale());
    const w = { mesh: m, pos, facing: u.clone(), hp, maxHp: hp, atkCd: 0, phase: rand(6), state: 'stalk' };
    m.position.copy(pos);
    scene.add(m);
    wolves.push(w);
    registerEntInteract(w, 'wolf' + Date.now() % 100000 + k, '🐺 WOLF',
      () => `Wolf ❤ ${Math.max(0, Math.ceil(w.hp))} — tap to fight`,
      () => attackWolf(w));
  }
  toast('🐺 Wolves stalk your herd! (axe, lanterns, dog, fences)');
  chime(140);
  sfxWolfHowl();
}
function nearestAnimal(pos) {
  let best = null, bd = 1e9;
  for (const a of animals) { const d = pos.distanceTo(a.mesh.position); if (d < bd) { bd = d; best = a; } }
  return best ? { a: best, d: bd } : null;
}
function attackWolf(w) {
  if (!w || playerDead || w.hp <= 0) return;
  if (player.position.distanceTo(w.mesh.position) > 4.6) return toast('⚠️ Too far — step closer to strike.');
  if (playerAttackCd > 0) return;
  playerAttackCd = Math.max(0.3, window.__rpgSwing || 0.55);
  startAttack();
  setTimeout(() => {
    if (w.hp <= 0 || playerDead) return;
    if (player.position.distanceTo(w.mesh.position) > 5.2) return;
    let dmg = Math.round((12 + Math.random() * 8) * (tools.axe || 1) * meleeMult());
    if (critBuff > 0) { dmg = Math.round(dmg * 1.8); critBuff--; toast('💥 Critical strike!'); }
    w.hp -= dmg;
    wearWeapon(Loadout.melee, 0.5);
    burst(w.mesh.position.clone(), 0xffd97a, 12, 2);
    spawnPopup(w.mesh.position.clone(), `-${dmg}`, '#ffffff');
    chime(300); sfxHit();
    toast(`🪓 You strike the wolf for ${dmg}!`);
    if (w.hp <= 0) killWolf(w);
    renderStats();
  }, 220);
}
function killWolf(w) {
  const ix = wolves.indexOf(w);
  if (ix >= 0) wolves.splice(ix, 1);
  scene.remove(w.mesh);
  if (w.interact) { const jx = interactables.indexOf(w.interact); if (jx >= 0) interactables.splice(jx, 1); }
  burst(w.mesh.position.clone(), 0xffffff, 20, 2.5);
  Threats.wolvesCulled = (Threats.wolvesCulled || 0) + 1;
  addItem('food', 2);
  addItem('meat', 2);
  meters.morale = Math.min(100, (meters.morale ?? 80) + 5);
  Life.grief = Math.max(0, (Life.grief || 0) - 0.3);
  chime(240);
  toast('🐺 Wolf driven off! (+2🍎, +2🍖)');
  if (activeTask?.interact?.wolf === w) clearAutoTask();
  if (onGainXp) onGainXp(30, w.mesh.position.clone());
  spawnPopup(w.mesh.position.clone(), '🐺 +2🍎 +2🍖', '#ffd97a');
  saveCheckpoint();
  renderStats();
}
function killAnimal(a, byWolf) {
  const ix = animals.indexOf(a);
  if (ix >= 0) animals.splice(ix, 1);
  scene.remove(a.mesh);
  if (a.interact) { const jx = interactables.indexOf(a.interact); if (jx >= 0) interactables.splice(jx, 1); }
  burst(a.mesh.position.clone(), 0xe03131, 16, 2);
  Life.grief = Math.min(1.5, (Life.grief || 0) + 0.8);
  meters.morale = Math.max(0, (meters.morale ?? 80) - 12);
  chime(150);
  toast(byWolf ? `🐺 A ${a.kind} was taken by wolves!` : `☠️ Lost a ${a.kind}.`);
  if (byWolf) addDeadLivestock(a);
  renderStats();
}
function addDeadLivestock(a) {
  const g = new THREE.Group();
  g.add(mesh(new THREE.BoxGeometry(0.9, 0.35, 0.55), mat(0x6b6258), 0, 0.18, 0, false));
  g.add(mesh(new THREE.SphereGeometry(0.3, 8, 6), mat(0xcfc7ba), 0.42, 0.25, 0.2, false));
  for (let i = 0; i < 3; i++) g.add(mesh(new THREE.BoxGeometry(0.1, 0.08, 0.3), mat(0xd9d2c4), -0.3 + i * 0.25, 0.04, -0.35, false));
  orientOnSphere(g, homeSpot(-3.4, 53.5, 0.06), rand(6));
  scene.add(g);
  const it = {
    id: 'dead-livestock' + Date.now() % 10000, pos: g.position.clone(), kind: '🐑 DEAD LIVESTOCK', radius: 3.6,
    label: () => `Dead ${a.kind} — salvage what you can`,
    onUse: () => {
      scene.remove(g);
      const jx = interactables.indexOf(it); if (jx >= 0) interactables.splice(jx, 1);
      inv.food = (inv.food || 0) + 1;
      inv.meat = (inv.meat || 0) + 2;
      toast(`🍖 You salvage meat and hide (+1🍎, +2🍖).`);
      renderStats();
    },
  };
  addInteract(it);
}
function updateWolves(t, dt) {
  if (!wolves.length || playerDead) return;
  const homeC = homeSpot(HOME.lat, HOME.lon, 0);
  for (let i = wolves.length - 1; i >= 0; i--) {
    const w = wolves[i];
    if (w.atkCd > 0) w.atkCd -= dt;
    if (!isNight()) { // dawn courage fails — bolt for the treeline
      const away = w.pos.clone().sub(homeC);
      tangentStep(w.pos, away, dt * 5);
      w.facing.lerp(away.normalize(), 0.2);
      if (w.pos.distanceTo(homeC) > 16) {
        scene.remove(w.mesh);
        if (w.interact) { const jx = interactables.indexOf(w.interact); if (jx >= 0) interactables.splice(jx, 1); }
        wolves.splice(i, 1);
        continue;
      }
    } else {
      // dog pursuit turns the tables
      let flee = null;
      if (dogEnt && w.pos.distanceTo(dogEnt.pos) < 6) flee = w.pos.clone().sub(dogEnt.pos);
      else if (lanternWard(w.pos)) flee = w.pos.clone().sub(homeC); // skirt the light
      let goalDir = null, speed = 3.5;
      if (flee && flee.lengthSq() > 1e-6) { goalDir = flee; speed = 5; }
      else {
        const found = nearestAnimal(w.pos);
        const pd = w.pos.distanceTo(player.position);
        if (found && found.d < pd) {
          goalDir = found.a.mesh.position.clone().sub(w.pos); speed = found.d < 6 ? 5 : 3.5;
          w.prey = found.a;
        } else if (pd < 9) {
          goalDir = player.position.clone().sub(w.pos); speed = pd < 6 ? 5 : 3.5;
          w.prey = null; w.huntsPlayer = true;
        } else if (found) { goalDir = found.a.mesh.position.clone().sub(w.pos); w.prey = found.a; }
      }
      if (goalDir) {
        const stepped = tangentStep(w.pos, goalDir, dt * speed);
        if (stepped) w.facing.lerp(stepped, 0.2).normalize();
      }
      // strike: livestock instantly, but the traveler gets a dodgeable telegraph
      if (w.windup > 0) {
        w.windup -= dt;
        if (w.windup <= 0) {
          w.atkCd = 1.5;
          if (w.huntsPlayer && !playerDead && w.pos.distanceTo(player.position) < 2.6) {
            damagePlayer(Math.round((6 + Math.random() * 5) * threatScale()), w.mesh.position);
            toast('🐺 The wolf snaps at you! Tap it to fight back — or dodge (Q)!');
          }
        }
      } else if (w.atkCd <= 0) {
        if (w.prey && animals.includes(w.prey) && w.pos.distanceTo(w.prey.mesh.position) < 1.8) {
          w.atkCd = 1.4;
          if (Math.random() < 0.22 * Home.fences) {
            burst(w.prey.mesh.position.clone(), 0x9df0a8, 10, 1.5);
            chime(500); toast('🛡️ The fence holds! The wolf slinks back.');
            const away = w.pos.clone().sub(homeC);
            tangentStep(w.pos, away, 3);
          } else {
            w.prey.hp -= 8;
            burst(w.prey.mesh.position.clone(), 0xe03131, 10, 1.8);
            chime(150);
            if (w.prey.hp <= 0) killAnimal(w.prey, true);
          }
        } else if (w.huntsPlayer && w.pos.distanceTo(player.position) < 2.2) {
          w.windup = 0.6;
          burst(w.mesh.position.clone(), 0xe03131, 6, 1.2);
          spawnPopup(w.mesh.position.clone(), '❗', '#ff6b6b', true);
          chime(140);
        }
      }
    }
    const n = w.pos.clone().normalize();
    w.mesh.position.copy(w.pos).addScaledVector(n, Math.abs(Math.sin(t * 7 + w.phase)) * 0.08);
    w.facing.addScaledVector(n, -w.facing.dot(n)).normalize();
    faceAlong(w.mesh, w.pos, w.facing);
    const moved = w.lastPos ? w.pos.distanceTo(w.lastPos) : 0;
    (w.lastPos || (w.lastPos = w.pos.clone())).copy(w.pos);
    animateAnimal(w.mesh, t, Math.min(1, moved / Math.max(1e-4, dt * 5)), dt);
    if (w.prey || w.huntsPlayer) w.mesh.userData.anim.head.rotation.x += 0.22; // head low on the hunt
    if (w.interact) w.interact.pos.copy(w.mesh.position);
  }
}
tickers.push((t, dt) => updateWolves(t, dt));
tickers.push(() => { // forecast packs slink in after dark, never in daylight
  if (Life.wolfRaid > 0 && isNight() && !wolves.length && !playerDead && !sleeping) {
    spawnWolves(Life.wolfRaid);
    Life.wolfRaid = 0;
  }
});

// --- human threats: night robbers, rustlers and tolls ---
let robberSpawnT = 0;
function spawnRobber(kind = 'thief') {
  if (settings.thieves === false) return null;
  if (Threats.robbers.length || playerDead) return null;
  const home = homeSpot(HOME.lat, HOME.lon, 0);
  const up = home.clone().normalize();
  const u = V3(-up.z, 0, up.x).normalize();
  const p = home.clone().addScaledVector(u, rand(11, 15)).normalize();
  const pos = p.clone().multiplyScalar(R + heightFor(p) + 0.08);
  const m = makeVillager({ coat: 0x2a2320, hat: 'hood', hatColor: 0x171310, skin: 0xd9a97c });
  if (m.userData.villager && m.userData.villager.mark) m.userData.villager.mark.visible = false;
  m.add(mesh(new THREE.BoxGeometry(0.34, 0.16, 0.12), mat(0x171310), 0, 1.9, 0.26, false)); // mask
  m.add(mesh(new THREE.BoxGeometry(0.34, 0.30, 0.18), mat(0x6b4a2f), 0, 1.15, 0.34, false)); // loot bag
  m.position.copy(pos);
  scene.add(m);
  const wanted = nextWanted();
  const name = wanted.name;
  const r = {
    name, kindTag: 'robber', wanted: wanted.name, wantedReward: wanted.reward, mesh: m, pos, facing: V3(-up.z, 0, up.x).normalize(),
    hp: Math.round(45 * threatScale()), maxHp: Math.round(45 * threatScale()), state: 'approach', t: 0, demanded: false,
    demandText: kind === 'rustler' ? '“Your herd looks heavy. I’ll lighten it.”' : '“Coin or cargo. Your choice.”',
  };
  const it = {
    id: 'robber' + Date.now() % 100000, pos: pos.clone(), robber: r, radius: 4.4, kind: '⚠️ ROBBER',
    label: () => `${r.name} ❤ ${Math.max(0, Math.ceil(r.hp))} — confront / fight`,
    onUse: () => openRobberDialog(r),
  };
  r.interact = it;
  addInteract(it);
  Threats.robbers.push(r);
  toast(`⚠️ ${name} is lurking near the homestead! (click to confront)`);
  chime(160);
  pushStory(`${name} came in the night.`, '⚠️');
  return r;
}
// --- late-game travellers: a knock at the edge of the homestead ---
const Travellers = [];
let travellerSeq = 0;
const TRAVELLER_TYPES = [
  { id: 'peddler', title: 'A road-worn peddler', line: '“Fine walking weather. Care to see what I carry?”', look: { coat: 0x9a6b42, hat: 'cap', hatColor: 0x6b4a2f } },
  { id: 'pilgrim', title: 'A quiet pilgrim', line: '“I walked a long way to see a small green world.”', look: { coat: 0x6a5a8a, hat: 'hood', hatColor: 0x3a3050 } },
  { id: 'refugee', title: 'A tired family', line: '“We heard there was food here. We can work.”', look: { coat: 0x8a7a5a, hat: 'cap', hatColor: 0x5a4a32 } },
  { id: 'scout', title: 'A sharp-eyed scout', line: '“I map old places. Some of them are still guarded.”', look: { coat: 0x4a6b6a, hat: 'fur', hatColor: 0x2f4a48 } },
  { id: 'con-artist', title: 'A smiling stranger', line: '“A little luck for a little coin, friend?”', look: { coat: 0x8a3a4a, hat: 'cap', hatColor: 0x5a2530 } },
  { id: 'deserter', title: 'A nervous deserter', line: '“Don’t shout. I just need a place to breathe.”', look: { coat: 0x4a5a4a, hat: 'hood', hatColor: 0x2a352a } },
];
function spawnTraveller() {
  if (playerDead || Travellers.length) return null;
  const type = TRAVELLER_TYPES[(Math.random() * TRAVELLER_TYPES.length) | 0];
  const m = makeVillager(type.look);
  const home = homeSpot(HOME.lat, HOME.lon, 0);
  const up = home.clone().normalize();
  const u = V3(-up.z, 0, up.x).normalize();
  const p = home.clone().addScaledVector(u, rand(10, 14)).normalize();
  const pos = p.clone().multiplyScalar(R + heightFor(p) + 0.08);
  m.position.copy(pos);
  m.add(mesh(new THREE.BoxGeometry(0.32, 0.4, 0.18), mat(0x6b4a2f), 0, 1.1, -0.3, false)); // travel pack
  scene.add(m);
  const t = {
    id: 'traveller' + (++travellerSeq), kind: type.id, title: type.title, line: type.line,
    mesh: m, pos, facing: V3(-up.z, 0, up.x).normalize(), life: 120, resolved: false,
  };
  const it = {
    id: 'traveller' + t.id, pos: pos.clone(), traveller: t, radius: 4.4, kind: '🧭 TRAVELLER',
    label: () => 'Approach the traveller', onUse: () => openTravellerDialog(t),
  };
  t.interact = it;
  addInteract(it);
  Travellers.push(t);
  toast('🧭 A traveller has arrived at the edge of your land…');
  chime(540);
  sfxTraveller();
  return t;
}
function openTravellerDialog(t) {
  if (!t) return;
  openRobberDialog({ traveller: t, name: t.title, demandText: t.line, hp: 1, maxHp: 1 });
}
function removeTraveller(t) {
  const ix = Travellers.indexOf(t);
  if (ix >= 0) Travellers.splice(ix, 1);
  if (t.mesh) scene.remove(t.mesh);
  if (t.interact) { const jx = interactables.indexOf(t.interact); if (jx >= 0) interactables.splice(jx, 1); }
  closeRobber();
}
function resolveTraveller(t, choice) {
  if (!t || t.resolved) return;
  t.resolved = true;
  removeTraveller(t);
  const kind = t.kind;
  if (choice === 'leave') {
    toast(`🧭 ${t.title} nods and walks on.`);
    saveCheckpoint();
    return;
  }
  if (kind === 'peddler') {
    if (choice === 'welcome') {
      addItem('food', 3); addItem('remedy', 1);
      grantInsight(2, 'A peddler’s road-news');
      toast('🧳 The peddler shares food, herbs and a map of safe paths. (+3🍎 +1🌿)');
    } else {
      addItem('food', 1);
      toast('🧳 The peddler trades one good meal for a place by the fire. (+1🍎)');
    }
    pushStory('Shared a fire with a road-worn peddler.', '🧳');
  } else if (kind === 'pilgrim') {
    grantInsight(choice === 'welcome' ? 4 : 2, 'A pilgrim’s blessing');
    meters.morale = Math.min(100, (meters.morale || 80) + (choice === 'welcome' ? 15 : 6));
    toast('🕯️ The pilgrim leaves a quiet blessing. (+insight, +morale)');
    pushStory('A pilgrim blessed the homestead and walked on.', '🕯️');
  } else if (kind === 'refugee') {
    if (choice === 'welcome' && inv.food >= 2) {
      inv.food -= 2;
      addRep('kind', 1);
      addItem('remedy', 1);
      grantInsight(3, 'A family’s gratitude');
      toast('🍲 The family eats, rests, and leaves a herbal charm. (+1🌿, +reputation)');
      pushStory('Fed a tired family at the homestead.', '🍲');
    } else {
      meters.morale = Math.min(100, (meters.morale || 80) + 5);
      grantInsight(1, 'A hard road');
      toast('🥣 They share what little they have and move on. (+morale)');
    }
  } else if (kind === 'scout') {
    const target = ARTIFACTS.find((a) => !ArtifactState.claimed[a.id]);
    grantInsight(choice === 'welcome' ? 4 : 2, 'A scout’s map');
    if (target) toast(`🗺️ The scout marks the ${target.name} in ${target.biome} — ${target.taskHint}.`);
    else toast('🗺️ The scout studies your map and admits you have found more than they have.');
    pushStory('Traded news with a sharp-eyed scout.', '🗺️');
  } else if (kind === 'con-artist') {
    const guarded = !!Home.dog || (Threats.reputation || 0) >= 4 || threatLevel >= 5;
    if (choice === 'welcome') {
      if (guarded) {
        inv.gold += 2;
        grantInsight(2, 'A con caught out');
        toast('🐕 Your welcome is too sharp — the stranger drops 2🪙 and flees!');
      } else {
        if (inv.gold >= 3) inv.gold -= 3; else if (inv.food >= 3) inv.food -= 3;
        meters.morale = Math.max(0, (meters.morale || 80) - 10);
        toast('🎭 The stranger’s smile curdles — they vanish with your coin. (−3🪙)');
        pushStory('A smiling stranger robbed the homestead.', '🎭');
      }
    } else {
      if (guarded || Math.random() < 0.5) {
        grantInsight(2, 'A con caught out');
        toast('🎭 You see through the stranger. They laugh and disappear empty-handed.');
      } else {
        if (inv.gold >= 1) inv.gold -= 1;
        toast('🎭 A quick hand dips into your purse. (−1🪙)');
      }
    }
  } else if (kind === 'deserter') {
    if (choice === 'welcome') {
      Ammo.arrows = (Ammo.arrows || 0) + 4;
      Ammo.javelins = (Ammo.javelins || 0) + 2;
      grantInsight(2, 'A deserter’s warning');
      toast('🏹 The deserter leaves arrows, two javelins and a warning about the big cats. (+4 arrows, +2 javelins)');
      pushStory('Sheltered a nervous deserter for a night.', '🏹');
    } else {
      addItem('remedy', 1);
      grantInsight(1, 'A deserter’s warning');
      toast('🌿 They trade a field poultice for directions and slip away. (+1🌿)');
    }
  }
  saveCheckpoint();
  renderStats();
}
function overnightTravellers() {
  if (Life.day < 6 || Travellers.length) return;
  if (Life.day - (Life.lastTravellerDay || 0) < 3) return;
  if (Math.random() < 0.35) {
    Life.lastTravellerDay = Life.day;
    if (spawnTraveller()) overnightNews.push('🧭 a traveller waits at the edge of your land');
  }
}
tickers.push((t, dt) => {
  for (let i = Travellers.length - 1; i >= 0; i--) {
    const tr = Travellers[i];
    tr.life -= dt;
    const v = tr.mesh.userData.villager;
    const n = tr.pos.clone().normalize();
    tr.mesh.position.copy(n).multiplyScalar(R + heightFor(n) + 0.05 + Math.sin(t * 1.8 + (v?.phase || 0)) * 0.04);
    if (v) v.arm.rotation.z = -0.2 + Math.sin(t * (1.6 + (v.phase || 0))) * 0.35;
    if (tr.interact) tr.interact.pos.copy(tr.mesh.position);
    if (tr.life <= 0) {
      removeTraveller(tr);
      toast('🧭 The traveller moves on before dusk.');
    }
  }
});

const WANTED = [
  { name: 'Red Mara', kind: 'thief', reward: 8 },
  { name: 'Crow Finn', kind: 'toll', reward: 8 },
  { name: 'Ash Sable', kind: 'rustler', reward: 10 },
  { name: 'Old Tallow', kind: 'thief', reward: 10 },
];
let wantedCursor = 0;
function nextWanted() { const w = WANTED[wantedCursor % WANTED.length]; wantedCursor++; return w; }
function claimWanted(name) {
  const w = WANTED.find((x) => x.name === name);
  if (!w || Threats.wanted?.[name] !== 'captured') { toast('🎯 That outlaw is not in custody yet.'); return false; }
  Threats.wanted[name] = 'claimed';
  inv.gold = (inv.gold || 0) + 10;
  grantInsight(5, `Wanted: ${name}`);
  toast(`🎯 ${name} delivered — +10🪙, +5💡.`);
  saveCheckpoint();
  renderBounty();
  renderStats();
  return true;
}
let poacherT = 120;
function spawnPoacher() {
  if (settings.thieves === false) return null;
  if (Threats.robbers.length || playerDead) return null;
  const la = rand(10, 20), lo = rand(140, 170);
  const n = latLonToVec3(la, lo, 0).normalize();
  const pos = n.clone().multiplyScalar(R + heightFor(n) + 0.08);
  const m = makeVillager({ coat: 0x4a3a28, hat: 'cap', hatColor: 0x2f2a22, skin: 0xc99b72 });
  if (m.userData.villager && m.userData.villager.mark) m.userData.villager.mark.visible = false;
  // a snare and a cage with a trapped hare
  const prop = new THREE.Group();
  prop.add(mesh(new THREE.BoxGeometry(0.7, 0.5, 0.5), mat(0x6b5a3a), 0, 0.25, 0));
  for (const sx of [-1, 1]) prop.add(mesh(new THREE.CylinderGeometry(0.03, 0.03, 0.7, 4), mat(0x8a7a4a), sx * 0.3, 0.45, 0));
  prop.add(mesh(new THREE.SphereGeometry(0.14, 6, 5), mat(0xd8cbb0), 0, 0.28, 0, false));
  prop.position.copy(pos).addScaledVector(V3(-n.z, 0, n.x), 0.7);
  scene.add(prop);
  m.position.copy(pos);
  scene.add(m);
  const r = {
    poacher: true, prop, name: 'A poacher', kindTag: 'robber', mesh: m, pos,
    facing: V3(-n.z, 0, n.x).normalize(),
    hp: 40, maxHp: 40, state: 'poach', t: 0, demanded: true,
    demandText: '“Plenty of game out here. None of your business.”',
  };
  const it = {
    id: 'poacher' + Date.now() % 100000, pos: pos.clone(), robber: r, radius: 4.4, kind: '🪤 POACHER',
    label: () => 'A poacher — free the hare or confront',
    onUse: () => openRobberDialog(r),
  };
  r.interact = it;
  addInteract(it);
  Threats.robbers.push(r);
  toast('🪤 A poacher is trapping hares in the woods. (click to approach)');
  chime(200);
  pushStory('A poacher was setting snares in the forest.', '🪤');
  return r;
}
tickers.push((t, dt) => {
  if (!started || paused || playerDead || isNight() || Life.day < 4) return;
  if (Threats.robbers.length) return;
  poacherT -= dt;
  if (poacherT > 0) return;
  poacherT = rand(140, 220);
  if (Math.random() < 0.5) spawnPoacher();
});
function rustleHerd(r) {
  if (!animals.length) return false;
  const stolen = animals.pop();
  if (stolen?.mesh) scene.remove(stolen.mesh);
  if (stolen?.interact) { const ax = interactables.indexOf(stolen.interact); if (ax >= 0) interactables.splice(ax, 1); }
  Threats.rustled = { kind: stolen?.kind || 'cow', day: Life.day, pos: latLonToVec3(13, 158, 0).normalize() };
  addHerdTrail();
  toast(`🐄 ${r?.name || 'A rustler'} drove off your ${ANIMAL_INFO[stolen?.kind]?.name || 'animal'}! Follow the tracks.`);
  pushStory(`A rustler took a ${ANIMAL_INFO[stolen?.kind]?.name || 'animal'}; tracks lead into Fernwood.`, '🐄');
  renderStats();
  return true;
}
let herdTrail = null;
function addHerdTrail() {
  if (!Threats.rustled) return;
  if (herdTrail) {
    const ix = interactables.indexOf(herdTrail);
    if (ix >= 0) interactables.splice(ix, 1);
    herdTrail = null;
  }
  const n = Threats.rustled.pos.clone().normalize();
  const pos = n.clone().multiplyScalar(R + heightFor(n) + 0.1);
  const kindName = ANIMAL_INFO[Threats.rustled.kind]?.name || 'animal';
  herdTrail = {
    id: 'herd-trail', pos, kind: '🐄 TRACKS', radius: 4.2,
    label: () => `Follow the tracks — recover your ${kindName}`,
    onUse: () => recoverHerd(),
  };
  addInteract(herdTrail);
}
function recoverHerd() {
  const st = Threats.rustled;
  if (!st) return false;
  spawnAnimal(st.kind, true);
  Threats.rustled = null;
  Threats.recovered = (Threats.recovered || 0) + 1;
  addRep('honest', 1);
  inv.gold = (inv.gold || 0) + 2;
  grantInsight(3, 'Recovered the herd');
  if (herdTrail) { const ix = interactables.indexOf(herdTrail); if (ix >= 0) interactables.splice(ix, 1); herdTrail = null; }
  toast('🐄 You found the herd behind the ridge. It trots home (+2🪙).');
  pushStory('Followed the rustler’s tracks and brought the herd home.', '🐄');
  saveCheckpoint();
  renderStats();
  return true;
}
function stealTool(r) {
  const kinds = [];
  if ((tools.axe || 1) > 1.05) kinds.push('axe');
  if ((tools.pick || 1) > 1.05) kinds.push('pick');
  if (!kinds.length) return false;
  const k = kinds[(Math.random() * kinds.length) | 0];
  const before = tools[k];
  tools[k] = Math.max(1, Math.round((before - 0.25) * 100) / 100);
  Threats.stolenTool = { tool: k, amount: Math.round((before - tools[k]) * 100) / 100, day: Life.day, thief: r?.name || 'A thief' };
  toast(`🪓 ${r?.name || 'The thief'} stole your ${k} upgrade! (repair your tools)`);
  pushStory(`${r?.name || 'A thief'} made off with part of your ${k} upgrade.`, '🪓');
  renderStats();
  return true;
}
function captureRobber(r) {
  if (!r || r.kindTag !== 'robber') return false;
  const reward = { gold: 6, insight: 4 };
  inv.gold = (inv.gold || 0) + reward.gold;
  if (r.wanted) Threats.wanted[r.wanted] = 'captured';
  Threats.captured = (Threats.captured || 0) + 1;
  addRep('kind', 1);
  addRep('honest', 1);
  grantInsight(reward.insight, 'Alive bounty');
  removeRobber(r, false);
  toast(`🤝 You bring ${r.name} in alive — +6🪙, +4💡, reputation +2.`);
  pushStory(`Brought a robber in alive for the bounty.`, '🤝');
  saveCheckpoint();
  renderStats();
  return true;
}

function removeRobber(r, reward) {
  const ix = Threats.robbers.indexOf(r);
  if (ix >= 0) Threats.robbers.splice(ix, 1);
  scene.remove(r.mesh);
  if (r.prop) scene.remove(r.prop);
  if (r.interact) { const jx = interactables.indexOf(r.interact); if (jx >= 0) interactables.splice(jx, 1); }
  if (activeTask && activeTask.interact === r.interact) clearAutoTask();
  if (r.wanted && !Threats.wanted[r.wanted]) Threats.wanted[r.wanted] = 'driven';
  if (reward) {
    Threats.robbersDrivenOff++;
    Threats.bounties++;
    addRep('feared', 1);
    inv.gold += 3;
    grantInsight(3, 'Driven off a robber');
    toast(`🏆 ${r.name} driven off! (+3🪙, +3💡)`);
    chime(760);
  }
  saveCheckpoint();
  renderStats();
}
function killRobber(r) {
  r.hp = 0;
  burst(r.mesh.position.clone(), 0xffffff, 18, 2.2);
  removeRobber(r, true);
}
function attackRobber(r) {
  if (!r || playerDead || r.hp <= 0) return;
  if (player.position.distanceTo(r.mesh.position) > 4.6) return toast('⚠️ Too far — step closer.');
  if (playerAttackCd > 0) return;
  playerAttackCd = Math.max(0.35, window.__rpgSwing || 0.55);
  startAttack();
  setTimeout(() => {
    if (!r || r.hp <= 0 || playerDead) return;
    if (player.position.distanceTo(r.mesh.position) > 5.2) return;
    let dmg = Math.round(20 * meleeMult());
    if (critBuff > 0) { dmg = Math.round(dmg * 1.8); critBuff--; }
    r.hp -= dmg;
    wearWeapon(Loadout.melee, 0.5);
    spawnPopup(r.mesh.position.clone(), `-${dmg}`, '#ffd97a');
    chime(280);
    toast(`🪓 You strike the robber for ${dmg}!`);
    if (r.hp <= 0) killRobber(r);
    else if (r.hp < 20) r.state = 'flee';
    renderStats();
  }, 200);
}
function updateRobbers(t, dt) {
  for (let i = Threats.robbers.length - 1; i >= 0; i--) {
    const r = Threats.robbers[i];
    const home = homeSpot(HOME.lat, HOME.lon, 0);
    const pd = r.pos.distanceTo(player.position);
    if (r.poacher && r.state === 'poach') {
      if (!robberOpen) r.t += dt;
      if (r.t > 50) { removeRobber(r, false); toast('🪤 The poacher packs up and slips away.'); continue; }
    } else if (r.state === 'flee' || r.state === 'leave') {
      const away = r.pos.clone().sub(home);
      const stepped = tangentStep(r.pos, away, dt * (r.state === 'flee' ? 5.2 : 3.0));
      if (stepped) r.facing.lerp(stepped, 0.2).normalize();
      if (r.pos.distanceTo(home) > 20) { removeRobber(r, false); continue; }
    } else if (r.state === 'wait') {
      if (!robberOpen) r.t += dt;
      if (r.t > 9) { r.state = 'flee'; r.t = 0; toast(`${r.name} slips away into the dark.`); }
    } else {
      const toHome = home.clone().sub(r.pos);
      const stepped = tangentStep(r.pos, toHome, dt * 2.2);
      if (stepped) r.facing.lerp(stepped, 0.2).normalize();
      if (pd < 4.4 && !r.demanded) { r.demanded = true; r.state = 'wait'; openRobberDialog(r); }
      if (r.pos.distanceTo(home) < 4.5) {
        if (r.kind === 'rustler' && animals.length) {
          rustleHerd(r);
          r.state = 'flee';
        } else if (r.kind !== 'rustler' && stealTool(r)) {
          r.state = 'flee';
        } else {
          const stolenFood = Math.min(inv.food || 0, 2);
          if (stolenFood) inv.food -= stolenFood;
          if (inv.gold > 0) inv.gold -= 1;
          Threats.thefts++;
          toast(`💰 ${r.name} stole ${stolenFood}🍎 and 1🪙! (lanterns/dog/fences deter them)`);
        }
        r.state = 'flee';
        renderStats();
      }
    }
    const n = r.pos.clone().normalize();
    r.mesh.position.copy(r.pos).addScaledVector(n, Math.abs(Math.sin(t * 6 + r.pos.x)) * 0.06);
    r.facing.addScaledVector(n, -r.facing.dot(n)).normalize();
    faceAlong(r.mesh, r.pos, r.facing);
    if (r.interact) r.interact.pos.copy(r.mesh.position);
    if (r.kindTag === 'robber' && !r.poacher && r.hp < r.maxHp && r.state !== 'flee') r.state = 'flee';
  }
}
tickers.push((t, dt) => updateRobbers(t, dt));
tickers.push((t, dt) => {
  if (!isNight() || playerDead || sleeping || Life.day < 3) return;
  robberSpawnT += dt;
  if (robberSpawnT < 24) return;
  robberSpawnT = 0;
  // a known/trusted neighbour is a less tempting target
  const repShield = Math.min(0.08, (Threats.reputation || 0) * 0.008);
  const chance = 0.16 + (Life.gen - 1) * 0.04 + (threatLevel - 1) * 0.004 + (settings.difficulty === 'frontier' ? 0.12 : settings.difficulty === 'cozy' ? -0.08 : 0) - repShield - (Home.scarecrow ? 0.05 : 0) - Math.min(0.06, (Threats.feared || 0) * 0.005);
  if (!Threats.robbers.length && Math.random() < chance) spawnRobber(['thief', 'toll', 'rustler'][(Math.random() * 3) | 0]);
});


// --- huntable wildlife: deer and hare that flee, can be hunted for meat ---
const Prey = [];
const PREY_INFO = {
  deer: { name: 'Deer', icon: '🦌', hp: 45, food: 3, meat: 3, pelt: 1, fur: 0, scale: 1.0 },
  hare: { name: 'Hare', icon: '🐇', hp: 16, food: 1, meat: 1, pelt: 0, fur: 0, scale: 1.0 },
  boar: { name: 'Boar', icon: '🐗', hp: 75, food: 4, meat: 5, pelt: 1, fur: 2, scale: 1.0 },
};
function spawnPrey(kind, lat, lon) {
  const info = PREY_INFO[kind];
  if (!info) return null;
  const base = latLonToVec3(lat, lon, 0).normalize();
  const pos = base.clone().multiplyScalar(R + heightFor(base) + 0.08);
  const mesh = kind === 'deer' ? makeDeer() : kind === 'boar' ? makeBoar() : makeHare();
  mesh.scale.setScalar(info.scale);
  mesh.position.copy(pos);
  scene.add(mesh);
  const p = {
    kind, name: info.name, icon: info.icon, mesh, pos, lat, lon,
    facing: V3(-base.z, 0, base.x).normalize(), hp: info.hp, maxHp: info.hp,
    wt: rand(2, 5), tgt: null, phase: rand(6), dead: false, kindTag: 'prey',
  };
  const it = {
    id: 'prey' + kind + Date.now() % 100000 + (Math.random() * 999 | 0), pos: pos.clone(), prey: p, radius: 4.2,
    kind: `${info.icon} ${info.name.toUpperCase()}`,
    label: () => `${p.wounded ? '🩸 Wounded ' : ''}${info.name} ❤ ${Math.max(0, Math.ceil(p.hp))} — ${p.wounded ? 'follow and finish' : 'hunt (click / E)'}`,
    onUse: () => huntPrey(p),
  };
  p.interact = it;
  addInteract(it);
  Prey.push(p);
  return p;
}
function huntPrey(p) {
  if (!p || p.dead) return;
  if (p.interact) setAutoTask(p.interact);
}
function attackPrey(p) {
  if (!p || p.dead || playerDead) return;
  if (player.position.distanceTo(p.mesh.position) > 4.6) return toast('⚠️ Too far — step closer.');
  if (playerAttackCd > 0) return;
  playerAttackCd = Math.max(0.35, window.__rpgSwing || 0.55);
  startAttack();
  setTimeout(() => {
    if (!p || p.dead || playerDead) return;
    if (player.position.distanceTo(p.mesh.position) > 5.2) return;
    let dmg = Math.round(20 * meleeMult());
    if (critBuff > 0) { dmg = Math.round(dmg * 1.8); critBuff--; }
    p.hp -= dmg;
    wearWeapon(Loadout.melee, 0.4);
    spawnPopup(p.mesh.position.clone(), `-${dmg}`, '#ffd97a');
    chime(300); sfxHit();
    if (p.hp <= 0) killPrey(p);
    else {
      // wounded: it bolts, then tires — follow the blood trail to finish the hunt
      p.wounded = true;
      p.fleeT = 9;
      p.trail = p.trail || [];
      p.trail.push(p.pos.clone());
      p.bloodT = 0;
      toast(`🩸 ${p.name} is wounded and flees! Follow the blood trail.`);
      pushStory(`Wounded a ${p.name}; the trail leads into the ${p.lat > 8 ? 'forest' : 'fields'}.`, '🩸');
    }
    renderStats();
  }, 180);
}
function killPrey(p) {
  if (!p || p.dead) return;
  p.dead = true;
  const info = PREY_INFO[p.kind];
  scene.remove(p.mesh);
  if (p.interact) { const ix = interactables.indexOf(p.interact); if (ix >= 0) interactables.splice(ix, 1); }
  const px = Prey.indexOf(p); if (px >= 0) Prey.splice(px, 1);
  if (activeTask?.interact === p.interact) clearAutoTask();
  const wounded = !!p.wounded;
  const meat = Math.max(1, info.food - (wounded ? 1 : 0));
  inv.food = (inv.food || 0) + meat;
  const meatN = Math.max(1, (info.meat || 2) - (wounded ? 1 : 0));
  inv.meat = (inv.meat || 0) + meatN;
  if (info.pelt) inv.wool = (inv.wool || 0) + info.pelt;
  if (info.fur) inv.fur = (inv.fur || 0) + info.fur;
  const clean = (p.shotHits || 0) > 0 && p.shotHits <= 2 && !wounded;
  if (clean) { inv.food++; inv.meat++; grantInsight(1, 'Clean shot'); }
  Threats.venison = (Threats.venison || 0) + (p.kind === 'deer' ? 2 : 1);
  if (p.kind === 'boar') Threats.boars = (Threats.boars || 0) + 1;
  Life.stats.hunted = (Life.stats.hunted || 0) + 1;
  burst(p.mesh.position.clone(), 0xe8c96a, 18, 2.2);
  chime(620);
  toast(`${info.icon} ${p.name} hunted! (+${meat}🍎, +${meatN}🍖${info.pelt ? `, +${info.pelt}🐑 pelt` : ''}${info.fur ? `, +${info.fur} fur` : ''})${clean ? ' — clean shot! +1🍎 +1🍖' : wounded ? ' — trailed and finished' : ''}`);
  if (clean) pushStory(`A clean shot brought down a ${p.name}.`, '🎯');
  grantInsight(2, `Hunted a ${p.name}`);
  saveCheckpoint();
  renderStats();
  setTimeout(() => spawnPrey(p.kind, p.lat, p.lon), 55000);
}
function compassTo(worldPos) {
  const up = player.position.clone().normalize();
  const east = V3(-up.z, 0, up.x).normalize();
  const north = new THREE.Vector3().crossVectors(up, east).normalize();
  const d = worldPos.clone().sub(player.position);
  d.addScaledVector(up, -d.dot(up));
  if (d.lengthSq() < 1e-6) return 'right here';
  const ang = Math.atan2(d.dot(east), d.dot(north));
  const names = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'];
  return names[((Math.round(ang / (Math.PI / 4)) % 8) + 8) % 8];
}
function updatePrey(t, dt) {
  for (const p of Prey) {
    if (p.dead) continue;
    const n = p.pos.clone().normalize();
    const toP = player.position.clone().sub(p.pos);
    const flatP = toP.addScaledVector(n, -toP.dot(n));
    p.fleeT = Math.max(0, (p.fleeT || 0) - dt);
    let moveDir = null, speed = 0;
    if (flatP.length() < (p.fleeT > 0 ? 12 : 8)) {
      moveDir = flatP.clone().normalize().negate();
      const base = p.kind === 'hare' ? 6.0 : p.kind === 'boar' ? 4.2 : 5.0;
      speed = p.wounded ? base * (p.fleeT > 4 ? 0.9 : 0.45) : base;
    } else {
      p.wt -= dt;
      if (p.wt <= 0 || !p.tgt) {
        p.wt = rand(3, 7);
        const side = V3(rand(-1, 1), 0, rand(-1, 1)).normalize();
        p.tgt = n.clone().multiplyScalar(R).addScaledVector(side, 6).normalize();
      }
      const toT = p.tgt.clone().sub(p.pos);
      const flat = toT.addScaledVector(n, -toT.dot(n));
      if (flat.length() > 1) { moveDir = flat.normalize(); speed = 1.2; }
    }
    if (moveDir) {
      const stepped = tangentStep(p.pos, moveDir, dt * speed);
      if (stepped) p.facing.lerp(stepped, 0.2).normalize();
      p.pos.copy(p.pos.clone().normalize().multiplyScalar(R + heightFor(p.pos.clone().normalize()) + 0.08));
    }
    const nn = p.pos.clone().normalize();
    p.mesh.position.copy(p.pos).addScaledVector(nn, Math.abs(Math.sin(t * 5 + p.phase)) * 0.04);
    p.facing.addScaledVector(nn, -p.facing.dot(nn)).normalize();
    faceAlong(p.mesh, p.pos, p.facing);
    if (p.wounded) {
      p.bloodT = (p.bloodT || 0) - dt;
      if (p.bloodT <= 0) {
        p.bloodT = 0.7;
        p.trail = p.trail || [];
        p.trail.push(p.pos.clone());
        if (p.trail.length > 30) p.trail.shift();
        burst(p.pos.clone(), 0x8a1a1a, 2, 0.5);
      }
      p.trackT = (p.trackT || 0) - dt;
      if (p.trackT <= 0) {
        p.trackT = 6;
        const d = player.position.distanceTo(p.mesh.position);
        toast(`🩸 Blood trail: the ${p.name.toLowerCase()} is ~${Math.round(d)} paces ${compassTo(p.pos)}.`);
      }
    }
    const moved = p.lastPos ? p.pos.distanceTo(p.lastPos) : 0;
    (p.lastPos || (p.lastPos = p.pos.clone())).copy(p.pos);
    animateAnimal(p.mesh, t, Math.min(1, moved / Math.max(1e-4, dt * 5)), dt);
    if (p.interact) p.interact.pos.copy(p.mesh.position);
  }
}
tickers.push((t, dt) => updatePrey(t, dt));
for (const [k, la, lo] of [['deer', 17, 150], ['deer', 11, 162], ['deer', 4, 146], ['hare', 5, 45], ['hare', 9, 33], ['boar', 14, 168], ['boar', 7, 154]]) spawnPrey(k, la, lo);

// --- bounty board ---
const BOUNTIES = [
  { id: 'robber', name: 'Drive off a robber', icon: '⚠️', target: 1, get: () => Threats.robbersDrivenOff || 0, gold: 4, insight: 2 },
  { id: 'alive', name: 'Bring 2 robbers in alive', icon: '🤝', target: 2, get: () => Threats.captured || 0, gold: 8, insight: 4 },
  { id: 'wolves', name: 'Cull 2 wolves', icon: '🐺', target: 2, get: () => Threats.wolvesCulled || 0, gold: 4, insight: 2 },
  { id: 'venison', name: 'Bring 2 venison', icon: '🦌', target: 2, get: () => Threats.venison || 0, gold: 5, insight: 2 },
  { id: 'bear', name: 'Best a polar bear', icon: '🐻', target: 1, get: () => Threats.bearsBested || 0, gold: 6, insight: 3 },
  { id: 'boar', name: 'Hunt 2 boar', icon: '🐗', target: 2, get: () => Threats.boars || 0, gold: 6, insight: 3 },
  { id: 'fish', name: 'Catch 3 fish', icon: '🐟', target: 3, get: () => Life.stats.fishCaught || 0, gold: 4, insight: 2 },
];
// Rotating dawn contracts. Each morning the board offers three short jobs
// from villagers across the planet, giving every day a fresh reason to set out.
const DAILY_DEFS = {
  fish: { icon: '🐟', name: 'Catch {n} fish', need: 3, stat: () => Life.stats.fishCaught || 0, gold: 4, insight: 2, giver: 'Marina' },
  venison: { icon: '🦌', name: 'Bring {n} venison', need: 2, stat: () => Threats.venison || 0, gold: 5, insight: 2, giver: 'Ash' },
  boar: { icon: '🐗', name: 'Hunt {n} boar', need: 2, stat: () => Threats.boars || 0, gold: 6, insight: 3, giver: 'Cinder' },
  wood: { icon: '🪵', name: 'Chop {n} wood', need: 6, stat: () => Life.stats.woodChopped || 0, gold: 4, insight: 2, giver: 'Elowen' },
  harvest: { icon: '🌾', name: 'Harvest {n} crops', need: 2, stat: () => Life.stats.harvests || 0, gold: 5, insight: 2, giver: 'Rowan' },
  wolves: { icon: '🐺', name: 'Cull {n} wolf', need: 1, stat: () => Threats.wolvesCulled || 0, gold: 5, insight: 2, giver: 'Siku' },
  robbers: { icon: '⚠️', name: 'Drive off {n} robber', need: 1, stat: () => Threats.robbersDrivenOff || 0, gold: 5, insight: 2, giver: 'Neri' },
  'deliver-fish': { icon: '🐟', name: 'Deliver {n} fish to Zara', need: 3, deliver: 'fish', gold: 8, insight: 3, giver: 'Zara' },
  'deliver-stone': { icon: '🪨', name: 'Deliver {n} stone to Brann', need: 4, deliver: 'stone', gold: 7, insight: 2, giver: 'Brann' },
  'deliver-wool': { icon: '🐑', name: 'Deliver {n} wool to Neri', need: 2, deliver: 'wool', gold: 6, insight: 2, giver: 'Neri' },
  'deliver-meal': { icon: '🍲', name: 'Deliver {n} meal to Ash', need: 1, deliver: 'meal', gold: 6, insight: 3, giver: 'Ash' },
};
function genDailyContracts() {
  const kinds = Object.keys(DAILY_DEFS).sort(() => Math.random() - 0.5).slice(0, 3);
  return kinds.map((kind, i) => {
    const d = DAILY_DEFS[kind];
    return { id: 'dc' + Life.day + '-' + i, kind, need: d.need, baseline: d.stat ? d.stat() : 0, claimed: false };
  });
}
function dailyContractDef(c) { return DAILY_DEFS[c?.kind] || null; }
function dailyProgress(c) {
  const d = dailyContractDef(c);
  if (!d) return 0;
  if (d.deliver) return Math.min(c.need, Math.floor(inv[d.deliver] || 0));
  return Math.min(c.need, Math.max(0, (d.stat() || 0) - (c.baseline || 0)));
}
function claimDaily(c) {
  const d = dailyContractDef(c);
  if (!d || !c || c.claimed) return;
  if (dailyProgress(c) < c.need) { toast('📋 That contract is not finished yet.'); return; }
  if (d.deliver && !removeItems({ [d.deliver]: c.need })) { toast('📋 The goods are not in your pack.'); return; }
  c.claimed = true;
  earnGold(d.gold);
  grantInsight(d.insight, `Contract: ${d.giver}`);
  Threats.contracts = (Threats.contracts || 0) + 1;
  toast(`📋 Contract complete — ${d.giver} pays ${d.gold}🪙 and ${d.insight}💡.`);
  chime(860);
  saveCheckpoint();
  renderBounty();
  renderStats();
}
function overnightContracts() {
  Life.dailyContracts = genDailyContracts();
  overnightNews.push('📋 three new contracts are pinned to the bounty board');
}
const BountyClaimed = {};
let bountyOpen = false;
function openBounty() {
  if (playerDead) return;
  bountyOpen = true;
  document.getElementById('bounty-overlay').classList.remove('hidden');
  renderBounty();
  chime(520);
}
function closeBounty() {
  bountyOpen = false;
  document.getElementById('bounty-overlay').classList.add('hidden');
}
function claimBounty(id) {
  const b = BOUNTIES.find((x) => x.id === id);
  if (!b || BountyClaimed[id]) return;
  if ((b.get() || 0) < b.target) { toast('🎯 Not done yet.'); return; }
  BountyClaimed[id] = true;
  const bonus = (Threats.honest || 0) >= 5 ? 1 : 0;
  inv.gold = (inv.gold || 0) + b.gold + bonus;
  Threats.bounties = (Threats.bounties || 0) + 1;
  addRep('honest', 1);
  grantInsight(b.insight, `Bounty: ${b.name}`);
  toast(`🎯 Bounty claimed — ${b.name}! (+${b.gold + bonus}🪙, +${b.insight}💡)`);
  chime(880);
  saveCheckpoint();
  renderBounty();
  renderStats();
}
function renderBounty() {
  const body = document.getElementById('bounty-body');
  if (!body) return;
  body.innerHTML = '';
  const dh = document.createElement('div');
  dh.className = 'journal-eyebrow';
  dh.textContent = `DAILY CONTRACTS · DAY ${Life.day}`;
  body.appendChild(dh);
  if (!Life.dailyContracts.length) {
    const row = document.createElement('div');
    row.className = 'almanac-row';
    row.innerHTML = '<span class="when">📋</span><span class="what">No contracts yet — sleep until dawn.</span>';
    body.appendChild(row);
  }
  for (const c of Life.dailyContracts) {
    const d = dailyContractDef(c);
    if (!d) continue;
    const prog = dailyProgress(c);
    const row = document.createElement('div');
    row.className = 'almanac-row' + (!c.claimed && prog >= c.need ? ' hazard' : '');
    row.innerHTML = `<span class="when">${d.icon}</span><span class="what"><b>${d.name.replace('{n}', c.need)}</b> — ${prog}/${c.need} · ${d.giver} · ${d.gold}🪙 ${d.insight}💡</span>`;
    if (c.claimed) {
      const s = document.createElement('span'); s.className = 'ok'; s.textContent = 'paid ✓'; row.appendChild(s);
    } else {
      const btn = document.createElement('button');
      btn.className = 'loadout-btn';
      btn.style.width = 'auto'; btn.style.padding = '5px 12px'; btn.style.fontSize = '11px';
      btn.disabled = prog < c.need;
      btn.textContent = prog >= c.need ? 'Claim' : 'In progress';
      btn.onclick = () => claimDaily(c);
      row.appendChild(btn);
    }
    body.appendChild(row);
  }
  const bh = document.createElement('div');
  bh.className = 'journal-eyebrow';
  bh.style.marginTop = '8px';
  bh.textContent = 'BOUNTIES';
  body.appendChild(bh);
  for (const b of BOUNTIES) {
    const prog = Math.min(b.target, b.get() || 0);
    const claimed = !!BountyClaimed[b.id];
    const row = document.createElement('div');
    row.className = 'almanac-row' + (claimed ? '' : prog >= b.target ? ' hazard' : '');
    row.innerHTML = `<span class="when">${b.icon}</span><span class="what"><b>${b.name}</b> — ${prog}/${b.target}</span>`;
    if (claimed) {
      const s = document.createElement('span'); s.className = 'ok'; s.textContent = 'claimed ✓'; row.appendChild(s);
    } else {
      const btn = document.createElement('button');
      btn.className = 'loadout-btn';
      btn.style.width = 'auto'; btn.style.padding = '5px 12px'; btn.style.fontSize = '11px';
      btn.disabled = prog < b.target;
      btn.textContent = prog >= b.target ? 'Claim' : 'In progress';
      btn.onclick = () => claimBounty(b.id);
      row.appendChild(btn);
    }
    body.appendChild(row);
  }
  const wh = document.createElement('div');
  wh.className = 'journal-eyebrow';
  wh.style.marginTop = '8px';
  wh.textContent = 'WANTED OUTLAWS';
  body.appendChild(wh);
  for (const w of WANTED) {
    const status = Threats.wanted?.[w.name] || 'at large';
    const row = document.createElement('div');
    row.className = 'almanac-row' + (status === 'captured' ? ' hazard' : '');
    row.innerHTML = `<span class="when">🎯</span><span class="what"><b>${w.name}</b> — ${w.kind} · ${status}</span>`;
    if (status === 'captured') {
      const btn = document.createElement('button');
      btn.className = 'loadout-btn';
      btn.style.width = 'auto'; btn.style.padding = '5px 12px'; btn.style.fontSize = '11px';
      btn.textContent = 'Deliver (10🪙)';
      btn.onclick = () => claimWanted(w.name);
      row.appendChild(btn);
    } else if (status !== 'claimed') {
      const s = document.createElement('span'); s.className = 'warn'; s.textContent = 'bring in alive';
      row.appendChild(s);
    }
    body.appendChild(row);
  }
}

function attachAmbientHunt(entry) {
  if (!entry || !entry.hunt) return;
  const apex = !!entry.hunt.apex;
  const it = {
    id: 'ambienthunt' + (++ambientHuntSeq), pos: entry.mesh.position.clone(),
    radius: 4.2, kind: apex ? '⚠️ APEX PREDATOR' : '🐾 WILDLIFE', ambient: entry,
    label: () => `${entry.hunt.icon || '🐾'} ${apex ? 'APEX — ' : 'Hunt '}${entry.hunt.name}`,
    onUse: () => huntAmbient(entry),
  };
  addInteract(it);
  entry.interact = interactables[interactables.length - 1];
}
// Apex predators belong to a biome. Outside it they lose their stride and
// their bite, refuse to start a new hunt, and head home instead of following
// the traveler across the planet.
function apexBiomeInfo(entry) {
  const h = entry?.hunt || {};
  const homeBiome = h.biome || entry?.homeBiome || (entry?.home ? biomeAt(entry.home) : null);
  const n = entry?.mesh ? entry.mesh.position.clone().normalize() : null;
  const inBiome = !homeBiome || !n ? true : biomeAt(n) === homeBiome;
  const homeDist = entry?.home && n ? entry.home.angleTo(n) * R : 0;
  const range = h.range || 18;
  return {
    homeBiome,
    inBiome,
    homeDist,
    range,
    outside: !!homeBiome && (!inBiome || homeDist > range),
  };
}
function apexPlaceName(biome) {
  return BIOME_META[biome]?.name || 'its home ground';
}
function apexComfortWarning(entry) {
  if (entry.comfortAnnounced) return;
  entry.comfortAnnounced = true;
  const h = entry.hunt || {};
  toast(`${h.icon || '⚠️'} The ${h.name || 'predator'} belongs to ${apexPlaceName(h.biome || entry.homeBiome)} — it turns back.`);
}
// Ground danger ring shared by predators. A committed strike is telegraphed
// on the surface so a Q dash can slip through it for a Perfect Dodge.
function makeDangerRing(target) {
  if (target.dangerRing) return target.dangerRing;
  const g = new THREE.Group();
  const m = new THREE.MeshBasicMaterial({ color: 0xff3b30, transparent: true, opacity: 0.32, side: THREE.DoubleSide, depthWrite: false });
  g.add(new THREE.Mesh(new THREE.RingGeometry(0.85, 1.3, 32).rotateX(-Math.PI / 2), m));
  g.visible = false;
  scene.add(g);
  target.dangerRing = g;
  target.dangerRingMat = m;
  return g;
}
function updateDangerRing(target, remain, max, river = false) {
  const g = makeDangerRing(target);
  g.visible = true;
  const n = target.mesh.position.clone().normalize();
  const ground = river ? Math.max(0.12, heightFor(n)) : heightFor(n);
  const p = n.clone().multiplyScalar(R + ground + 0.09);
  g.position.copy(p);
  orientOnSphere(g, p, 0);
  const t = 1 - Math.max(0, remain) / Math.max(0.001, max);
  g.scale.setScalar(1 + t * 0.9);
  target.dangerRingMat.opacity = 0.2 + t * 0.42;
}
function hideDangerRing(target) {
  if (target?.dangerRing) target.dangerRing.visible = false;
}
function apexStrike(entry, h, damageMult, river) {
  const mesh = entry.mesh;
  const special = h.guardianSpecial;
  let d = mesh.position.distanceTo(player.position);
  const n = mesh.position.clone().normalize();
  if ((special === 'lunge' || special === 'pounce' || special === 'leap') && d < 9) {
    const flat = player.position.clone().sub(mesh.position);
    flat.addScaledVector(n, -flat.dot(n));
    if (flat.lengthSq() > 1e-6) {
      const dir = flat.normalize();
      const step = special === 'lunge' ? Math.min(2.8, Math.max(0, d - (h.attackRange || 2.6))) : Math.max(0, d - 1.25);
      const ax = new THREE.Vector3().crossVectors(n, dir).normalize();
      mesh.position.applyAxisAngle(ax, step / R);
      const nn = mesh.position.clone().normalize();
      const ground = river ? Math.max(0.12, heightFor(nn)) : heightFor(nn);
      mesh.position.copy(nn.multiplyScalar(R + ground + 0.05));
      faceAlong(mesh, mesh.position, dir);
      d = mesh.position.distanceTo(player.position);
      burst(mesh.position.clone().addScaledVector(nn, 0.08), special === 'lunge' ? 0x6ac7a8 : 0xffd97a, 18, 2.2);
    }
  }
  const range = (h.attackRange || 2.6) + (special ? 1.1 : 0.7);
  if (d <= range) {
    const mult = special ? 1.12 : 1;
    damagePlayer(Math.max(1, Math.round((h.damage || 18) * damageMult * threatScale() * mult)), mesh.position.clone(), `the ${h.name}`);
    burst(player.position.clone().addScaledVector(player.position.clone().normalize(), 0.9), 0xe03131, 10, 1.8);
    chime(150);
    if (!entry.hitAnnounced) {
      entry.hitAnnounced = true;
      toast(`${h.icon || '⚠️'} The ${h.name} strikes! Run or get to range!`);
    }
  } else {
    spawnPopup(player.position.clone(), 'MISS', '#9fdcff', true);
    chime(520);
    if (!entry.hitAnnounced) {
      entry.hitAnnounced = true;
      toast(`💨 ${h.icon || '⚠️'} The ${h.name} commits — you slip just out of reach!`);
    }
  }
  hideDangerRing(entry);
}
// Apex predators do not wait to be attacked: they pick up the traveler within
// sight range, close the distance, and strike. With a first-generation axe the
// best option is to run; javelins, bows and firearms are the real answer.
function updateApexPredator(entry, t, dt, river = false) {
  const h = entry?.hunt;
  if (!h || !h.apex || entry.dead) return false;
  const mesh = entry.mesh;
  const n = mesh.position.clone().normalize();
  const biomeInfo = apexBiomeInfo(entry);
  const outside = biomeInfo.outside;
  const playerLeftBiome = !!biomeInfo.homeBiome && biomeAt(player.position.clone().normalize()) !== biomeInfo.homeBiome;
  // Out of their element, apex predators lose their stride and their bite.
  const speedMult = outside ? (h.offBiomeSpeed ?? 0.45) : 1;
  const damageMult = outside ? (h.offBiomeDamage ?? 0.4) : 1;
  const resolve = h.resolve || 0.95;
  entry.discomfort = Math.max(0, (entry.discomfort || 0) + ((outside || (entry.aggro && playerLeftBiome)) ? dt : -dt * 2.5));
  entry.attackCd = Math.max(0, (entry.attackCd || 0) - dt);
  if (playerDead && entry.windup > 0) { entry.windup = 0; hideDangerRing(entry); }
  if (entry.windup > 0) {
    entry.windup -= dt;
    const toP = player.position.clone().sub(mesh.position);
    const flat = toP.clone();
    flat.addScaledVector(n, -flat.dot(n));
    if (flat.lengthSq() > 1e-6) faceAlong(mesh, mesh.position, flat.normalize());
    updateDangerRing(entry, entry.windup, entry.windupMax || 0.6, river);
    if (entry.windup <= 0) {
      entry.windup = 0;
      apexStrike(entry, h, damageMult, river);
      entry.attackCd = (h.attackCd || 1.4) * (outside ? 1.6 : 1);
    }
    if (entry.interact) entry.interact.pos.copy(mesh.position);
    animateAnimal(mesh, t, 0.35, dt);
    return true;
  }
  const sight = h.sight || 12;
  const dPlayer = mesh.position.distanceTo(player.position);
  if (!playerDead && (dPlayer < sight || entry.aggro)) {
    if (entry.aggro && (dPlayer > sight * 2.4 || playerLeftBiome || entry.discomfort > resolve)) {
      // The traveler escaped the biome, or the predator has been uncomfortable
      // long enough: give up the chase and head home.
      const discomfortGiveUp = outside || playerLeftBiome || entry.discomfort > resolve;
      entry.aggro = false;
      entry.aggroAnnounced = false;
      entry.hitAnnounced = false;
      entry.returning = true;
      entry.discomfort = 0;
      entry.windup = 0;
      hideDangerRing(entry);
      if (discomfortGiveUp) apexComfortWarning(entry);
    } else if (!entry.aggro && (outside || playerLeftBiome)) {
      // Do not start a new hunt outside the predator's home biome.
      entry.returning = true;
    } else {
      entry.aggro = true;
      entry.returning = false;
      if (!entry.aggroAnnounced) {
        entry.aggroAnnounced = true;
        toast(h.warning || `${h.icon || '⚠️'} The ${h.name} has caught your scent — run!`);
        chime(160);
        if (h.name === 'Crocodile' || h.name === 'Hippo') sfxCroc(); else sfxRoar(h.name);
      }
      const toP = player.position.clone().sub(mesh.position);
      const flat = toP.clone();
      flat.addScaledVector(n, -flat.dot(n));
      if (mesh.position.distanceTo(player.position) > (h.attackRange || 2.6)) {
        if (flat.lengthSq() > 1e-6) {
          const dir = flat.normalize();
          const step = Math.min(dPlayer, (h.speed || 3.5) * speedMult * dt);
          const ax = new THREE.Vector3().crossVectors(n, dir).normalize();
          mesh.position.applyAxisAngle(ax, step / R);
          const nn = mesh.position.clone().normalize();
          const ground = river ? Math.max(0.12, heightFor(nn)) : heightFor(nn);
          mesh.position.copy(nn).multiplyScalar(R + ground + 0.05);
          faceAlong(mesh, mesh.position, dir);
        }
      } else if (entry.attackCd <= 0) {
        entry.windup = entry.windupMax = h.windup || (h.guardianSpecial ? 0.9 : 0.55);
        entry.attackCd = (h.attackCd || 1.4) + entry.windup;
        entry.hitAnnounced = false;
        updateDangerRing(entry, entry.windup, entry.windupMax, river);
        spawnPopup(mesh.position.clone(), '❗', '#ff6b6b', true);
        chime(140);
        if (h.name === 'Crocodile' || h.name === 'Hippo') sfxCroc(); else sfxRoar(h.name);
      }
      if (entry.interact) entry.interact.pos.copy(mesh.position);
      animateAnimal(mesh, t, outside ? 0.55 : 1, dt);
      return true;
    }
  }
  if (entry.returning) {
    entry.windup = 0;
    hideDangerRing(entry);
    const homePos = entry.home.clone().multiplyScalar(R + (river ? 0.14 : heightFor(entry.home) + 0.05));
    if (mesh.position.distanceTo(homePos) > 0.9) {
      const toHome = homePos.clone().sub(mesh.position);
      const flat = toHome.clone();
      flat.addScaledVector(n, -flat.dot(n));
      if (flat.lengthSq() > 1e-6) {
        const dir = flat.normalize();
        const ax = new THREE.Vector3().crossVectors(n, dir).normalize();
        const returnSpeed = outside ? 1.2 : 1.8;
        mesh.position.applyAxisAngle(ax, Math.min(mesh.position.distanceTo(homePos), returnSpeed * dt) / R);
        const nn = mesh.position.clone().normalize();
        const ground = river ? Math.max(0.12, heightFor(nn)) : heightFor(nn);
        mesh.position.copy(nn.clone().multiplyScalar(R + ground + 0.05));
        faceAlong(mesh, mesh.position, dir);
        if (entry.interact) entry.interact.pos.copy(mesh.position);
        animateAnimal(mesh, t, 0.7, dt);
        return true;
      }
    }
    entry.returning = false;
    entry.discomfort = 0;
    entry.comfortAnnounced = false;
  }
  return false;
}
function huntAmbient(entry) {
  if (!entry || entry.dead || playerDead) return;
  if (player.position.distanceTo(entry.mesh.position) > 4.6) return toast('⚠️ Too far — step closer.');
  if (playerAttackCd > 0) return;
  huntVisualT = 1.25;
  playerAttackCd = Math.max(0.35, window.__rpgSwing || 0.55);
  startAttack();
  setTimeout(() => {
    if (!entry || entry.dead || playerDead) return;
    if (player.position.distanceTo(entry.mesh.position) > 5.4) return;
    const h = entry.hunt || {};
    let dmg = Math.round(18 * meleeMult());
    if (h.apex) dmg = Math.max(1, Math.round(dmg * 0.22)); // hide and muscle absorb an axe blow
    if (critBuff > 0) { dmg = Math.round(dmg * 1.8); critBuff--; }
    entry.hp -= dmg;
    entry.hitFlash = 1;
    wearWeapon(Loadout.melee, 0.3);
    spawnPopup(entry.mesh.position.clone(), `-${dmg}`, '#ffd97a');
    chime(300); sfxHit();
    if (entry.hp <= 0) killAmbient(entry);
    else if (h.apex) {
      entry.fleeT = 0;
      const info = apexBiomeInfo(entry);
      const playerLeftBiome = !!info.homeBiome && biomeAt(player.position.clone().normalize()) !== info.homeBiome;
      if (info.outside || playerLeftBiome) {
        entry.aggro = false;
        entry.returning = true;
        entry.discomfort = 0;
        entry.comfortAnnounced = true;
        toast(`🪓 The ${h.name} is too uncomfortable to fight here — it retreats toward its territory.`);
      } else {
        entry.aggro = true;
        entry.returning = false;
        entry.aggroAnnounced = true;
        entry.attackCd = Math.min(entry.attackCd || 0.4, 0.45);
        toast(`🪓 Your axe barely bites the ${h.name} — it turns on you! Run!`);
      }
    } else {
      entry.fleeT = 6;
      toast(`🩸 The ${h.name} bolts — follow and finish the hunt.`);
    }
    renderStats();
  }, 180);
}
function killAmbient(entry) {
  if (!entry || entry.dead) return;
  const h = entry.hunt || {};
  entry.dead = true;
  entry.windup = 0;
  hideDangerRing(entry);
  const parent = entry.mesh.parent || scene;
  entry.parent = parent;
  parent.remove(entry.mesh);
  if (entry.interact) {
    const ix = interactables.indexOf(entry.interact);
    if (ix >= 0) interactables.splice(ix, 1);
    if (activeTask?.interact === entry.interact) clearAutoTask();
    entry.interact = null;
  }
  const meatN = Math.max(1, h.meat || 1);
  inv.meat = (inv.meat || 0) + meatN;
  if (h.fur) inv.fur = (inv.fur || 0) + h.fur;
  if (h.pelt) inv.wool = (inv.wool || 0) + h.pelt;
  burst(entry.mesh.position.clone(), 0xe8c96a, 18, 2.2);
  chime(620);
  toast(`🍖 ${h.icon || '🐾'} ${h.name || 'Game'} hunted! (+${meatN}🍖${h.fur ? `, +${h.fur} fur` : ''}${h.pelt ? `, +${h.pelt} wool` : ''})`);
  if (onGainXp) onGainXp(h.apex ? 35 : 16, entry.mesh.position.clone());
  grantInsight(h.apex ? 3 : 1, `Hunted a ${h.name || 'creature'}`);
  if (entry.artifactGuardian) {
    const msg = claimArtifact(entry.artifactGuardian);
    if (msg) toast(msg);
  }
  saveCheckpoint();
  renderStats();
  entry.respawnTimer = setTimeout(() => {
    if (!entry.dead) return;
    reviveAmbient(entry);
  }, 75000);
}
function reviveAmbient(entry) {
  if (!entry) return;
  entry.dead = false;
  entry.maxHp = Math.round((entry.baseMaxHp || entry.maxHp || 20) * threatScale());
  entry.hp = entry.maxHp;
  entry.fleeT = 0;
  entry.aggro = false;
  entry.returning = false;
  entry.aggroAnnounced = false;
  entry.hitAnnounced = false;
  entry.attackCd = 0;
  entry.discomfort = 0;
  entry.comfortAnnounced = false;
  entry.windup = 0;
  hideDangerRing(entry);
  entry.respawnTimer = null;
  (entry.parent || scene).add(entry.mesh);
  attachAmbientHunt(entry);
}
function addAmbientWanderer(meshObj, lat, lon, radius = 2.4, speed = 0.22, phase = rand(Math.PI * 2), hunt = null) {
  const home = latLonToVec3(lat, lon, 0).normalize();
  const east = V3(-home.z, 0, home.x);
  if (east.lengthSq() < 1e-6) east.set(1, 0, 0);
  east.normalize();
  const north = new THREE.Vector3().crossVectors(home, east).normalize();
  const start = home.clone().multiplyScalar(R + heightFor(home) + 0.06);
  meshObj.position.copy(start);
  scene.add(meshObj);
  const homeBiome = hunt ? (hunt.biome || biomeAt(home)) : null;
  if (hunt) hunt.biome = hunt.biome || homeBiome;
  const entry = { mesh: meshObj, home, homeBiome, radius, speed, phase, dead: false, hp: hunt?.hp || 20, maxHp: hunt?.hp || 20, baseMaxHp: hunt?.hp || 20, hunt, kindTag: 'ambient', fleeT: 0, returning: false, discomfort: 0, comfortAnnounced: false, respawnTimer: null };
  ambientWanderers.push(entry);
  if (hunt) attachAmbientHunt(entry);
  let prev = start.clone();
  tickers.push((t, dt) => {
    if (entry.dead) return;
    if (updateApexPredator(entry, t, dt, false)) return;
    const a = t * speed + phase;
    const n = home.clone()
      .addScaledVector(east, Math.sin(a) * radius / R)
      .addScaledVector(north, Math.sin(a * 0.73 + 1.3) * radius * 0.55 / R)
      .normalize();
    const p = n.clone().multiplyScalar(R + heightFor(n) + 0.05);
    if (entry.fleeT > 0) {
      entry.fleeT -= dt;
      const away = p.clone().sub(player.position);
      away.addScaledVector(n, -away.dot(n));
      if (away.lengthSq() > 1e-6) p.addScaledVector(away.normalize(), dt * 0.8);
      p.copy(p.clone().normalize().multiplyScalar(R + heightFor(p.clone().normalize()) + 0.05));
    }
    const step = p.clone().sub(prev);
    if (step.lengthSq() > 1e-5) {
      const dir = step.clone().addScaledVector(n, -step.dot(n));
      if (dir.lengthSq() > 1e-6) faceAlong(meshObj, p, dir.normalize());
    }
    meshObj.position.copy(p);
    if (entry.interact) entry.interact.pos.copy(p);
    const hop = meshObj.userData.ambientHop || 0;
    if (hop) meshObj.position.addScaledVector(n, Math.abs(Math.sin(t * (meshObj.userData.hopSpeed || 5) + phase)) * hop);
    prev.copy(p);
    animateAnimal(meshObj, t, 0.4, dt);
  });
  return entry;
}
const deerA = makeDeer(); addAmbientWanderer(deerA, 20, 148, 3.2, 0.16, rand(Math.PI * 2), { name: 'Deer', icon: '🦌', hp: 45, meat: 3, pelt: 1 });
const deerB = makeDeer(); addAmbientWanderer(deerB, 23, 164, 2.7, 0.13, 2.1, { name: 'Deer', icon: '🦌', hp: 45, meat: 3, pelt: 1 });
const deerC = makeDeer(); addAmbientWanderer(deerC, 25, 153, 2.4, 0.18, 4.4, { name: 'Deer', icon: '🦌', hp: 45, meat: 3, pelt: 1 });
for (const [la, lo, ph] of [[4, 32, 0.8], [8, 45, 2.6]]) {
  const hare = makeHare(0xb9885a, ['#8a5a33', '#d9b988', '#f3e9dc']);
  hare.userData.ambientHop = 0.1; hare.userData.hopSpeed = 4.6;
  addAmbientWanderer(hare, la, lo, 1.7, 0.34, ph, { name: 'Hare', icon: '🐇', hp: 16, meat: 1 });
}
for (const [la, lo, ph] of [[53, 116, 1.2], [56, 142, 3.8], [58, 100, 5.2], [51, 151, 2.4]]) {
  const hare = makeHare(0xe9e4d8, ['#f7f2e6', '#c9c2b4', '#ffffff']);
  hare.userData.ambientHop = 0.13; hare.userData.hopSpeed = 4.2;
  addAmbientWanderer(hare, la, lo, 1.8, 0.3, ph, { name: 'Snow Hare', icon: '🐇', hp: 18, meat: 2 });
}
for (const [la, lo, ph] of [[7, 116, 0.4], [13, 103, 3.1], [15, 119, 5.5]]) {
  const fennec = makeFennec();
  addAmbientWanderer(fennec, la, lo, 1.9, 0.3, ph, { name: 'Fennec', icon: '🦊', hp: 18, meat: 1, fur: 1 });
}
for (const [la, lo, ph] of [[18, 318, 1.1], [16, 340, 3.4], [12, 310, 5.8], [21, 335, 0.2]]) {
  const lizard = makeEmberLizard();
  addAmbientWanderer(lizard, la, lo, 1.25, 0.5, ph, { name: 'Ember Lizard', icon: '🦎', hp: 12, meat: 1 });
}

// ---------- southern continents: Golden Savannah, Great River, Mangrove Delta ----------
const southGroup = new THREE.Group(); scene.add(southGroup);
function findSouthSpot(lonMin, lonMax, latMin, latMax, biome, minH = 0.2) {
  for (let k = 0; k < 48; k++) {
    const la = rand(latMin, latMax), lo = rand(lonMin, lonMax);
    const n = latLonToVec3(la, lo, 0).normalize();
    if (biomeAt(n) === biome && heightFor(n) > minH) return [la, lo, n];
  }
  return null;
}
function putSouth(obj, la, lo, h = 0.04, yaw = rand(Math.PI * 2)) {
  const n = latLonToVec3(la, lo, 0).normalize();
  orientOnSphere(obj, n.clone().multiplyScalar(R + heightFor(n) + h), yaw);
  southGroup.add(obj);
  return obj;
}
for (let i = 0; i < 24; i++) {
  const spot = findSouthSpot(66, 162, -66, -24, 'savannah', 0.22);
  if (!spot) continue;
  const tree = putSouth(makeAcacia(rand(2.8, 4.4)), spot[0], spot[1], 0, rand(Math.PI * 2));
  if (i % 4 === 0) addChoppableTree(tree, spot[0], spot[1], 'Acacia', 0xd9b166);
}
for (let i = 0; i < 28; i++) {
  const spot = findSouthSpot(6, 54, -50, -15, 'mangrove', 0.12);
  if (!spot) continue;
  const tree = putSouth(makeMangrove(rand(3.1, 4.6)), spot[0], spot[1], 0, rand(Math.PI * 2));
  if (i % 5 === 0) addChoppableTree(tree, spot[0], spot[1], 'Mangrove', 0x3f7a4a);
}
// reed & cattail clusters and river stones hugging the meandering mountain-to-sea river banks
const _reedStemM = smat(0x4f7f42, { roughness: 0.88 });
const _reedLeafM = smat(0x699a4f, { roughness: 0.9 });
const _cattailM = smat(0x5a361e, { roughness: 0.94 });
const _riverStoneM = furM('riv-stone', 0x736958, ['#575044', '#8e8471', '#5a6e4c'], { pattern: 'stone', n: 90 });
for (let i = 0; i < 84; i++) {
  const la = rand(-45, 38);
  const rc = riverCenterLon(la), rw = riverHalfWidth(la);
  if (rw < 0.35) continue;
  const side = i % 2 ? -1 : 1;
  const lo = rc + side * (rw + rand(0.75, 2.35));
  const n = latLonToVec3(la, lo, 0).normalize();
  const h = heightFor(n);
  if (h < 0.03 || h > 0.42) continue;
  const clump = new THREE.Group();
  for (let k = 0; k < 3; k++) {
    const rh = rand(0.65, 1.15);
    const ox = rand(-0.22, 0.22), oz = rand(-0.22, 0.22);
    const stalk = mesh(new THREE.CylinderGeometry(0.016, 0.026, rh, 5), _reedStemM, ox, rh * 0.5, oz, false);
    stalk.rotation.z = rand(-0.18, 0.18); stalk.rotation.x = rand(-0.18, 0.18);
    clump.add(stalk);
    if (k === 0 && i % 2 === 0) {
      const head = mesh(new THREE.CapsuleGeometry(0.042, 0.18, 4, 7), _cattailM, ox, rh * 0.86, oz, false);
      head.rotation.copy(stalk.rotation);
      clump.add(head);
    }
    const blade = mesh(new THREE.ConeGeometry(0.038, rh * 0.72, 4), _reedLeafM, ox + rand(-0.08, 0.08), rh * 0.34, oz + rand(-0.08, 0.08), false);
    blade.rotation.z = rand(-0.45, 0.45);
    clump.add(blade);
  }
  putSouth(clump, la, lo, -0.02, rand(Math.PI * 2));
}
for (let i = 0; i < 28; i++) {
  const la = rand(-45, 39);
  const rc = riverCenterLon(la), rw = riverHalfWidth(la);
  if (rw < 0.35) continue;
  const side = i % 2 ? -1 : 1;
  const lo = rc + side * (rw + rand(0.45, 2.2));
  const n = latLonToVec3(la, lo, 0).normalize();
  if (heightFor(n) < 0.02) continue;
  const rock = mesh(new THREE.IcosahedronGeometry(rand(0.22, 0.46), 1), _riverStoneM, 0, 0.08, 0, false);
  rock.scale.set(rand(1.0, 1.45), rand(0.42, 0.65), rand(0.9, 1.3));
  putSouth(rock, la, lo, 0.02, rand(Math.PI * 2));
}
// The river is a living place: fish, crocodiles and hippos.
function addRiverWanderer(meshObj, lat, lon, radius = 2.2, speed = 0.14, phase = rand(Math.PI * 2), hunt = null) {
  const home = latLonToVec3(lat, lon, 0).normalize();
  const east = V3(-home.z, 0, home.x); if (east.lengthSq() < 1e-6) east.set(1, 0, 0); east.normalize();
  const north = new THREE.Vector3().crossVectors(home, east).normalize();
  meshObj.position.copy(home).multiplyScalar(R + 0.14);
  scene.add(meshObj);
  const homeBiome = hunt ? (hunt.biome || biomeAt(home)) : null;
  if (hunt) hunt.biome = hunt.biome || homeBiome;
  const entry = { mesh: meshObj, home, homeBiome, radius, speed, phase, dead: false, hp: hunt?.hp || 20, maxHp: hunt?.hp || 20, baseMaxHp: hunt?.hp || 20, hunt, kindTag: 'river', fleeT: 0, returning: false, discomfort: 0, comfortAnnounced: false, respawnTimer: null };
  ambientWanderers.push(entry);
  if (hunt) attachAmbientHunt(entry);
  let prev = meshObj.position.clone();
  tickers.push((t, dt) => {
    if (entry.dead) return;
    if (updateApexPredator(entry, t, dt, true)) return;
    const a = t * speed + phase;
    const n = home.clone()
      .addScaledVector(east, Math.sin(a) * radius / R)
      .addScaledVector(north, Math.sin(a * 0.7 + 1.1) * radius * 0.45 / R)
      .normalize();
    const p = n.clone().multiplyScalar(R + 0.14 + Math.sin(t * 1.5 + phase) * 0.02);
    if (entry.fleeT > 0) {
      entry.fleeT -= dt;
      const away = p.clone().sub(player.position);
      away.addScaledVector(n, -away.dot(n));
      if (away.lengthSq() > 1e-6) p.addScaledVector(away.normalize(), dt * 0.7);
      p.copy(p.clone().normalize().multiplyScalar(R + 0.14));
    }
    const step = p.clone().sub(prev);
    if (step.lengthSq() > 1e-5) {
      const dir = step.clone().addScaledVector(n, -step.dot(n));
      if (dir.lengthSq() > 1e-6) faceAlong(meshObj, p, dir.normalize());
    }
    meshObj.position.copy(p);
    if (entry.interact) entry.interact.pos.copy(p);
    prev.copy(p);
    animateAnimal(meshObj, t, 0.22, dt);
  });
  return entry;
}
const WATER_SURFACE_H = 0.12;
function waterDepthAt(n) { return WATER_SURFACE_H - heightFor(n); }
function terrainGradTangent(n) {
  const east = V3(-n.z, 0, n.x);
  if (east.lengthSq() < 1e-6) east.set(1, 0, 0);
  east.normalize();
  const north = new THREE.Vector3().crossVectors(n, east).normalize();
  const eps = 0.35 / R;
  const dhE = (heightFor(n.clone().addScaledVector(east, eps).normalize()) - heightFor(n.clone().addScaledVector(east, -eps).normalize())) / (2 * eps);
  const dhN = (heightFor(n.clone().addScaledVector(north, eps).normalize()) - heightFor(n.clone().addScaledVector(north, -eps).normalize())) / (2 * eps);
  return east.multiplyScalar(dhE).addScaledVector(north, dhN);
}
function pushOffLand(n, minDepth = 0.25) {
  let cur = n.clone().normalize();
  for (let i = 0; i < 8; i++) {
    if (waterDepthAt(cur) >= minDepth) return cur;
    const g = terrainGradTangent(cur);
    if (g.lengthSq() < 1e-8) break;
    cur.addScaledVector(g.normalize(), -0.65 / R).normalize();
  }
  return cur;
}
function stepInWater(curN, desiredDir, stepDist, minDepth = 0.25) {
  const d = desiredDir.clone().addScaledVector(curN, -desiredDir.dot(curN));
  if (d.lengthSq() < 1e-8) return pushOffLand(curN, minDepth);
  d.normalize();
  const probeN = curN.clone().addScaledVector(d, (stepDist + 1.4) / R).normalize();
  let candN = curN.clone().addScaledVector(d, stepDist / R).normalize();
  if (waterDepthAt(probeN) < minDepth || waterDepthAt(candN) < minDepth) {
    const grad = terrainGradTangent(probeN);
    if (grad.lengthSq() > 1e-8) {
      const up = grad.normalize();
      const towardLand = d.dot(up);
      if (towardLand > 0) d.addScaledVector(up, -towardLand * 1.35);
    }
    if (d.lengthSq() > 1e-8) candN = curN.clone().addScaledVector(d.normalize(), stepDist / R).normalize();
  }
  return pushOffLand(candN, minDepth);
}
function addRiverFish(lat, lon, color, phase) {
  const fish = makeFish(color, rand(0.6, 0.9));
  const home = pushOffLand(latLonToVec3(lat, lon, 0).normalize(), 0.16);
  const east = V3(-home.z, 0, home.x).normalize();
  const north = new THREE.Vector3().crossVectors(home, east).normalize();
  let curN = home.clone();
  scene.add(fish);
  tickers.push((t, dt) => {
    const a = t * 0.42 + phase;
    const targetN = home.clone()
      .addScaledVector(east, Math.sin(a) * 2.2 / R)
      .addScaledVector(north, Math.cos(a * 0.8) * 1.1 / R)
      .normalize();
    const desired = targetN.clone().sub(curN);
    curN = stepInWater(curN, desired, 2.2 * Math.min(dt, 0.05), 0.16);
    const p = curN.clone().multiplyScalar(R + 0.13 + Math.sin(t * 2 + phase) * 0.025);
    const dir = p.clone().sub(fish.position);
    dir.addScaledVector(curN, -dir.dot(curN));
    if (dir.lengthSq() > 1e-6) faceAlong(fish, p, dir.normalize());
    fish.position.copy(p);
  });
}
const riverFishCols = [0x7ad9ff, 0x9fe4ff, 0x6ac7a8, 0xffd97a, 0xff9a8a];
for (let i = 0; i < 16; i++) {
  const rLa = rand(-44, 34);
  addRiverFish(rLa, riverCenterLon(rLa) + rand(-0.6, 0.6), riverFishCols[i % riverFishCols.length], rand(Math.PI * 2));
}
const crocGuardian = addRiverWanderer(makeCrocodile(1.0), -29, riverCenterLon(-29) - 0.3, 2.0, 0.09, 0.4, { name: 'Crocodile', icon: '🐊', hp: 120, meat: 4, pelt: 1, apex: true, biome: 'river', range: 10, resolve: 0.8, offBiomeSpeed: 0.35, offBiomeDamage: 0.25, sight: 11, speed: 6.8, damage: 20, attackRange: 2.8, attackCd: 1.35, warning: '🐊 A crocodile surges out of the shallows — run!' });
addRiverWanderer(makeCrocodile(0.85), -38, riverCenterLon(-38) + 0.3, 1.8, 0.08, 2.6, { name: 'Crocodile', icon: '🐊', hp: 100, meat: 3, pelt: 1, apex: true, biome: 'river', range: 10, resolve: 0.8, offBiomeSpeed: 0.35, offBiomeDamage: 0.25, sight: 10, speed: 6.6, damage: 18, attackRange: 2.6, attackCd: 1.4, warning: '🐊 The crocodile has you in its sight — run!' });
addRiverWanderer(makeHippo(1.0), -23, riverCenterLon(-23) - 0.2, 2.2, 0.07, 1.2, { name: 'Hippo', icon: '🦛', hp: 220, meat: 6, apex: true, biome: 'river', range: 11, resolve: 0.9, offBiomeSpeed: 0.45, offBiomeDamage: 0.35, sight: 12, speed: 6.5, damage: 28, attackRange: 3.1, attackCd: 1.6, warning: '🦛 The hippo charges — get out of the water!' });
addRiverWanderer(makeHippo(0.9), -34, riverCenterLon(-34) + 0.3, 2.0, 0.06, 3.8, { name: 'Hippo', icon: '🦛', hp: 190, meat: 5, apex: true, biome: 'river', range: 11, resolve: 0.9, offBiomeSpeed: 0.45, offBiomeDamage: 0.35, sight: 11, speed: 6.3, damage: 25, attackRange: 3.0, attackCd: 1.7, warning: '🦛 A hippo is coming for you — run!' });
// Savannah and mangrove wildlife
const southHunts = {
  lion: { name: 'Lion', icon: '🦁', hp: 140, meat: 5, fur: 1, apex: true, biome: 'savannah', range: 26, resolve: 1.1, offBiomeSpeed: 0.55, offBiomeDamage: 0.4, sight: 15, speed: 7.0, damage: 23, attackRange: 2.9, attackCd: 1.3, warning: '🦁 The lion has caught your scent — run!' },
  impala: { name: 'Impala', icon: '🦌', hp: 40, meat: 2, pelt: 1 },
  wildebeest: { name: 'Wildebeest', icon: '🐃', hp: 75, meat: 4, pelt: 1 },
  giraffe: { name: 'Giraffe', icon: '🦒', hp: 90, meat: 5 },
  rhino: { name: 'Rhino', icon: '🦏', hp: 150, meat: 6 },
  elephant: { name: 'Elephant', icon: '🐘', hp: 180, meat: 7 },
  tiger: { name: 'Tiger', icon: '🐅', hp: 150, meat: 5, fur: 1, apex: true, biome: 'mangrove', range: 24, resolve: 1.1, offBiomeSpeed: 0.55, offBiomeDamage: 0.4, sight: 14, speed: 7.2, damage: 25, attackRange: 2.7, attackCd: 1.2, warning: '🐅 The tiger is stalking you — run!' },
  deer: { name: 'Deer', icon: '🦌', hp: 45, meat: 3, pelt: 1 },
  monkey: { name: 'Monkey', icon: '🐒', hp: 30, meat: 1 },
};
const lionGuardian = addAmbientWanderer(makeLion(1.05), -36, 92, 3.4, 0.1, 0.4, southHunts.lion);
addAmbientWanderer(makeLion(1.05), -46, 114, 3.4, 0.1, 3.1, southHunts.lion);
for (const [la, lo, ph] of [[-34, 102, 0.8], [-38, 108, 2.4], [-42, 100, 4.9], [-40, 118, 1.7]]) addAmbientWanderer(makeImpala(1), la, lo, 2.8, 0.22, ph, southHunts.impala);
for (const [la, lo, ph] of [[-42, 86, 1.2], [-46, 94, 3.6], [-49, 104, 5.2]]) addAmbientWanderer(makeWildebeest(1), la, lo, 3.0, 0.12, ph, southHunts.wildebeest);
for (const [la, lo, ph] of [[-35, 124, 0.6], [-41, 132, 3.9]]) addAmbientWanderer(makeGiraffe(1), la, lo, 3.2, 0.09, ph, southHunts.giraffe);
addAmbientWanderer(makeRhino(1.05), -50, 120, 3.0, 0.08, 1.5, southHunts.rhino);
for (const [la, lo, ph] of [[-52, 108, 2.2], [-46, 136, 5.1]]) addAmbientWanderer(makeElephant(1.05), la, lo, 3.4, 0.07, ph, southHunts.elephant);
const tigerGuardian = addAmbientWanderer(makeTiger(1.05), -31, 36, 3.0, 0.12, 2.8, southHunts.tiger);
for (const [la, lo, ph] of [[-25, 22, 0.9], [-33, 24, 3.3], [-39, 34, 5.7]]) addAmbientWanderer(makeDeer(), la, lo, 2.7, 0.14, ph, southHunts.deer);
for (const [la, lo, ph] of [[-24, 30, 0.2], [-30, 41, 2.8]]) addAmbientWanderer(makeMonkey(1), la, lo, 2.0, 0.28, ph, southHunts.monkey);

// sea turtles surface for air in the warm shallows (kept strictly inside water bounds)
function addSeaTurtle(lat, lon, phase = rand(Math.PI * 2)) {
  const turtle = makeSeaTurtle();
  const center = pushOffLand(latLonToVec3(lat, lon, 0).normalize(), 0.20);
  const east = V3(-center.z, 0, center.x);
  if (east.lengthSq() < 1e-6) east.set(1, 0, 0);
  east.normalize();
  const north = new THREE.Vector3().crossVectors(center, east).normalize();
  let curN = center.clone();
  turtle.position.copy(curN).multiplyScalar(R + 0.11);
  scene.add(turtle);
  const entry = { mesh: turtle, kindTag: 'ambient', dead: false, hp: 30, maxHp: 30, hunt: { name: 'Sea Turtle', icon: '🐢', hp: 30, meat: 2 }, fleeT: 0 };
  ambientWanderers.push(entry);
  attachAmbientHunt(entry);
  tickers.push((t, dt) => {
    if (entry.dead) return;
    const a = t * 0.14 + phase;
    const targetN = center.clone()
      .addScaledVector(east, Math.cos(a) * 3.2 / R)
      .addScaledVector(north, Math.sin(a) * 2.4 / R)
      .normalize();
    curN = stepInWater(curN, targetN.clone().sub(curN), 1.4 * Math.min(dt, 0.05), 0.20);
    const p = curN.clone().multiplyScalar(R + 0.11 + Math.sin(t * 1.6 + phase) * 0.02);
    const d = p.clone().sub(turtle.position);
    d.addScaledVector(curN, -d.dot(curN));
    if (d.lengthSq() > 1e-6) faceAlong(turtle, p, d.normalize());
    turtle.position.copy(p);
    if (entry.interact) entry.interact.pos.copy(p);
    const rig = turtle.userData.turtle;
    if (rig) {
      rig.head.rotation.y = Math.sin(t * 0.7 + phase) * 0.24;
      for (let i = 0; i < rig.flippers.length; i++)
        rig.flippers[i].rotation.z = rig.bases[i] + Math.sin(t * 2.2 + phase + i * 1.4) * 0.24 * rig.sides[i];
    }
  });
}
addSeaTurtle(-22, 295, 0.7);
addSeaTurtle(-1, 214, 2.9);
addSeaTurtle(-6, 244, 4.6);

// --- fish schools: bright surface shoals kept strictly inside water bounds ---
function addFishSchool(lat, lon, count = 5, spread = 2.2, phase = rand(Math.PI * 2)) {
  const center = pushOffLand(latLonToVec3(lat, lon, 0).normalize(), 0.22);
  const east = V3(-center.z, 0, center.x);
  if (east.lengthSq() < 1e-6) east.set(1, 0, 0);
  east.normalize();
  const north = new THREE.Vector3().crossVectors(center, east).normalize();
  const colors = [0x7ad9ff, 0xffb35a, 0xd9f2ff, 0x6ae0c8];
  const fish = [];
  for (let i = 0; i < count; i++) {
    const f = makeFish(colors[i % colors.length], rand(0.8, 1.35));
    const n0 = center.clone().multiplyScalar(R + 0.13);
    f.position.copy(n0);
    f.userData.phase = rand(Math.PI * 2);
    scene.add(f);
    fish.push({ g: f, r: spread * rand(0.55, 1.0), off: rand(Math.PI * 2), curN: center.clone() });
  }
  tickers.push((t, dt) => {
    const stepD = 2.6 * Math.min(dt, 0.05);
    for (const f of fish) {
      const a = t * 0.16 + phase + f.off * 0.18;
      const targetN = center.clone()
        .addScaledVector(east, Math.cos(a) * f.r / R)
        .addScaledVector(north, Math.sin(a) * f.r * 0.72 / R)
        .normalize();
      f.curN = stepInWater(f.curN, targetN.clone().sub(f.curN), stepD, 0.22);
      const p = f.curN.clone().multiplyScalar(R + 0.13 + Math.sin(t * 2.2 + f.g.userData.phase) * 0.015);
      const d = p.clone().sub(f.g.position);
      d.addScaledVector(f.curN, -d.dot(f.curN));
      if (d.lengthSq() > 1e-6) faceAlong(f.g, p, d.normalize());
      f.g.position.copy(p);
      f.g.rotateZ(Math.sin(t * 2 + f.g.userData.phase) * 0.08);
      if (f.g.userData.tail) f.g.userData.tail.rotation.y = Math.sin(t * 8 + f.g.userData.phase) * 0.55;
    }
  });
}
addFishSchool(-25, 291, 6, 2.4, 0.4);
addFishSchool(-28, 302, 5, 2.1, 2.5);
addFishSchool(-2, 216, 5, 1.9, 1.3);
addFishSchool(5, 245, 6, 2.3, 3.8);
addFishSchool(-9, 235, 4, 1.7, 5.4);

// --- sea life: sharks, dolphins, whales and orcas (angular origami silhouettes) ---
const _sweptFinGeo = (() => {
  const s = new THREE.Shape();
  s.moveTo(0, 0);
  s.lineTo(0.18, 0.46);
  s.lineTo(-0.18, 0.92);
  s.lineTo(-0.36, 0.42);
  s.lineTo(-0.42, 0);
  s.closePath();
  const g = new THREE.ExtrudeGeometry(s, { depth: 0.06, bevelEnabled: false });
  g.translate(0.16, 0, -0.03);
  g.rotateY(Math.PI / 2);
  g.computeVertexNormals();
  return g;
})();
const _flukePairGeo = (() => {
  const s = new THREE.Shape();
  s.moveTo(0, 0.14);
  s.lineTo(0.55, 0.04);
  s.lineTo(0.95, -0.34);
  s.lineTo(0.45, -0.28);
  s.lineTo(0, -0.08);
  s.lineTo(-0.45, -0.28);
  s.lineTo(-0.95, -0.34);
  s.lineTo(-0.55, 0.04);
  s.closePath();
  const g = new THREE.ExtrudeGeometry(s, { depth: 0.06, bevelEnabled: false });
  g.rotateX(Math.PI / 2);
  g.computeVertexNormals();
  return g;
})();
function makeShark(scale = 1) {
  const g = new THREE.Group();
  const hide = mat(0x4f636c);
  const belly = mat(0xe8eff2);
  const finM = mat(0x3e515a);
  const body = new THREE.Group(); g.add(body);
  const torso = mesh(new THREE.IcosahedronGeometry(0.56, 1), hide, 0, 0, 0);
  torso.scale.set(0.92, 0.72, 2.05); body.add(torso);
  const under = mesh(new THREE.IcosahedronGeometry(0.45, 1), belly, 0, -0.19, 0.12, false);
  under.scale.set(0.88, 0.42, 1.55); body.add(under);
  const snout = mesh(new THREE.ConeGeometry(0.35, 0.95, 6), hide, 0, -0.01, 1.24);
  snout.rotation.x = Math.PI / 2; snout.scale.set(1.0, 1.0, 0.72); body.add(snout);
  body.add(mesh(new THREE.BoxGeometry(0.34, 0.07, 0.52), mat(0x281e1e), 0, -0.2, 1.08, false));
  const dorsal = mesh(_sweptFinGeo, finM, 0, 0.34, 0.05, false);
  dorsal.scale.set(1.0, 0.85, 1.0); body.add(dorsal);
  const fins = [];
  for (const sx of [-1, 1]) {
    const fin = mesh(_sweptFinGeo, finM, sx * 0.42, -0.1, 0.35, false);
    fin.rotation.z = -sx * 1.22; fin.scale.set(0.7, 0.95, 0.9);
    body.add(fin); fins.push(fin);
    body.add(mesh(new THREE.IcosahedronGeometry(0.052, 0), mat(0x0d0b0b), sx * 0.28, 0.09, 1.0, false));
  }
  for (const sx of [-1, 1]) for (let i = 0; i < 4; i++)
    body.add(mesh(new THREE.BoxGeometry(0.025, 0.14, 0.018), mat(0x26353c), sx * 0.49, 0, 0.42 - i * 0.11, false));
  const tail = new THREE.Group(); tail.position.set(0, 0, -1.06); body.add(tail);
  const upLobe = mesh(_sweptFinGeo, finM, 0, 0.02, -0.1, false);
  upLobe.scale.set(0.85, 0.95, 1.0); tail.add(upLobe);
  const loLobe = mesh(_sweptFinGeo, finM, 0, -0.02, -0.1, false);
  loLobe.rotation.z = Math.PI; loLobe.scale.set(0.75, 0.65, 0.85); tail.add(loLobe);
  g.userData.anim = { body, tail, fins };
  g.scale.setScalar(scale);
  return g;
}
function makeDolphin(scale = 1) {
  const g = new THREE.Group();
  const hide = mat(0x5a8ca8);
  const belly = mat(0xebf4f6);
  const finM = mat(0x467690);
  const body = new THREE.Group(); g.add(body);
  const torso = mesh(new THREE.IcosahedronGeometry(0.45, 1), hide, 0, 0, 0);
  torso.scale.set(0.88, 0.85, 1.95); body.add(torso);
  const under = mesh(new THREE.IcosahedronGeometry(0.36, 1), belly, 0, -0.17, 0.1, false);
  under.scale.set(0.84, 0.38, 1.5); body.add(under);
  body.add(mesh(new THREE.IcosahedronGeometry(0.34, 1), hide, 0, 0.04, 0.84, false));
  const snout = mesh(new THREE.CylinderGeometry(0.075, 0.11, 0.42, 6).rotateX(Math.PI / 2), hide, 0, -0.03, 1.24);
  body.add(snout);
  const dorsal = mesh(_sweptFinGeo, finM, 0, 0.3, -0.04, false);
  dorsal.scale.set(0.85, 0.62, 0.85); body.add(dorsal);
  const fins = [];
  for (const sx of [-1, 1]) {
    const fin = mesh(_sweptFinGeo, finM, sx * 0.34, -0.1, 0.32, false);
    fin.rotation.z = -sx * 1.15; fin.scale.set(0.6, 0.65, 0.72);
    body.add(fin); fins.push(fin);
    body.add(mesh(new THREE.IcosahedronGeometry(0.044, 0), mat(0x0c141c), sx * 0.24, 0.07, 1.0, false));
  }
  const tail = new THREE.Group(); tail.position.set(0, 0, -0.96); body.add(tail);
  const flukes = mesh(_flukePairGeo, finM, 0, 0, -0.15, false);
  flukes.scale.set(0.65, 1, 0.75); tail.add(flukes);
  g.userData.anim = { body, tail, fins };
  g.scale.setScalar(scale);
  return g;
}
function makeWhale(scale = 1) {
  const g = new THREE.Group();
  const hide = mat(0x3a5666);
  const belly = mat(0xc0d6dc);
  const finM = mat(0x2f4754);
  const body = new THREE.Group(); g.add(body);
  const torso = mesh(new THREE.IcosahedronGeometry(0.95, 1), hide, 0, 0, 0);
  torso.scale.set(1.15, 0.9, 2.75); body.add(torso);
  const under = mesh(new THREE.IcosahedronGeometry(0.78, 1), belly, 0, -0.22, 0.32, false);
  under.scale.set(1.0, 0.5, 2.15); body.add(under);
  const head = mesh(new THREE.IcosahedronGeometry(0.74, 1), hide, 0, 0.04, 1.65, false);
  head.scale.set(1.06, 0.82, 1.24); body.add(head);
  body.add(mesh(new THREE.BoxGeometry(1.0, 0.07, 0.82), mat(0x1a2226), 0, -0.32, 2.08, false));
  for (let i = 0; i < 4; i++)
    body.add(mesh(new THREE.BoxGeometry(0.05, 0.03, 1.1), mat(0x7f9aa2), (i - 1.5) * 0.24, -0.4, 1.55, false));
  const fins = [];
  for (const sx of [-1, 1]) {
    const fin = mesh(_sweptFinGeo, finM, sx * 0.85, -0.3, 0.6, false);
    fin.rotation.z = -sx * 1.28; fin.scale.set(1.2, 1.5, 1.2);
    body.add(fin); fins.push(fin);
    body.add(mesh(new THREE.IcosahedronGeometry(0.055, 0), mat(0x0c1014), sx * 0.68, -0.05, 1.75, false));
  }
  const tail = new THREE.Group(); tail.position.set(0, 0, -2.35); body.add(tail);
  const flukes = mesh(_flukePairGeo, finM, 0, 0, -0.25, false);
  flukes.scale.set(1.45, 1.2, 1.4); tail.add(flukes);
  body.add(mesh(new THREE.CylinderGeometry(0.08, 0.08, 0.12, 6), mat(0x1a2226), 0, 0.82, 1.0, false));
  g.userData.anim = { body, tail, fins };
  g.scale.setScalar(scale);
  return g;
}
function makeOrca(scale = 1) {
  const g = new THREE.Group();
  const hide = mat(0x131920);
  const white = mat(0xf4f8f9);
  const finM = mat(0x0c1116);
  const body = new THREE.Group(); g.add(body);
  const torso = mesh(new THREE.IcosahedronGeometry(0.62, 1), hide, 0, 0, 0);
  torso.scale.set(1.0, 0.86, 2.25); body.add(torso);
  const under = mesh(new THREE.IcosahedronGeometry(0.52, 1), white, 0, -0.22, 0.22, false);
  under.scale.set(0.95, 0.44, 1.8); body.add(under);
  const head = mesh(new THREE.IcosahedronGeometry(0.48, 1), hide, 0, 0.02, 1.35, false);
  head.scale.set(1.0, 0.82, 1.18); body.add(head);
  for (const sx of [-1, 1]) {
    const patch = mesh(new THREE.IcosahedronGeometry(0.16, 0), white, sx * 0.36, 0.11, 1.38, false);
    patch.scale.set(0.4, 0.55, 1.45); body.add(patch);
    body.add(mesh(new THREE.IcosahedronGeometry(0.044, 0), mat(0x06080a), sx * 0.38, 0.06, 1.56, false));
  }
  const dorsal = mesh(_sweptFinGeo, finM, 0, 0.46, -0.06, false);
  dorsal.scale.set(1.0, 1.38, 1.15); body.add(dorsal);
  const fins = [];
  for (const sx of [-1, 1]) {
    const fin = mesh(_sweptFinGeo, finM, sx * 0.52, -0.22, 0.38, false);
    fin.rotation.z = -sx * 1.2; fin.scale.set(0.95, 1.0, 1.0);
    body.add(fin); fins.push(fin);
  }
  const tail = new THREE.Group(); tail.position.set(0, 0, -1.9); body.add(tail);
  const flukes = mesh(_flukePairGeo, finM, 0, 0, -0.22, false);
  flukes.scale.set(1.05, 1.0, 1.05); tail.add(flukes);
  body.add(mesh(new THREE.CylinderGeometry(0.06, 0.06, 0.1, 8), smat(0x080b0d), 0, 0.55, 0.9, false));
  g.userData.anim = { body, tail, fins };
  g.scale.setScalar(scale);
  return g;
}
const SEA_HUNTS = {
  shark: { name: 'Shark', icon: '🦈', hp: 110, meat: 5, pelt: 1, apex: true },
  orca: { name: 'Orca', icon: '🐋', hp: 240, meat: 9, apex: true },
};
let sharkGuardian = null;
const SEA_LIFE = [];
function addSeaLife(kind, lat, lon, radius = 5, speed = 0.2, opts = {}) {
  const factory = kind === 'shark' ? makeShark : kind === 'dolphin' ? makeDolphin : kind === 'whale' ? makeWhale : makeOrca;
  const obj = factory(opts.scale || 1);
  const minDepth = kind === 'whale' ? 0.55 : kind === 'orca' ? 0.45 : 0.34;
  const center = pushOffLand(latLonToVec3(lat, lon, 0).normalize(), minDepth);
  const east = V3(-center.z, 0, center.x);
  if (east.lengthSq() < 1e-6) east.set(1, 0, 0);
  east.normalize();
  const north = new THREE.Vector3().crossVectors(center, east).normalize();
  const phase = opts.phase ?? rand(Math.PI * 2);
  let curN = center.clone();
  obj.position.copy(curN).multiplyScalar(R + 0.12);
  scene.add(obj);
  const hunt = opts.hunt || null;
  const entry = {
    kind, mesh: obj, center, east, north, radius, speed, phase, dead: false, kindTag: 'ambient',
    hunt, hp: hunt?.hp || 60, maxHp: hunt?.hp || 60, baseMaxHp: hunt?.hp || 60,
    attackCd: 0, nextSound: rand(3, 8), respawnTimer: null,
  };
  SEA_LIFE.push(entry);
  if (hunt) { ambientWanderers.push(entry); attachAmbientHunt(entry); }
  if (opts.guardian) sharkGuardian = entry;
  const hunter = kind === 'shark' || kind === 'orca';
  tickers.push((t, dt) => {
    if (entry.dead) return;
    entry.attackCd = Math.max(0, entry.attackCd - dt);
    const a = t * speed + phase;
    const circleN = center.clone()
      .addScaledVector(east, Math.cos(a) * radius / R)
      .addScaledVector(north, Math.sin(a) * radius * 0.72 / R)
      .normalize();
    let desired = circleN.clone().sub(curN);
    let stepD = Math.max(1.2, speed * radius) * Math.min(dt, 0.05);
    const playerN = player.position.clone().normalize();
    const playerWater = !inBoat && heightFor(playerN) < -0.15;
    const dPlayer = obj.position.distanceTo(player.position);
    if (hunter && !playerDead && playerWater && dPlayer < 16) {
      const flat = player.position.clone().sub(obj.position);
      flat.addScaledVector(curN, -flat.dot(curN));
      if (dPlayer > (kind === 'orca' ? 3.4 : 2.6) && flat.lengthSq() > 1e-6 && center.angleTo(curN) * R < 26) {
        desired = flat;
        stepD = (opts.chaseSpeed || 5.4) * Math.min(dt, 0.05);
      }
      if (dPlayer < (kind === 'orca' ? 3.4 : 2.6) && entry.attackCd <= 0) {
        entry.attackCd = kind === 'orca' ? 1.8 : 1.4;
        damagePlayer(Math.round((kind === 'orca' ? 16 : 9) * threatScale()), obj.position, kind === 'orca' ? 'an orca' : 'a shark');
        toast(kind === 'orca' ? '🐋 The orca slams into you — get to land!' : '🦈 The shark bites — get out of the water!');
        sfxShark();
      }
    }
    const n = stepInWater(curN, desired, stepD, minDepth);
    curN = n;
    const breach = kind === 'dolphin' ? Math.pow(Math.max(0, Math.sin(t * 0.35 + phase + 1.2)), 6) * 1.15 : 0;
    const p = n.clone().multiplyScalar(R + 0.12 + Math.sin(t * 1.6 + phase) * 0.025 + breach);
    const move = p.clone().sub(obj.position);
    move.addScaledVector(n, -move.dot(n));
    if (move.lengthSq() > 1e-6) faceAlong(obj, p, move.normalize());
    obj.position.copy(p);
    if (entry.interact) entry.interact.pos.copy(p);
    const anim = obj.userData.anim;
    if (anim) {
      if (anim.tail) anim.tail.rotation.y = Math.sin(t * (kind === 'whale' ? 2.4 : 6) + phase) * (kind === 'whale' ? 0.28 : 0.55);
      if (anim.body) anim.body.rotation.z = Math.sin(t * 2.3 + phase) * 0.05 + (breach ? -0.18 : 0);
      for (let i = 0; i < (anim.fins || []).length; i++) anim.fins[i].rotation.x = 0.18 + Math.sin(t * 3 + phase + i) * 0.12;
    }
    if (kind === 'whale' && t > (entry.nextBlow || 0)) {
      entry.nextBlow = t + rand(9, 18);
      burst(obj.position.clone().addScaledVector(n, 1.4), 0xd9f2ff, 14, 1.6);
    }
    if (t > entry.nextSound) {
      entry.nextSound = t + rand(8, 17);
      if (dPlayer < 38) {
        if (kind === 'whale') sfxWhale();
        else if (kind === 'dolphin') sfxDolphin();
        else if (kind === 'orca') sfxOrca();
        else sfxShark();
      }
    }
  });
  return entry;
}
const sharkArtifactGuardian = addSeaLife('shark', -3, 214, 5.0, 0.22, { hunt: SEA_HUNTS.shark, guardian: true, scale: 1.15, chaseSpeed: 5.8 });
addSeaLife('shark', -18, 245, 6.0, 0.18, { hunt: SEA_HUNTS.shark, scale: 1.0 });
addSeaLife('dolphin', -4, 240, 4.5, 0.32, { scale: 1.0, phase: 0.7 });
addSeaLife('dolphin', 7, 251, 4.0, 0.28, { scale: 0.9, phase: 3.2 });
addSeaLife('whale', -35, 205, 7.0, 0.07, { scale: 1.8, phase: 1.4 });
addSeaLife('orca', -28, 270, 6.0, 0.13, { hunt: SEA_HUNTS.orca, scale: 1.4, phase: 4.1, chaseSpeed: 5.0 });

// --- biome relics: guarded knowledge that shortcuts the long research path ---
function makeArtifactRelic(color) {
  const g = new THREE.Group();
  const stoneM = mat(0x7f8a86, { roughness: 0.9 });
  const trimM = mat(0xd9c48a, { metalness: 0.35, roughness: 0.35 });
  g.add(mesh(new THREE.CylinderGeometry(0.58, 0.72, 0.3, 8), stoneM, 0, 0.15, 0));
  g.add(mesh(new THREE.CylinderGeometry(0.38, 0.48, 0.72, 8), stoneM, 0, 0.66, 0));
  g.add(mesh(new THREE.TorusGeometry(0.42, 0.045, 5, 18).rotateX(Math.PI / 2), trimM, 0, 1.02, 0, false));
  const relicM = new THREE.MeshStandardMaterial({
    color, emissive: color, emissiveIntensity: 0.85, metalness: 0.45, roughness: 0.25,
    transparent: true, opacity: 0.95,
  });
  const relic = new THREE.Mesh(new THREE.OctahedronGeometry(0.3, 0), relicM);
  relic.position.y = 1.38;
  relic.userData.baseY = 1.38;
  g.add(relic);
  const ring = new THREE.Mesh(
    new THREE.TorusGeometry(0.48, 0.025, 4, 22).rotateX(Math.PI / 2),
    new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.5, depthWrite: false })
  );
  ring.position.y = 1.38; g.add(ring);
  const glowM = new THREE.SpriteMaterial({
    map: makeGlowTexture(), color, transparent: true, opacity: 0.42,
    depthWrite: false, blending: THREE.AdditiveBlending,
  });
  const glow = new THREE.Sprite(glowM);
  glow.position.y = 1.38; glow.scale.setScalar(1.35); g.add(glow);
  return { g, relic, ring, glow };
}
function artifactSpot(lat, lon, lift = 0.35) {
  const n = latLonToVec3(lat, lon, 0).normalize();
  return n.multiplyScalar(R + Math.max(heightFor(n), -0.25) + lift + 0.1);
}
const ARTIFACTS = [];
function refreshArtifactVisuals() {
  for (const a of ARTIFACTS) {
    const claimed = !!ArtifactState.claimed[a.id];
    if (a.relic) a.relic.visible = !claimed;
    if (a.ring) a.ring.visible = !claimed;
    if (a.glow) a.glow.visible = !claimed;
  }
}
function claimArtifact(id) {
  const a = ARTIFACTS.find((x) => x.id === id);
  if (!a || ArtifactState.claimed[id]) return null;
  ArtifactState.claimed[id] = true;
  ArtifactState.count = Object.keys(ArtifactState.claimed).length;
  const granted = grantTech(a.tech);
  const tech = TECH.find((x) => x.id === a.tech);
  if (!granted) grantInsight(4, `Relic: ${a.name}`); else grantInsight(2, `Relic: ${a.name}`);
  if (onGainXp) onGainXp(80, a.pos);
  refreshArtifactVisuals();
  burst(a.pos, a.color, 30, 3);
  chime(920); setTimeout(() => chime(1220), 140);
  pushStory(`Recovered the ${a.name} in ${a.biome}.`, '🏺');
  saveCheckpoint();
  renderStats();
  try { renderJournal(); } catch { /* closed */ }
  return `🏺 ${a.name} claimed! ${granted && tech ? `${tech.name} unlocked` : 'The knowledge deepens (+4 insight)'}`;
}
function addArtifact(def) {
  const pos = artifactSpot(def.lat, def.lon, def.lift ?? 0.35);
  const model = makeArtifactRelic(def.color);
  model.g.position.copy(pos);
  orientOnSphere(model.g, pos, rand(Math.PI * 2));
  scene.add(model.g);
  const a = { ...def, pos, group: model.g, relic: model.relic, ring: model.ring, glow: model.glow, phase: rand(6) };
  const it = {
    id: 'artifact-' + def.id, pos, kind: '🏺 ARTIFACT', radius: 4.8,
    label: () => {
      if (ArtifactState.claimed[a.id]) return `${a.name} — claimed`;
      if (a.guardianNpc) {
        const n = NPCS.find((x) => x.id === a.guardianNpc);
        return `The ${a.name} — earn ${n?.name || 'the Warden'}'s trust`;
      }
      return `The ${a.name} — guardian: ${a.guardianName}`;
    },
    onUse: () => {
      if (ArtifactState.claimed[a.id]) return toast(a.lore || 'The reliquary is empty now.');
      if (a.guardianNpc) {
        const n = NPCS.find((x) => x.id === a.guardianNpc);
        if (n) return openTrade(n);
        return toast('The guardian has not returned.');
      }
      const dead = (a.guardianEntry && a.guardianEntry.dead) || (a.guardianBear && a.guardianBear.dead);
      if (dead) { const msg = claimArtifact(a.id); if (msg) toast(msg); }
      else toast(`⚠️ ${a.guardianName} still guards the ${a.name}.`);
    },
  };
  a.interact = it;
  addInteract(it);
  ARTIFACTS.push(a);
  return a;
}
const ARTIFACT_DEFS = [
  { id: 'farm', name: 'Seedkeeper’s Bowl', icon: '🌾', biome: 'Clover Fields', lat: 4.5, lon: 57, color: 0x9df0a8, tech: 'seed-drill', guardianNpc: 'warden-rowan', guardianName: 'Rowan the Field Warden', taskHint: 'offer Rowan 10🍎 + 5🪵', lore: 'The bowl is warm. Somewhere beneath the soil, seeds remember the shape of the harvest.' },
  { id: 'oasis', name: 'Sunstone Lens', icon: '☀️', biome: 'Sunstone Oasis', lat: 8, lon: 116.5, color: 0xffd97a, tech: 'irrigation', guardianNpc: 'warden-sefu', guardianName: 'Sefu the Sunwarden', taskHint: 'bring Sefu 8🪨 + 3🪙', lore: 'A disc of honey-gold glass. Water beads on its rim even at noon.' },
  { id: 'forest', name: 'Heartwood Knot', icon: '🌿', biome: 'Fernwood', lat: 20.5, lon: 164, color: 0x63d66f, tech: 'saw', guardianNpc: 'warden-elowen', guardianName: 'Elowen the Moss Warden', taskHint: 'bring Elowen 12🪵 + 3🟫', lore: 'The knot still smells of rain and resin. Cut wood seems to lean toward it.' },
  { id: 'cove', name: 'Bellkeeper’s Pearl', icon: '🔔', biome: 'Shell Cove', lat: 10, lon: 292, color: 0x9fdcff, tech: 'boatbuilding', guardianNpc: 'warden-neri', guardianName: 'Neri the Tide Warden', taskHint: 'bring Neri 6🐟 + 3🐑', lore: 'Hold it to your ear and the tide answers in a voice that knows every harbour.' },
  { id: 'volcano', name: 'Ember Heart', icon: '🔥', biome: 'Ember Heights', lat: 13, lon: 335, color: 0xff7a2a, tech: 'forge', guardianNpc: 'warden-brann', guardianName: 'Brann the Cinder Warden', taskHint: 'bring Brann 10🪨 + 4🪙', lore: 'A coal that never cools. Metal bends toward it like a dog to a fire.' },
  { id: 'reef', name: 'Tideglass Pearl', icon: '🦪', biome: 'Tideglass Reef', lat: 3, lon: 231, color: 0x7ad9ff, tech: 'fishing-net', guardianName: 'the reef shark', guardianEntry: sharkArtifactGuardian, taskHint: 'defeat the reef shark', lore: 'A pearl with a current inside it. Nets thrown near it come back full.' },
  { id: 'arctic', name: 'Aurora Shard', icon: '🌌', biome: 'Northlight', lat: 55, lon: 103, color: 0xd9b8ff, tech: 'heat-gear', guardianName: 'the polar bear', guardianBear: bears[0], taskHint: 'defeat the polar bear', lore: 'A splinter of frozen sky. It keeps a little of the aurora warm.' },
  { id: 'savannah', name: 'Lion’s Mane Totem', icon: '🦁', biome: 'Golden Savannah', lat: -35.5, lon: 91.5, color: 0xffd97a, tech: 'bowyer', guardianName: 'the lion', guardianEntry: lionGuardian, taskHint: 'defeat the lion', lore: 'A carved mane around a sun-dark stone. The savannah grass bends away from it.' },
  { id: 'river', name: 'Riverstone Idol', icon: '🐊', biome: 'The Great River', lat: -28, lon: riverCenterLon(-28), lift: 1.0, color: 0x6ac7a8, tech: 'fish-trap', guardianName: 'the crocodile', guardianEntry: crocGuardian, taskHint: 'defeat the crocodile', lore: 'Smooth green stone, worn by a thousand floods. Fish gather where it is set down.' },
  { id: 'mangrove', name: 'Tiger’s Eye', icon: '🐅', biome: 'Mangrove Delta', lat: -31.5, lon: 36.5, color: 0xff9a8a, tech: 'thresher', guardianName: 'the tiger', guardianEntry: tigerGuardian, taskHint: 'defeat the tiger', lore: 'A banded amber bead. The delta’s roots seem to part for whoever carries it.' },
];
for (const def of ARTIFACT_DEFS) addArtifact(def);
lionGuardian.artifactGuardian = 'savannah';
lionGuardian.hunt = { ...southHunts.lion, guardianSpecial: 'pounce', windup: 0.9 };
crocGuardian.artifactGuardian = 'river';
crocGuardian.hunt.guardianSpecial = 'lunge';
crocGuardian.hunt.windup = 0.85;
tigerGuardian.artifactGuardian = 'mangrove';
tigerGuardian.hunt.guardianSpecial = 'leap';
tigerGuardian.hunt.windup = 0.75;
sharkArtifactGuardian.artifactGuardian = 'reef';
sharkArtifactGuardian.hunt = { ...SEA_HUNTS.shark, guardianSpecial: 'lunge' };
bears[0].artifactGuardian = 'arctic';
bears[0].guardianSpecial = 'slam';
tickers.push((t) => {
  for (const a of ARTIFACTS) {
    if (ArtifactState.claimed[a.id]) continue;
    a.relic.rotation.y = t * 0.9 + a.phase;
    a.relic.position.y = (a.relic.userData.baseY || 1.38) + Math.sin(t * 1.7 + a.phase) * 0.06;
    a.ring.rotation.z = t * 0.45 + a.phase;
    a.ring.scale.setScalar(1 + Math.sin(t * 2.1 + a.phase) * 0.06);
    a.glow.material.opacity = 0.34 + Math.sin(t * 2.4 + a.phase) * 0.1;
  }
});

// --- courtship, marriage, kids ---
function renderCourtRow(n, box) {
  if (!n.court) return;
  if (Life.spouse === n.id) {
    const d = document.createElement('div');
    d.className = 'goal-row done';
    d.innerHTML = `<span class="goal-era">💛</span><span>Your spouse — tending plots & cooking at home.</span>`;
    box.appendChild(d);
    return;
  }
  if (Life.spouse) return; // already wed to another
  const hearts = n.hearts || 0;
  const d = document.createElement('div');
  d.className = 'goal-row';
  d.innerHTML = `<span class="goal-era">${'❤️'.repeat(hearts)}${'🤍'.repeat(4 - hearts)}</span><span>${hearts >= 4 ? (Life.ring ? 'They adore you — propose!' : 'They adore you! Bring a sunstone ring (H).') : 'Give gifts (1🍎/day) to win their heart.'}</span>`;
  box.appendChild(d);
  const gifted = (Life.lastGift[n.id] ?? -1) === Life.day;
  const gb = document.createElement('button');
  gb.className = 'npc-trade';
  gb.disabled = gifted || (inv.food || 0) < 1;
  gb.innerHTML = `<span class="trade-main"><span class="trade-route">🎁 Give gift — 1 🍎</span><span class="trade-blurb"><br>${gifted ? 'Already gave one today' : '+1❤️ (once a day)'}</span></span>`;
  gb.onclick = () => giveGift(n);
  box.appendChild(gb);
  if (hearts >= 4 && Life.ring) {
    const pb = document.createElement('button');
    pb.className = 'npc-trade';
    pb.innerHTML = `<span class="trade-main"><span class="trade-route">💍 Propose marriage!</span><span class="trade-blurb"><br>They move into the farmhouse.</span></span>`;
    pb.onclick = () => proposeTo(n);
    box.appendChild(pb);
  }
}
function giveGift(n) {
  if (Life.spouse || playerDead) return;
  if ((Life.lastGift[n.id] ?? -1) === Life.day) return toast('🎁 Already gave a gift today. Come back tomorrow.');
  if ((inv.food || 0) < 1) return toast('🎁 Bring 1🍎 as a gift.');
  inv.food--;
  Life.lastGift[n.id] = Life.day;
  n.hearts = Math.min(4, (n.hearts || 0) + 1);
  n.lineIdx = (n.lineIdx + 1) % n.lines.length;
  burst(n.mesh.position.clone(), 0xf7a8c4, 12, 1.6);
  chime(700);
  toast(n.hearts >= 4 ? `❤️❤️❤️❤️ ${n.name} adores you! Bring a sunstone ring (H) to propose.` : `💗 ${n.name} loved it! (${n.hearts}/4❤️)`);
  renderTradePanel(); renderStats();
  saveCheckpoint();
}
function proposeTo(n) {
  if (Life.spouse || (n.hearts || 0) < 4 || !Life.ring || playerDead) return;
  Life.ring = false;
  Life.spouse = n.id;
  meters.morale = 100;
  Life.chronicle.push(`Day ${Life.day}: Married ${n.name} 💛`);
  settleSpouse(false);
  burst(n.mesh.position.clone(), 0xf7a8c4, 30, 3);
  chime(660); setTimeout(() => chime(760), 200); setTimeout(() => chime(880), 400);
  toast(`💛 ${n.name} said yes! Married! They tend plots & cook.`);
  closeTrade(); renderStats();
  saveCheckpoint();
}
function settleSpouse() {
  if (!Life.spouse) return;
  const n = NPCS.find((x) => x.id === Life.spouse);
  if (!n) return;
  n.pos = houseOffset(2, 1, 0);
  n.it = n.it || interactables.find((i) => i.id === 'npc-' + n.id);
}
tickers.push(() => { // spouse interact follows them home
  if (!Life.spouse) return;
  const n = NPCS.find((x) => x.id === Life.spouse);
  if (n && n.it) n.it.pos.copy(n.mesh.position);
});
function overnightFamily() {
  if (!Life.spouse) return;
  // spouse cooks a meal from the cheapest raw produce
  const took = [];
  for (const k of ['egg', 'milk', 'food']) { while (took.length < 2 && inv[k] > 0) { inv[k]--; took.push(k); } }
  if (took.length === 2) { inv.meal = (inv.meal || 0) + 1; }
  else for (const k of took) inv[k]++;
}
const KID_NAMES = ['Rowan', 'Wren', 'Ash', 'Birch', 'Clover', 'Reed'];
let kidMeshes = [];
function childReq() {
  if (!Life.spouse) return { ok: false, why: 'Marry first 💛' };
  if (Home.house < 2) return { ok: false, why: 'Needs farmhouse' };
  if (Life.kids.length >= 2) return { ok: false, why: 'Full house ✓' };
  if (residents() >= beds()) return { ok: false, why: 'No spare bed' };
  return { ok: true };
}
function haveChild() {
  const name = KID_NAMES[Life.kidSeq % KID_NAMES.length]; Life.kidSeq++;
  Life.kids.push({ name, age: 0, stage: 0 });
  Life.chronicle.push(`Day ${Life.day}: ${name} was born! 🍼`);
  spawnKidsMeshes();
  meters.morale = Math.min(100, (meters.morale ?? 80) + 15);
  burst(homeSpot(houseSite().lat, houseSite().lon, 2), 0xf7a8c4, 24, 2.5);
  chime(880);
  toast(`🍼 ${name} was born! (+morale, +upkeep)`);
}
function ageKids() {
  for (const k of Life.kids) {
    const old = k.stage;
    k.age++;
    k.stage = k.age >= 12 ? 3 : (k.age >= 8 ? 2 : (k.age >= 4 ? 1 : 0));
    if (k.stage !== old) {
      burst(homeSpot(houseSite().lat, houseSite().lon, 2), 0xffd97a, 18, 2);
      chime(700);
      toast(`🎂 ${k.name} is now a ${kidStageName(k.stage)}!` + (k.stage === 3 ? ' They work the farm FREE.' : (k.stage === 2 ? ' They help water crops.' : '')));
      meters.morale = Math.min(100, (meters.morale ?? 80) + 10);
    }
  }
  spawnKidsMeshes();
}
function releaseKid(name) {
  const ix = Life.kids.findIndex((k) => k.name === name);
  if (ix < 0) return;
  Life.kids.splice(ix, 1);
  inv.gold += 5; Life.stats.goldEarned += 5;
  meters.morale = Math.min(100, (meters.morale ?? 80) + 20);
  Life.chronicle.push(`Day ${Life.day}: ${name} left to see the world 🎒 (+5🪙 farewell gifts)`);
  spawnKidsMeshes();
  toast(`🎒 ${name} heads off with your blessing! (+5🪙, +morale)`);
  chime(760);
  renderBuild(); renderStats();
  saveCheckpoint();
}
function spawnKidsMeshes() {
  for (const m of kidMeshes) scene.remove(m.mesh);
  kidMeshes = [];
  const coats = [0xe8a33d, 0x7a4fc9, 0x2e8b8b];
  Life.kids.forEach((k, i) => {
    const m = makeVillager({ coat: coats[i % 3], hat: 'cap', hatColor: 0xf3e9dc });
    m.scale.setScalar(0.55 + k.stage * 0.15);
    const home = houseOffset(2.5 + i * 1.4, 1.8, 0);
    m.position.copy(home);
    scene.add(m);
    const n = home.clone().normalize();
    kidMeshes.push({ mesh: m, pos: home.clone(), facing: V3(-n.z, 0, n.x).normalize(), phase: rand(6), wt: 0, tgt: null, scale: 0.55 + k.stage * 0.15 });
  });
}
tickers.push((t, dt) => {
  if (playerDead) return;
  const homeC = houseOffset(2, 1.5, 0);
  for (const k of kidMeshes) {
    k.wt -= dt;
    if (k.wt <= 0) { k.wt = rand(2.5, 6); k.tgt = homeC.clone().add(V3(rand(-2, 2), 0, rand(-2, 2))); }
    const toT = k.tgt.clone().sub(k.pos);
    if (toT.length() > 0.4) {
      const d = tangentStep(k.pos, toT, dt * 0.9);
      if (d) k.facing.lerp(d, 0.2).normalize();
    }
    const n = k.pos.clone().normalize();
    k.mesh.position.copy(k.pos).addScaledVector(n, Math.abs(Math.sin(t * 6 + k.phase)) * 0.06);
    k.facing.addScaledVector(n, -k.facing.dot(n)).normalize();
    faceAlong(k.mesh, k.pos, k.facing);
  }
});

// --- hired hands, spoilage, disasters, festivals' teeth ---
const HAND_NAMES = ['Bram', 'Tilda', 'Fen', 'Moss'];
function hireReq() {
  if (Home.house < 2) return { ok: false, why: 'Needs farmhouse first' };
  if (!Home.cabin) return { ok: false, why: 'Needs worker cabin' };
  if (Life.workers.length >= 2) return { ok: false, why: 'Cabin full ✓' };
  return { ok: true };
}
function hireWorker() {
  const name = HAND_NAMES.find((n) => !Life.workers.some((w) => w.name === n)) || ('Hand' + (Life.workers.length + 1));
  Life.workers.push({ name });
  Life.chronicle.push(`Day ${Life.day}: Hired ${name} 🤝`);
  spawnWorkers();
  toast(`🤝 ${name} joins the farm! (2🍎+1🪙/day at dawn)`);
}
let workerMeshes = [];
function spawnWorkers() {
  for (const m of workerMeshes) scene.remove(m.mesh);
  workerMeshes = [];
  Life.workers.forEach((w, i) => {
    const coats = [0x6b4a2f, 0x4a5d5a];
    const m = makeVillager({ coat: coats[i % 2], hat: 'cap', hatColor: 0x8d8d94 });
    const cs = siteFor('cabin');
    const home = homeSpot(cs.lat + i * 1.6, cs.lon - 1, 0);
    m.position.copy(home);
    scene.add(m);
    const n = home.clone().normalize();
    workerMeshes.push({ mesh: m, pos: home.clone(), facing: V3(-n.z, 0, n.x).normalize(), phase: rand(6), wt: 0, tgt: null });
  });
}
tickers.push((t, dt) => { // hands amble between cabin, plots and barn
  if (playerDead) return;
  const stops = [homeSpot(siteFor('cabin').lat, siteFor('cabin').lon, 0), houseOffset(-2.5, 0, 0), homeSpot(barnSite().lat, barnSite().lon, 0), homeSpot(-3, 58, 0)];
  for (const k of workerMeshes) {
    k.wt -= dt;
    if (k.wt <= 0) { k.wt = rand(3, 7); k.tgt = stops[(Math.random() * stops.length) | 0].clone(); }
    const toT = k.tgt.clone().sub(k.pos);
    if (toT.length() > 0.5) {
      const d = tangentStep(k.pos, toT, dt * 1.2);
      if (d) k.facing.lerp(d, 0.2).normalize();
    }
    const n = k.pos.clone().normalize();
    k.mesh.position.copy(k.pos).addScaledVector(n, Math.abs(Math.sin(t * 6 + k.phase)) * 0.06);
    k.facing.addScaledVector(n, -k.facing.dot(n)).normalize();
    faceAlong(k.mesh, k.pos, k.facing);
  }
});
function overnightWorkers() {
  for (let i = Life.workers.length - 1; i >= 0; i--) {
    const w = Life.workers[i];
    if ((inv.food || 0) >= 2 && (inv.gold || 0) >= 1) { inv.food -= 2; inv.gold -= 1; }
    else {
      Life.workers.splice(i, 1);
      Life.chronicle.push(`Day ${Life.day}: ${w.name} quit — unpaid! 😠`);
      toast(`😠 ${w.name} quit — unpaid wages! (needs 2🍎+1🪙/day)`);
      meters.morale = Math.max(0, (meters.morale ?? 80) - 10);
    }
  }
  spawnWorkers();
}
const ROT_DAYS = { food: 4, fish: 2, meat: 2, egg: 3, milk: 2, meal: 8 };
function overnightSpoilage() {
  const cellar = Home.house >= 3 && !Home.dmg.house;
  const chill = (cellar ? 0.5 : 1) * (Home.refrigeration ? 0.5 : 1);
  for (const k of ['food', 'fish', 'meat', 'egg', 'milk', 'meal']) {
    if ((inv[k] || 0) <= 0) { Life.rot[k] = 0; continue; }
    Life.rot[k] = (Life.rot[k] || 0) + chill;
    if (Life.rot[k] >= ROT_DAYS[k]) { Life.rot[k] = 0; inv[k]--; toast(`🤢 A ${ITEM_ICON[k]} spoiled!${chill < 1 ? '' : ' (cellar slows rot)'}`); }
  }
}
// --- disasters: forecast via the weather director (see HAZARDS above) ---
const DISASTER_ICON = Object.fromEntries(Object.entries(HAZARDS).map(([id, h]) => [id, h.icon]));

// live tornado: a funnel crosses the homestead; shelter in a cellar or risk it
let tornadoEnt = null;
function startTornado() {
  if (tornadoEnt) return;
  Life.stats.tornadoSeen = true;
  const g = new THREE.Group();
  const fm = new THREE.MeshBasicMaterial({ color: 0xcfd8dc, transparent: true, opacity: 0.85, side: THREE.DoubleSide });
  const cone = mesh(new THREE.ConeGeometry(3.2, 13, 9, 1, true), fm, 0, 6.5, 0, false);
  cone.rotation.x = Math.PI; // wide top, narrow foot
  g.add(cone);
  scene.add(g);
  const c = homeSpot(HOME.lat, HOME.lon, 0);
  const up = c.clone().normalize();
  const u = V3(-up.z, 0, up.x).normalize();
  const dirA = u.clone().applyAxisAngle(up, rand(Math.PI * 2));
  tornadoEnt = { mesh: g, cone, t: 0, dur: 26, from: c.clone().addScaledVector(dirA, 15), to: c.clone().addScaledVector(dirA, -15) };
  toast('🌪️ TORNADO! Shelter: E at home (cellar needs Big Farmhouse) or risk it!');
  chime(120);
}
tickers.push((t, dt) => {
  const tw = tornadoEnt;
  if (!tw) return;
  tw.t += dt;
  const k = Math.min(1, tw.t / tw.dur);
  const p = tw.from.clone().lerp(tw.to, k);
  const n = p.clone().normalize();
  tw.mesh.position.copy(n).multiplyScalar(R + heightFor(n));
  tw.cone.rotation.y += dt * 9;
  if (Math.random() < dt * 6) burst(tw.mesh.position.clone(), 0x8a7a6a, 6, 3);
  if (k >= 1) {
    scene.remove(tw.mesh);
    tornadoEnt = null;
    // damage roll: 40% per building (scan blessing wards: 20%)
    const chance = (Life.bless?.scan ? 0.2 : 0.4) * (Home.stormShutters ? 0.65 : 1);
    const hit = [];
    for (const id of ['house', 'barn', 'cabin', 'stall', 'well']) {
      if ((id === 'house' && !Home.house) || (id === 'barn' && !Home.barn) || (id === 'cabin' && !Home.cabin) || (id === 'stall' && !Home.stall) || (id === 'well' && !Home.well)) continue;
      if (Math.random() < chance) { Home.dmg[id] = true; hit.push(id); }
    }
    rebuildHomestead();
    if (!Life.sheltered) {
      const nearHome = player.position.distanceTo(homeSpot(HOME.lat, HOME.lon, 1)) < 12;
      if (nearHome && Math.random() < 0.5) { damagePlayer(20, tw.mesh.position); toast('🌪️ The tornado threw you! (shelter in a cellar next time)'); }
      else if (nearHome) toast('🌪️ That was close! Shelter in a cellar (Big Farmhouse) next time.');
    } else toast('🌪️ You ride it out in the cellar. Safe.');
    Life.sheltered = false;
    if (hit.length) toast(`🌪️ Storm damage: ${hit.join(', ')} — repair at the board (H).`);
    else toast('🌪️ The homestead held! Barely a shingle lost.');
    saveCheckpoint();
    renderStats();
  }
});

// --- eras, retirement into heirs, wonder blessings ---
const BLESS_TEXT = {
  flame: 'Eternal Hearth — winter crops grow, cold bites 20% less.',
  harvest: 'Bountiful Soil — crops grow twice as fast.',
  oasis: 'Deep Springs — drought can’t stop your crops.',
  bell: 'Merry Bell — the homestead is cheerful (+morale).',
  light: 'Bright Beacon — lanterns ward further, fewer wolves.',
  scan: 'Storm-Warded — tornado damage halved.',
  aurora: 'Sky Blessing — +1🍎 each dawn, herd thrives in winter.',
};
function hearthEra() {
  const s = Life.stats;
  if (Home.house < 1 || Life.nights < 3 || s.maxFood < 10 || Life.clothes < 1)
    return {
      name: 'Era 1 · Survive', blurb: 'Roof, supper, clothes. The planet provides — take it.',
      goals: [
        { text: () => `Sleep ${Math.min(3, Life.nights)}/3 nights`, done: () => Life.nights >= 3 },
        { text: () => `Stockpile ${Math.min(10, s.maxFood)}/10 food at once`, done: () => s.maxFood >= 10 },
        { text: () => 'Light a campfire (below)', done: () => !!Home.campfire },
        { text: () => 'Pitch a tent (below)', done: () => !!Home.tent },
        { text: () => 'Sew a Tunic (below, 3🐑)', done: () => Life.clothes >= 1 },
      ],
    };
  if (Home.house < 2 || !Home.well || s.harvests < 1 || s.meals < 5)
    return {
      name: 'Era 2 · Settle', blurb: 'Roots and rows. A farm is a promise you water daily.',
      goals: [
        { text: () => 'Raise a Farmhouse (below)', done: () => Home.house >= 2 },
        { text: () => 'Dig the Stone Well (below)', done: () => Home.well },
        { text: () => `Harvest crops ${Math.min(1, s.harvests)}/1`, done: () => s.harvests >= 1 },
        { text: () => `Cook & eat ${Math.min(5, s.meals)}/5 hearty meals`, done: () => s.meals >= 5 },
      ],
    };
  if (!Life.spouse || Home.barn < 1 || !Life.workers.length || s.goldEarned < 50)
    return {
      name: 'Era 3 · Prosper', blurb: 'More hands, more mouths, more gold. Grow or stagnate.',
      goals: [
        { text: () => 'Marry (4❤️ + sunstone ring)', done: () => !!Life.spouse },
        { text: () => 'Raise a Barn (below)', done: () => Home.barn >= 1 },
        { text: () => 'Hire a farmhand (below)', done: () => Life.workers.length >= 1 },
        { text: () => `Earn ${Math.min(50, s.goldEarned)}/50🪙 total`, done: () => s.goldEarned >= 50 },
      ],
    };
  return {
    name: 'Era 4 · Legacy', blurb: 'Build something that outlives you — then hand it over.',
    goals: [
      { text: () => 'Big Farmhouse + cellar (below)', done: () => Home.house >= 3 },
      { text: () => 'Raise a child to teen', done: () => Life.kids.some((k) => k.stage >= 2) },
      { text: () => 'Survive a tornado', done: () => !!s.tornadoSeen },
      { text: () => `Earn ${Math.min(100, s.goldEarned)}/100🪙 total`, done: () => s.goldEarned >= 100 },
    ],
  };
}
function hearthRetireReady() {
  if (Home.house < 3) return { ok: false };
  if (!Life.kids.some((k) => k.stage >= 2)) return { ok: false };
  if (!Life.stats.tornadoSeen) return { ok: false };
  if (Life.stats.goldEarned < 100) return { ok: false };
  return { ok: true, why: `Gen ${Life.gen} complete: big house, grown heir, storm weathered, 100🪙 earned. Begin anew — harder seasons, kept homestead.` };
}
function retireToHeir() {
  const r = hearthRetireReady();
  if (!r.ok || playerDead) return;
  Life.epitaph = `Gen ${Life.gen} · ${CHAPTERS[Math.min(Life.chapter, CHAPTERS.length - 1)].name} · ${wonders.filter((w) => w.done).length} wonders · ${Object.keys(Life.hazardWins || {}).length} hazards weathered.`;
  pushStory(Life.epitaph, '🌅');
  Life.legacy = {
    gen: Life.gen,
    age: Math.round(Life.age || 20),
    score: legacyScore(),
    story: lifeStorySummary(),
    epitaph: Life.epitaph,
    chapter: CHAPTERS[Math.min(Life.chapter, CHAPTERS.length - 1)].name,
    traits: [...(Life.traits || [])],
  };
  Life.gen++;
  Life.ngPlus = (Life.ngPlus || 0) + 1;
  Life.chronicle.push(`Gen ${Life.gen - 1} retired in comfort 🌅 (${Life.stats.goldEarned}🪙 earned, Day ${Life.day})`);
  // New Game+: blueprints, journal and one heirloom tool carry over; the heir starts at Arrival
  tools.axe = Math.max(tools.axe || 1, 1.3);
  hasAxe = true; // the heir inherits the family axe
  Life.chapter = 0; Life.age = 20; Life.seenCards = []; pendingTrait = null;
  applyHeroChapter(0);
  const ng = Math.max(0, (Life.gen || 1) - 1);
  inv.wood = 8 + ng * 4; inv.stone = 4 + ng * 3; inv.gold = 3 + ng * 2; inv.food = 6 + ng * 2;
  inv.fish = 0; inv.wool = 0; inv.fur = 0; inv.leather = 1 + ng; inv.remedy = 2;
  inv.egg = 0; inv.milk = 0; inv.meal = 2;
  Ammo.bullets = Math.max(Ammo.bullets || 0, 3 + ng * 2);
  meters.energy = 100; meters.health = 100; meters.cold = 0; meters.hunger = 90; meters.warmth = 100; meters.morale = 90;
  Home.dmg = {};
  for (let i = wolves.length - 1; i >= 0; i--) {
    scene.remove(wolves[i].mesh);
    if (wolves[i].interact) { const jx = interactables.indexOf(wolves[i].interact); if (jx >= 0) interactables.splice(jx, 1); }
  }
  wolves.length = 0;
  rebuildHomestead();
  burst(player.position.clone(), 0xffd97a, 30, 3);
  chime(880);
  toast(`🌅 Generation ${Life.gen} takes the axe! New Game+${Life.ngPlus} — harder seasons, kept blueprints. The saga continues.`);
  closeBuild(); renderStats();
  saveCheckpoint();
}
tickers.push(() => { // completed wonders become homestead blessings (once each)
  Life.bless = Life.bless || {};
  const map = { flame: 'flame', harvest: 'harvest', oasis: 'oasis', bell: 'bell', light: 'light', scan: 'scan', aurora: 'aurora' };
  for (const wid of Object.keys(map)) {
    const key = map[wid];
    if (!Life.bless[key] && byId(wid)?.done) {
      Life.bless[key] = true;
      toast(`🏡 Homestead blessing — ${BLESS_TEXT[key]}`);
      chime(880);
      saveCheckpoint();
    }
  }
});

// ---------- sequential trail objectives ----------
const qInZone = (zone) => {
  const b = biomeAt(playerPos.clone().normalize());
  return zone === 'cove' ? (b === 'cove' || b === 'lagoon') : b === zone;
};
const qStage = (id) => byId(id)?.stage || 0;
const qWonder = (id) => !!byId(id)?.done;
const qGold = (n) => () => `Earn ${Math.min(n, Life.stats.goldEarned || 0)}/${n}🪙 total`;
const QUESTS = [
  {
    id: 'smith', title: 'A Hand Axe',
    hint: 'Clover Fields · pick wild fruit by hand (E), then follow the beacon to Cinder’s forge at the foot of Ember Heights and trade 5 fruit for your first axe.',
    subs: [
      { id: 'smith-fruit', text: () => `Gather 5 fruit for Cinder (${Math.min(5, inv.food || 0)}/5)`, done: () => (inv.food || 0) >= 5 },
      { id: 'smith-axe', text: 'Trade 5 fruit to Cinder for a hand axe', done: () => hasAxe },
    ],
    auto: () => hasAxe,
  },
  {
    id: 'camp', title: 'Make Camp',
    hint: 'Clover Fields · chop trees with your new axe. Gather 3 wood, then light a campfire and pitch a tent (H).',
    subs: [
      { id: 'camp-wood', text: 'Gather 3 wood', done: () => inv.wood >= 3 },
      { id: 'camp-fire', text: 'Light a campfire (H)', done: () => !!Home.campfire },
      { id: 'camp-tent', text: 'Pitch a tent (H)', done: () => !!Home.tent },
    ],
    auto: () => !!Home.campfire && !!Home.tent,
  },
  {
    id: 'night', title: 'First Night',
    hint: 'Camp · sleep in your tent, then cook and eat a meal at the campfire.',
    subs: [
      { id: 'night-sleep', text: 'Sleep in your tent until dawn', done: () => Life.nights >= 1 },
      { id: 'night-meal', text: 'Cook & eat a hearty meal', done: () => (Life.stats.meals || 0) >= 1 },
    ],
    auto: () => Life.nights >= 1 && (Life.stats.meals || 0) >= 1,
  },
  {
    id: 'roots', title: 'Put Down Roots',
    hint: 'Homestead board (H) · a farmhouse, then a stone well and your first harvest.',
    subs: [
      { id: 'roots-house', text: 'Build a Farmhouse', done: () => Home.house >= 2 },
      { id: 'roots-well', text: 'Dig a Stone Well', done: () => !!Home.well },
      { id: 'roots-harvest', text: 'Harvest a field plot', done: () => (Life.stats.harvests || 0) >= 1 },
    ],
    auto: () => Home.house >= 2 && !!Home.well && (Life.stats.harvests || 0) >= 1,
  },
  {
    id: 'flame', title: 'Tend the Flame',
    hint: 'Fernwood · find the eternal flame among the pines.',
    subs: [
      { id: 'flame-reach', text: 'Reach Fernwood', done: () => qInZone('forest') || qStage('flame') > 0 },
      { id: 'flame-1', text: 'Tend the flame (1/3)', done: () => qStage('flame') >= 1 },
      { id: 'flame-2', text: 'Feed the flame (2/3)', done: () => qStage('flame') >= 2 },
      { id: 'flame-3', text: 'Nurture the blaze (3/3)', done: () => qWonder('flame') },
    ],
    auto: () => qWonder('flame'),
  },
  {
    id: 'harvest', title: 'Bountiful Harvest',
    hint: 'Clover Fields · till a plot at the homestead (H), then plant, water and harvest.',
    subs: [
      { id: 'harvest-reach', text: 'Reach Clover Fields', done: () => qInZone('farm') || Home.plots.some((p) => p.bought) },
      { id: 'harvest-1', text: 'Till a field plot', done: () => Home.plots.some((p) => p.bought) },
      { id: 'harvest-2', text: 'Sow and water a crop', done: () => Home.plots.some((p) => p.crop && p.water) },
      { id: 'harvest-3', text: 'Bring in the harvest', done: () => qWonder('harvest') },
    ],
    auto: () => qWonder('harvest'),
  },
  {
    id: 'oasis', title: 'Wake the Oasis',
    hint: 'Sunstone Oasis · the quiet spring among the golden dunes.',
    subs: [
      { id: 'oasis-reach', text: 'Reach Sunstone Oasis', done: () => qInZone('oasis') || qStage('oasis') > 0 },
      { id: 'oasis-1', text: 'Brush the sand', done: () => qStage('oasis') >= 1 },
      { id: 'oasis-2', text: 'Turn the sunstones', done: () => qStage('oasis') >= 2 },
      { id: 'oasis-3', text: 'Wake the oasis spring', done: () => qWonder('oasis') },
    ],
    auto: () => qWonder('oasis'),
  },
  {
    id: 'bell', title: 'Ring the Bell',
    hint: 'Shell Cove · the dune bell above the tide.',
    subs: [
      { id: 'bell-reach', text: 'Reach Shell Cove', done: () => qInZone('cove') || qWonder('bell') },
      { id: 'bell-ring', text: 'Ring the dune bell', done: () => qWonder('bell') },
    ],
    auto: () => qWonder('bell'),
  },
  {
    id: 'light', title: 'Light the Lighthouse',
    hint: 'Tideglass Reef · swim out and wake the beacon.',
    subs: [
      { id: 'light-reach', text: 'Reach Tideglass Reef', done: () => qInZone('reef') || qWonder('light') },
      { id: 'light-lit', text: 'Light the lighthouse', done: () => qWonder('light') },
    ],
    auto: () => qWonder('light'),
  },
  {
    id: 'scan', title: 'Scan the Volcano',
    hint: 'Ember Heights · stand at the crater tripod and hold still.',
    subs: [
      { id: 'scan-reach', text: 'Reach Ember Heights', done: () => qInZone('volcano') || qWonder('scan') },
      { id: 'scan-done', text: 'Scan the volcano (hold still)', done: () => qWonder('scan') },
    ],
    auto: () => qWonder('scan'),
  },
  {
    id: 'aurora', title: 'Wake the Aurora',
    hint: 'Northlight · the standing stones beneath the sky-fire.',
    subs: [
      { id: 'aurora-reach', text: 'Reach Northlight', done: () => qInZone('arctic') || qWonder('aurora') },
      { id: 'aurora-done', text: 'Wake the aurora', done: () => qWonder('aurora') },
    ],
    auto: () => qWonder('aurora'),
  },
  {
    id: 'prosper', title: 'Prosper',
    hint: 'Homestead board & villagers · more hands, more gold.',
    subs: [
      { id: 'prosper-barn', text: 'Raise a Barn', done: () => Home.barn >= 1 },
      { id: 'prosper-hand', text: 'Hire a farmhand', done: () => Life.workers.length >= 1 },
      { id: 'prosper-gold', text: qGold(50), done: () => (Life.stats.goldEarned || 0) >= 50 },
    ],
    auto: () => Home.barn >= 1 && Life.workers.length >= 1 && (Life.stats.goldEarned || 0) >= 50,
  },
  {
    id: 'family', title: 'A Full Hearth',
    hint: 'Marina of Tideglass Reef · gifts, a ring, marriage, then a child.',
    subs: [
      { id: 'family-marry', text: 'Marry your sweetheart', done: () => !!Life.spouse },
      { id: 'family-child', text: 'Welcome a child', done: () => Life.kids.length >= 1 },
    ],
    auto: () => !!Life.spouse && Life.kids.length >= 1,
  },
  {
    id: 'legacy', title: 'Heir to the Farm',
    hint: 'Legacy · a big house, a grown heir, and a storm survived.',
    subs: [
      { id: 'legacy-house', text: 'Big Farmhouse + cellar', done: () => Home.house >= 3 },
      { id: 'legacy-teen', text: 'Raise your child to teen', done: () => Life.kids.some((k) => k.stage >= 2) },
      { id: 'legacy-storm', text: 'Survive a tornado', done: () => !!Life.stats.tornadoSeen },
      { id: 'legacy-gold', text: qGold(100), done: () => (Life.stats.goldEarned || 0) >= 100 },
    ],
    auto: () => Home.house >= 3 && Life.kids.some((k) => k.stage >= 2) && !!Life.stats.tornadoSeen && (Life.stats.goldEarned || 0) >= 100,
  },
  {
    id: 'retire', title: 'Pass the Axe',
    hint: 'Family & upgrades · retire when your heir is ready.',
    subs: [
      { id: 'retire-done', text: 'Retire into your heir', done: () => Life.gen >= 2 },
    ],
    auto: () => Life.gen >= 2,
  },
];
const QUEST_SUB_IDS = new Set(QUESTS.flatMap((q) => q.subs.map((st) => st.id)));
const QUEST_IDS = new Set(QUESTS.map((q) => q.id));
let questIndex = 0;
let questDone = new Set();
let questDoneObjectives = new Set();
let questTransition = false;
let questToken = 0;
let questRows = new Map();
let questTimerA = null, questTimerB = null;

function questSubText(st) { return typeof st.text === 'function' ? st.text() : st.text; }
function questSubDone(st) { return questDone.has(st.id) || st.done(); }
function questMarkSub(st, animate) {
  const row = questRows.get(st.id);
  if (!row) return;
  row.row.classList.add('done');
  row.box.classList.add('done');
  if (animate) {
    row.box.classList.remove('pop');
    void row.box.offsetWidth;
    row.box.classList.add('pop');
  }
}
function questUpdateLabels() {
  const q = QUESTS[questIndex];
  if (!q) return;
  for (const st of q.subs) {
    if (typeof st.text !== 'function') continue;
    const row = questRows.get(st.id);
    if (!row) continue;
    const label = st.text();
    if (row.txt.textContent !== label) row.txt.textContent = label;
  }
}
function questRender(animate) {
  const panel = document.getElementById('objective-panel');
  if (!panel) return;
  const q = QUESTS[questIndex];
  if (!q) return;
  const list = document.getElementById('obj-list');
  const title = document.getElementById('obj-title');
  const hint = document.getElementById('obj-hint');
  const check = document.getElementById('obj-check');
  document.getElementById('obj-index').textContent = `${questIndex + 1} / ${QUESTS.length}`;
  title.textContent = q.title;
  title.classList.remove('done');
  hint.textContent = q.hint || '';
  check.classList.remove('done', 'pop');
  list.innerHTML = '';
  questRows.clear();
  for (const st of q.subs) {
    const row = document.createElement('div');
    row.className = 'obj-sub';
    const box = document.createElement('span');
    box.className = 'obj-check';
    const txt = document.createElement('span');
    txt.className = 'obj-text';
    txt.textContent = questSubText(st);
    row.appendChild(box); row.appendChild(txt); list.appendChild(row);
    questRows.set(st.id, { row, box, txt });
    if (questDone.has(st.id)) questMarkSub(st, false);
  }
  panel.classList.remove('hidden', 'leaving', 'arriving');
  if (animate) { void panel.offsetWidth; panel.classList.add('arriving'); }
}
function questNormalize() {
  let guard = 0;
  while (questIndex < QUESTS.length && guard++ < QUESTS.length + 1) {
    const q = QUESTS[questIndex];
    const complete = (q.auto && q.auto()) || q.subs.every(questSubDone);
    if (!complete) break;
    for (const st of q.subs) questDone.add(st.id);
    questDoneObjectives.add(q.id);
    questIndex++;
  }
  if (questIndex >= QUESTS.length) return;
  const q = QUESTS[questIndex];
  for (const st of q.subs) if (!questDone.has(st.id) && st.done()) questDone.add(st.id);
}
function questResume() {
  if (!started) return;
  const panel = document.getElementById('objective-panel');
  if (!panel) return;
  questNormalize();
  if (questIndex >= QUESTS.length) { panel.classList.add('hidden'); return; }
  questRender(false);
}
function questHide() {
  questToken++;
  questTransition = false;
  clearTimeout(questTimerA); clearTimeout(questTimerB);
  const panel = document.getElementById('objective-panel');
  if (!panel) return;
  panel.classList.add('hidden');
  panel.classList.remove('leaving', 'arriving');
}
function questNew() {
  questHide();
  questIndex = 0;
  questDone = new Set();
  questDoneObjectives = new Set();
  questRows.clear();
}
function questLoad(data) {
  questHide();
  if (data && typeof data.index === 'number') {
    // v2 inserted the smith objective at the front; old saves shift by one.
    const offset = data.v === 2 ? 0 : 1;
    questIndex = Math.max(0, Math.min(QUESTS.length, (data.index | 0) + offset));
    questDone = new Set((Array.isArray(data.done) ? data.done : []).filter((id) => QUEST_SUB_IDS.has(id)));
    questDoneObjectives = new Set((Array.isArray(data.completed) ? data.completed : []).filter((id) => QUEST_IDS.has(id)));
  } else {
    questIndex = 0;
    questDone = new Set();
    questDoneObjectives = new Set();
  }
  questNormalize();
}
function questSnapshot() {
  return { v: 2, index: questIndex, done: [...questDone], completed: [...questDoneObjectives] };
}
function questCompleteActive(q) {
  if (questTransition) return;
  questTransition = true;
  for (const st of q.subs) questDone.add(st.id);
  questDoneObjectives.add(q.id);
  const panel = document.getElementById('objective-panel');
  const check = document.getElementById('obj-check');
  const title = document.getElementById('obj-title');
  const hint = document.getElementById('obj-hint');
  if (check) {
    check.classList.add('done');
    check.classList.remove('pop');
    void check.offsetWidth;
    check.classList.add('pop');
  }
  if (title) title.classList.add('done');
  if (hint) hint.textContent = 'Complete · next objective incoming…';
  chime(880);
  const token = ++questToken;
  questTimerA = setTimeout(() => {
    if (token !== questToken || !panel) return;
    panel.classList.add('leaving');
  }, 1450);
  questTimerB = setTimeout(() => {
    if (token !== questToken) return;
    questTransition = false;
    questIndex++;
    questRows.clear();
    if (questIndex >= QUESTS.length) { questFinish(); return; }
    questNormalize();
    if (questIndex >= QUESTS.length) { questFinish(); return; }
    questRender(true);
  }, 2050);
}
function questFinish() {
  const panel = document.getElementById('objective-panel');
  if (!panel) return;
  const list = document.getElementById('obj-list');
  const title = document.getElementById('obj-title');
  const hint = document.getElementById('obj-hint');
  const check = document.getElementById('obj-check');
  document.getElementById('obj-index').textContent = `${QUESTS.length} / ${QUESTS.length}`;
  title.textContent = 'All trails walked';
  title.classList.add('done');
  hint.textContent = 'The planet is whole. The hearth is yours.';
  check.classList.add('done');
  list.innerHTML = '';
  questRows.clear();
  const row = document.createElement('div');
  row.className = 'obj-sub done';
  const box = document.createElement('span');
  box.className = 'obj-check done';
  const txt = document.createElement('span');
  txt.className = 'obj-text';
  txt.textContent = 'Every small wonder, every harvest, every heir — your story continues.';
  row.appendChild(box); row.appendChild(txt); list.appendChild(row);
  panel.classList.remove('hidden', 'leaving', 'arriving');
  void panel.offsetWidth;
  panel.classList.add('arriving');
  chime(880);
  const token = ++questToken;
  questTimerA = setTimeout(() => {
    if (token !== questToken) return;
    panel.classList.add('leaving');
  }, 2800);
  questTimerB = setTimeout(() => {
    if (token !== questToken) return;
    panel.classList.add('hidden');
    panel.classList.remove('leaving', 'arriving');
  }, 3500);
}
function questTick() {
  if (!started || paused || playerDead || questTransition) return;
  const q = QUESTS[questIndex];
  if (!q) return;
  questUpdateLabels();
  if (q.auto && q.auto()) {
    for (const st of q.subs) {
      if (!questDone.has(st.id)) { questDone.add(st.id); questMarkSub(st, false); }
    }
  } else {
    let changed = false;
    for (const st of q.subs) {
      if (!questDone.has(st.id) && st.done()) {
        questDone.add(st.id);
        questMarkSub(st, true);
        changed = true;
      }
    }
    if (changed) chime(620);
  }
  if (q.subs.every((st) => questDone.has(st.id))) questCompleteActive(q);
}
tickers.push(questTick);
// --- trail beacon: a golden marker + distance readout so you never feel lost ---
// Clover Fields is left deliberately beacon-free: the meadow starts as a blank
// slate, so the player discovers and builds it without a floating gold arrow.
const QUEST_SPOTS = {
  smith: [CINDER_SHOP.lat, CINDER_SHOP.lon], camp: [2, 50], night: [-2, 56], roots: [-4.5, 54], flame: [12, 158], harvest: [-4.5, 53.5],
  oasis: [4, 110], bell: [14, 279], light: [2, 230], scan: [8, 328], aurora: [60, 140],
  prosper: [-2, 56], family: [5.5, 47], legacy: [-2, 56], retire: [-2, 56],
};
// The smith objective guides to the nearest hand-pickable fruit until the pack
// holds the five-fruit price, then points at Cinder's forge.
function smithGuideSpot() {
  if ((inv.food || 0) >= 5) return [CINDER_SHOP.lat, CINDER_SHOP.lon];
  let best = null, bestD = Infinity;
  for (const nd of nodes) {
    if (nd.item !== 'food' || nd.tool || nd.depleted || !nd.interact) continue;
    const d = player.position.distanceTo(nd.interact.pos);
    if (d < bestD) { bestD = d; best = nd; }
  }
  return best ? [best.lat, best.lon] : [3, 46];
}
const questBeacon = new THREE.Group();
questBeacon.visible = false;
let questDistEl = null;
tickers.push(() => {
  if (!started || paused) { questBeacon.visible = false; return; }
  const q = QUESTS[questIndex];
  if (!q || !(QUEST_SPOTS[q.id] || q.id === 'smith')) { questBeacon.visible = false; return; }
  if (!questDistEl) {
    questDistEl = document.createElement('div');
    questDistEl.id = 'obj-dist';
    questDistEl.style.cssText = 'margin-top:4px;font-size:12px;opacity:.85';
    document.getElementById('objective-panel')?.appendChild(questDistEl);
  }
  const [la, lo] = q.id === 'smith' ? smithGuideSpot() : QUEST_SPOTS[q.id];
  const target = anchor(la, lo, 2.2);
  const d = player.position.distanceTo(target);
  const cloverField = biomeAt(target.clone().normalize()) === 'farm';
  const hideBeacon = cloverField && q.id !== 'smith';
  questBeacon.visible = false;
  if (questDistEl) questDistEl.textContent = hideBeacon ? '' : (d < 4 ? '✨ You are here — press E!' : `➤ ${Math.round(d)}m${d <= 20 ? ' — almost there' : ''}`);
});

// ==================== GRAPHICS 3x pass ====================
// ---------- fog of war: unexplored planet stays under a dark shroud ----------
// A slightly larger sphere samples an equirectangular reveal mask. The mask
// starts black; walking the planet paints soft holes into it, and those holes
// are saved with the slot so explored ground stays visible forever.
const FOG_R = R + 0.95; // ground level: shadow the map, not the sky
const FOG_MASK_W = 512, FOG_MASK_H = 256;
const FOG_REVEAL_DEG = 15;
const fogCanvas = document.createElement('canvas');
fogCanvas.width = FOG_MASK_W; fogCanvas.height = FOG_MASK_H;
const fogCtx = fogCanvas.getContext('2d');
fogCtx.fillStyle = '#000';
fogCtx.fillRect(0, 0, FOG_MASK_W, FOG_MASK_H);
const fogTexture = new THREE.CanvasTexture(fogCanvas);
fogTexture.flipY = false; // the shader computes UVs from latitude directly
fogTexture.wrapS = THREE.RepeatWrapping;
fogTexture.wrapT = THREE.ClampToEdgeWrapping;
fogTexture.minFilter = THREE.LinearFilter;
fogTexture.magFilter = THREE.LinearFilter;
fogTexture.generateMipmaps = false;
const fogPoints = [];
const fogKeys = new Set();
let fogLast = null;
function fogKey(lat, lon) {
  const wrapped = ((lon + 180) % 360 + 360) % 360 - 180;
  return `${Math.round(lat)}:${Math.round(wrapped)}`;
}
function fogPaint(lat, lon) {
  const cx = ((lon + 180) / 360) * FOG_MASK_W;
  const cy = ((90 - lat) / 180) * FOG_MASK_H;
  const rad = FOG_REVEAL_DEG * (FOG_MASK_W / 360);
  const g = fogCtx.createRadialGradient(cx, cy, 0, cx, cy, rad);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.6, 'rgba(255,255,255,1)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  fogCtx.save();
  fogCtx.globalCompositeOperation = 'lighter';
  fogCtx.fillStyle = g;
  for (const dx of [-FOG_MASK_W, 0, FOG_MASK_W]) {
    const x = cx + dx;
    if (x + rad < 0 || x - rad > FOG_MASK_W) continue;
    fogCtx.beginPath();
    fogCtx.arc(x, cy, rad, 0, Math.PI * 2);
    fogCtx.fill();
  }
  fogCtx.restore();
  fogTexture.needsUpdate = true;
}
function fogReveal(lat, lon, force = false) {
  const wrapped = ((lon + 180) % 360 + 360) % 360 - 180;
  const key = fogKey(lat, wrapped);
  if (!force && fogKeys.has(key)) return;
  fogKeys.add(key);
  fogPoints.push([Number(lat.toFixed(2)), Number(wrapped.toFixed(2))]);
  fogPaint(lat, wrapped);
  fogLast = { lat, lon: wrapped };
}
function fogPlayerLatLon() {
  const n = playerPos.clone().normalize();
  return [Math.asin(THREE.MathUtils.clamp(n.y, -1, 1)) / DEG, (Math.atan2(n.z, n.x) / DEG + 540) % 360 - 180];
}
function fogRevealAtPlayer(force = false) {
  const [la, lo] = fogPlayerLatLon();
  fogReveal(la, lo, force);
}
function fogClearMask() {
  fogCtx.globalCompositeOperation = 'source-over';
  fogCtx.fillStyle = '#000';
  fogCtx.fillRect(0, 0, FOG_MASK_W, FOG_MASK_H);
  fogTexture.needsUpdate = true;
  fogPoints.length = 0;
  fogKeys.clear();
  fogLast = null;
}
function fogSnapshot() {
  return { circles: fogPoints.map((p) => [p[0], p[1]]) };
}
function fogRestoreFromSave(data, additive = false) {
  if (!additive) fogClearMask();
  const circles = Array.isArray(data?.circles) ? data.circles : [];
  for (const c of circles) {
    if (!Array.isArray(c) || !Number.isFinite(Number(c[0])) || !Number.isFinite(Number(c[1]))) continue;
    const la = THREE.MathUtils.clamp(Number(c[0]), -90, 90);
    const lo = Number(c[1]);
    if (!additive || !fogKeys.has(fogKey(la, lo))) fogReveal(la, lo);
  }
  if (!additive) fogRevealAtPlayer();
}
const fogShroud = new THREE.Mesh(
  new THREE.SphereGeometry(FOG_R, 96, 64),
  new THREE.ShaderMaterial({
    uniforms: {
      uMask: { value: fogTexture },
      uColor: { value: new THREE.Color(0x090c0f) },
      uTime: { value: 0 },
    },
    vertexShader: `
      varying vec3 vFogPos;
      void main() {
        vFogPos = position;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform sampler2D uMask;
      uniform vec3 uColor;
      uniform float uTime;
      varying vec3 vFogPos;
      float fogHash(vec2 p) {
        return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
      }
      void main() {
        vec3 n = normalize(vFogPos);
        float lon = atan(n.z, n.x);
        float lat = asin(clamp(n.y, -1.0, 1.0));
        vec2 uv = vec2(lon * 0.15915494 + 0.5, 0.5 - lat * 0.31830989);
        float revealed = texture2D(uMask, uv).r;
        float alpha = (1.0 - revealed) * 0.55;
        if (alpha < 0.012) discard;
        float grain = fogHash(floor(uv * vec2(340.0, 170.0)) + floor(uTime * 0.05));
        vec3 col = uColor + vec3(grain * 0.012);
        gl_FragColor = vec4(col, alpha);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
    transparent: true,
    side: THREE.FrontSide,
    depthTest: false,
    depthWrite: false,
    fog: false,
  })
);
fogShroud.name = 'fog-of-war';
fogShroud.frustumCulled = false;
fogShroud.renderOrder = 20;
fogShroud.visible = false; // title/menu vista stays unobscured
fogShroud.userData.noPaperOutline = true;
scene.add(fogShroud);
// Reveal the starting patch immediately, then keep painting as the hero walks.
fogRevealAtPlayer(true);
tickers.push((t, dt) => {
  try { fogShroud.material.uniforms.uTime.value = t; } catch { /* headless */ }
  if (!started || paused || playerDead) return;
  const [la, lo] = fogPlayerLatLon();
  if (!fogLast) { fogReveal(la, lo); return; }
  let dLon = Math.abs(lo - fogLast.lon);
  if (dLon > 180) dLon = 360 - dLon;
  if (Math.hypot(la - fogLast.lat, dLon) > 1.25) fogReveal(la, lo);
});
// --- cartography: fog coverage milestones reward genuine exploration ---
const Chart = { percent: 0, speed: 1, stamina: 1, zoom: 1 };
const CHART_STEPS = [
  { key: '25', p: 0.25, text: '25% charted — +8% travel speed' },
  { key: '50', p: 0.5, text: '50% charted — sprinting costs 10% less energy' },
  { key: '75', p: 0.75, text: '75% charted — spyglass zoom +8%' },
  { key: '100', p: 1, text: '100% charted — the master chart yields +1 insight each dawn' },
];
function fogCompletion() {
  try {
    const data = fogCtx.getImageData(0, 0, FOG_MASK_W, FOG_MASK_H).data;
    let total = 0, seen = 0;
    for (let y = 0; y < FOG_MASK_H; y += 4) {
      const lat = (90 - (y + 2) / FOG_MASK_H * 180) * DEG;
      const w = Math.max(0.05, Math.cos(lat));
      for (let x = 0; x < FOG_MASK_W; x += 4) {
        total += w;
        if (data[(y * FOG_MASK_W + x) * 4] > 100) seen += w;
      }
    }
    return total ? THREE.MathUtils.clamp(seen / total, 0, 1) : 0;
  } catch { return Chart.percent; }
}
function applyChartPerks(silent = false) {
  const m = Life.chartMilestones || (Life.chartMilestones = {});
  Chart.speed = m['25'] ? 1.08 : 1;
  Chart.stamina = m['50'] ? 0.9 : 1;
  Chart.zoom = m['75'] ? 1.08 : 1;
  try { camera.zoom = Chart.zoom; camera.updateProjectionMatrix(); } catch { /* early */ }
  if (!silent) renderStats();
}
function checkChartMilestones() {
  Chart.percent = fogCompletion();
  for (const step of CHART_STEPS) {
    if (Chart.percent >= step.p && !(Life.chartMilestones || {})[step.key]) {
      Life.chartMilestones = Life.chartMilestones || {};
      Life.chartMilestones[step.key] = true;
      applyChartPerks();
      toast(`🗺️ ${step.text}`);
      chime(900);
      saveCheckpoint();
    }
  }
}
let chartT = 1.5;
tickers.push((t, dt) => {
  if (!started || paused) return;
  chartT -= dt;
  if (chartT > 0) return;
  chartT = 2.5;
  checkChartMilestones();
});
// --- sun + moon glow sprites that track the sky ---
function glowTexture(inner, outer) {
  const cv = document.createElement('canvas'); cv.width = cv.height = 128;
  const ctx = cv.getContext('2d');
  const g = ctx.createRadialGradient(64, 64, 4, 64, 64, 64);
  g.addColorStop(0, inner); g.addColorStop(0.35, inner); g.addColorStop(1, outer);
  ctx.fillStyle = g; ctx.fillRect(0, 0, 128, 128);
  const tx = new THREE.CanvasTexture(cv); tx.colorSpace = THREE.SRGBColorSpace;
  return tx;
}
const sunSpr = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTexture('rgba(255,240,200,1)', 'rgba(255,180,80,0)'), transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, fog: false }));
sunSpr.scale.setScalar(26 * S); scene.add(sunSpr);
const moonSpr = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTexture('rgba(220,235,255,1)', 'rgba(150,180,255,0)'), transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, fog: false }));
moonSpr.scale.setScalar(13 * S); scene.add(moonSpr);
// --- drifting clouds ---
const clouds = [];
{
  const cloudMat = mat(0xeef6f4, { roughness: 0.94, transparent: true, opacity: 0.9 });
  cloudMat.userData.isPaperCloud = true;
  for (let i = 0; i < 9; i++) {
    const c = new THREE.Group();
    c.userData.noPaperOutline = true;
    const puffs = 5 + ((Math.random() * 3) | 0);
    for (let k = 0; k < puffs; k++) {
      const s = new THREE.Mesh(new THREE.IcosahedronGeometry(rand(1.6, 2.7), 1), cloudMat);
      s.position.set(k * rand(1.4, 2.1) - puffs * 0.85, rand(-0.55, 0.7), rand(-1.0, 1.0));
      s.scale.set(rand(1.05, 1.45), rand(0.58, 0.85), rand(0.85, 1.2));
      s.castShadow = false; s.receiveShadow = false;
      s.userData.noPaperOutline = true;
      c.add(s);
    }
    const a = rand(Math.PI * 2), rr = R + rand(18, 26);
    c.position.set(Math.cos(a) * rr, rand(45, 70), Math.sin(a) * rr);
    c.userData = { a, rr, sp: rand(0.008, 0.02), y: c.position.y };
    scene.add(c); clouds.push(c);
  }
}
// --- butterflies by day ---
const butterflies = [];
{
  const wingCols = [0xff8fb3, 0xffd23d, 0x9df0a8, 0x7ad9ff];
  for (let i = 0; i < 8; i++) {
    const g = new THREE.Group();
    const wm = mat(wingCols[i % 4], { side: THREE.DoubleSide });
    const bodyM = mat(0x3a3330);
    const body = mesh(new THREE.CapsuleGeometry(0.03, 0.22, 4, 8), bodyM, 0, 0, 0, false);
    body.rotation.x = Math.PI / 2; g.add(body);
    g.add(mesh(new THREE.SphereGeometry(0.045, 8, 6), bodyM, 0, 0.01, 0.15, false));
    for (const sx of [-1, 1]) { // antennae with club tips
      const an = mesh(new THREE.CylinderGeometry(0.006, 0.006, 0.18, 4), bodyM, sx * 0.05, 0.08, 0.22, false);
      an.rotation.x = 0.9; an.rotation.z = -sx * 0.35; g.add(an);
      g.add(mesh(new THREE.SphereGeometry(0.014, 6, 5), bodyM, sx * 0.1, 0.15, 0.3, false));
    }
    const wl = new THREE.Group(); wl.position.set(0.03, 0.02, 0.02); g.add(wl);
    const wr = new THREE.Group(); wr.position.set(-0.03, 0.02, 0.02); g.add(wr);
    for (const [w, sx] of [[wl, 1], [wr, -1]]) {
      const fore = mesh(new THREE.PlaneGeometry(0.3, 0.24), wm, sx * 0.15, 0, 0.02, false);
      fore.rotation.x = -Math.PI / 2; w.add(fore);
      const hind = mesh(new THREE.PlaneGeometry(0.24, 0.2), wm, sx * 0.12, 0, -0.12, false);
      hind.rotation.x = -Math.PI / 2; w.add(hind);
    }
    scene.add(g);
    const home = [ [8, 48], [14, 160], [4, 44], [12, 282] ][i % 4];
    butterflies.push({ g, wl, wr, lat: home[0], lon: home[1], ph: rand(6), r: rand(1.5, 3) });
  }
}
// --- fireflies by night (single Points cloud around home + forest) ---
let fireflyPts = null; const fireflyBase = [];
{
  const spots = [homeSpot(HOME.lat, HOME.lon, 1.5), anchor(14, 158, 1.5), anchor(8, 52, 1.5)];
  const pos = new Float32Array(48 * 3);
  for (let i = 0; i < 48; i++) {
    const s = spots[i % 3].clone().add(V3(rand(-3, 3), rand(0, 2), rand(-3, 3)));
    fireflyBase.push(s);
    pos[i * 3] = s.x; pos[i * 3 + 1] = s.y; pos[i * 3 + 2] = s.z;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  fireflyPts = new THREE.Points(g, new THREE.PointsMaterial({ color: 0xc8f79a, size: 0.32, transparent: true, opacity: 0.9 }));
  fireflyPts.frustumCulled = false;
  scene.add(fireflyPts);
}
// --- seabirds circling reef + cove ---
const seabirds = [];
for (let i = 0; i < 4; i++) {
  const { g, body, wl, wr } = makeBirdMesh(0.8, 0xf4f7fa, 0xe4ebf0, ['#d8e1e8', '#ffffff']);
  scene.add(g);
  seabirds.push({ g, body, wl, wr, cx: i < 2 ? 2 : 8, cz: i < 2 ? 228 : 285, r: rand(4, 7), h: rand(6, 9), sp: rand(0.25, 0.45) * (i % 2 ? 1 : -1), ph: rand(6) });
}
// --- shoreline foam rings (breathe in and out) ---
const foamRings = [];
for (const [la, lo, r] of [[2, 230, 8.2], [-8, 288, 4.2], [6, 286, 3.4]]) {
  const b = latLonToVec3(la, lo, 0).normalize();
  const ring = mesh(new THREE.TorusGeometry(r, 0.09, 6, 40).rotateX(Math.PI / 2),
    new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.45 }), 0, 0, 0, false);
  orientOnSphere(ring, b.clone().multiplyScalar(R + 0.18), 0);
  scene.add(ring);
  foamRings.push({ m: ring, ph: rand(6), base: r });
}
// --- lily pads on still ponds ---
for (const [la, lo] of [[4, 112], [4.6, 112.6], [3.4, 111.4], [16, 170], [16.6, 170.5]]) {
  const b = latLonToVec3(la, lo, 0).normalize();
  const pad = mesh(new THREE.CircleGeometry(rand(0.25, 0.45), 9).rotateX(-Math.PI / 2), mat(0x2f9e5f), 0, 0, 0, false);
  orientOnSphere(pad, b.clone().multiplyScalar(R + heightFor(b) + 0.28), rand(3));
  scene.add(pad);
}
{
  const b = latLonToVec3(4.3, 112.3, 0).normalize();
  const bloom = mesh(new THREE.IcosahedronGeometry(0.22, 0), mat(0xff8fb3), 0, 0, 0, false);
  orientOnSphere(bloom, b.clone().multiplyScalar(R + heightFor(b) + 0.4), 0);
  scene.add(bloom);
}
// --- glow mushrooms ringing the forest camp (pulse at night) ---
const shroomCapM = new THREE.MeshStandardMaterial({ color: 0xe04a5a, emissive: 0xa01030, emissiveIntensity: 0.4, flatShading: true, roughness: 0.6 });
for (let i = 0; i < 10; i++) {
  const la = 12 + rand(-4, 4), lo = 158 + rand(-4, 4);
  if (Math.hypot(la - 12, lo - 158) < 1.6) continue;
  const g = new THREE.Group();
  g.add(mesh(new THREE.CylinderGeometry(0.09, 0.12, 0.4, 6), mat(0xf3e9dc), 0, 0.2, 0));
  g.add(mesh(new THREE.SphereGeometry(0.24, 8, 5, 0, Math.PI * 2, 0, Math.PI / 2), shroomCapM, 0, 0.38, 0, false));
  const b = latLonToVec3(la, lo, 0);
  orientOnSphere(g, latLonToVec3(la, lo, heightFor(b.normalize()) + 0.02), rand(3));
  scene.add(g);
}
// --- pale birch grove between farm and forest ---
const _birchBarkM = furM('birch-bark', 0xf0ece0, ['#38322c', '#5e554c', '#d8d2c2'], { pattern: 'birch', roughness: 0.92 });
const _birchLeaf1 = mat(0x86cc5e);
const _birchLeaf2 = mat(0xade684);
function makeBirch(h = 3) {
  const g = new THREE.Group();
  g.add(mesh(_aoDiscGeo, _aoDiscMat, 0, 0.03, 0, false));
  g.add(mesh(new THREE.CylinderGeometry(0.11, 0.21, h, 6), _birchBarkM, 0, h / 2, 0));
  for (let i = 0; i < 3; i++) {
    const a = (i / 3) * Math.PI * 2 + 0.4;
    const b = mesh(new THREE.CylinderGeometry(0.035, 0.065, 0.9, 5), _birchBarkM, Math.cos(a) * 0.24, h * 0.78, Math.sin(a) * 0.24, false);
    b.rotation.z = -Math.cos(a) * 0.52; b.rotation.x = Math.sin(a) * 0.52;
    g.add(b);
  }
  const c1 = mesh(new THREE.IcosahedronGeometry(1.05, 1), _birchLeaf1, 0, h + 0.48, 0);
  c1.scale.set(1.0, 0.88, 1.0); g.add(c1);
  const c2 = mesh(new THREE.IcosahedronGeometry(0.72, 1), _birchLeaf2, 0.56, h + 0.14, 0.28, false);
  c2.scale.set(1.05, 0.84, 1.05); g.add(c2);
  const c3 = mesh(new THREE.IcosahedronGeometry(0.65, 1), _birchLeaf1, -0.48, h + 0.2, -0.3, false);
  c3.scale.set(1.0, 0.85, 1.0); g.add(c3);
  return g;
}
{
  const grove = new THREE.Group(); scene.add(grove);
  const put = (obj, la, lo, yaw = 0) => {
    const b = latLonToVec3(la, lo, 0);
    orientOnSphere(obj, latLonToVec3(la, lo, heightFor(b.normalize()) + 0.05), yaw);
    grove.add(obj); return obj;
  };
  for (let i = 0; i < 18; i++) {
    const la = rand(19, 27), lo = rand(148, 168);
    const birch = put(makeBirch(rand(2.4, 3.6)), la, lo, rand(3));
    addChoppableTree(birch, la, lo, 'Birch', 0x8fd06a);
  }
}
// --- one graphics ticker to rule the ambience ---
let emberT = 0;
tickers.push((t, dt) => {
  const night = isNight();
  // sun/moon sprites ride the sky
  sunSpr.position.copy(sun.position).normalize().multiplyScalar(190 * S);
  sunSpr.material.opacity = 0.35 + (sun.intensity / 2.3) * 0.65;
  moonSpr.position.copy(sun.position).normalize().multiplyScalar(-185 * S);
  moonSpr.material.opacity = night ? 0.9 : 0.0;
  // clouds sail on
  for (const c of clouds) {
    c.userData.a += dt * c.userData.sp;
    c.position.set(Math.cos(c.userData.a) * c.userData.rr, c.userData.y + Math.sin(t * 0.4 + c.userData.rr) * 0.6, Math.sin(c.userData.a) * c.userData.rr);
  }
  // butterflies flutter by day, fireflies dance by night
  for (const b of butterflies) {
    b.g.visible = !night;
    if (!b.g.visible) continue;
    const base = latLonToVec3(b.lat, b.lon, 0).normalize().multiplyScalar(R + heightFor(latLonToVec3(b.lat, b.lon, 0).normalize()) + 1.2);
    b.g.position.set(
      base.x + Math.sin(t * 0.9 + b.ph) * b.r,
      base.y + Math.sin(t * 2.1 + b.ph) * 0.5 + 0.4,
      base.z + Math.cos(t * 0.7 + b.ph) * b.r);
    // nose into the drift, rolling gently as it bobs
    const vx = Math.cos(t * 0.9 + b.ph) * 0.9 * b.r, vz = -Math.sin(t * 0.7 + b.ph) * 0.7 * b.r;
    b.g.rotation.set(Math.sin(t * 2.1 + b.ph) * 0.1, Math.atan2(vx, vz), Math.sin(t * 1.4 + b.ph) * 0.12);
    const f = 0.35 + Math.abs(Math.sin(t * 15 + b.ph)) * 0.95;
    b.wl.rotation.z = f; b.wr.rotation.z = -f;
  }
  if (fireflyPts) {
    fireflyPts.visible = night;
    if (night) {
      const arr = fireflyPts.geometry.attributes.position;
      for (let i = 0; i < fireflyBase.length; i++) {
        const s = fireflyBase[i];
        arr.array[i * 3] = s.x + Math.sin(t * 0.8 + i * 1.7) * 0.8;
        arr.array[i * 3 + 1] = s.y + Math.sin(t * 1.3 + i * 2.3) * 0.5;
        arr.array[i * 3 + 2] = s.z + Math.cos(t * 0.6 + i) * 0.8;
      }
      arr.needsUpdate = true;
      fireflyPts.material.opacity = 0.6 + Math.sin(t * 3) * 0.25;
    }
  }
  // seabirds wheel over the water: real heading + banked turns
  for (const s of seabirds) {
    const a = t * s.sp + s.ph;
    const dir = Math.sign(s.sp);
    const posAt = (aa) => latLonToVec3(s.cx + Math.cos(aa) * 6, s.cz + Math.sin(aa) * 10, 0).normalize();
    const hAt = (aa) => {
      const p0 = posAt(aa), p1 = posAt(aa + 0.06 * dir);
      return p1.addScaledVector(p0, -p1.dot(p0)).normalize();
    };
    const n0 = posAt(a);
    s.g.position.copy(n0).multiplyScalar(R + s.h + Math.sin(t * 1.5 + s.ph) * 0.5);
    const h0 = hAt(a), h1 = hAt(a + 0.06 * dir);
    const m = new THREE.Matrix4().lookAt(V3(0, 0, 0), h0.clone().negate(), n0);
    s.g.quaternion.setFromRotationMatrix(m);
    const turn = Math.atan2(new THREE.Vector3().crossVectors(h0, h1).dot(n0), h0.dot(h1));
    s.g.rotateZ(THREE.MathUtils.clamp(-turn * 4, -0.45, 0.45));
    const glide = 0.45 + 0.55 * Math.sin(t * 0.7 + s.ph);
    const flap = Math.sin(t * 10 + s.ph) * 0.7 * glide;
    wingFlap(s.wl, flap); wingFlap(s.wr, flap);
    s.body.position.y = Math.sin(t * 1.4 + s.ph) * 0.02;
  }
  // foam breathes, windows glow after dark, mushrooms pulse
  for (const f of foamRings) {
    const k = 1 + Math.sin(t * 1.4 + f.ph) * 0.05;
    f.m.scale.set(k, 1, k);
    f.m.material.opacity = 0.35 + Math.sin(t * 1.4 + f.ph) * 0.12;
  }
  windowGlowM.emissiveIntensity = night ? 1.8 : (papercraftCam ? 1.15 : 0.4);
  shroomCapM.emissiveIntensity = night ? 1.4 + Math.sin(t * 2.5) * 0.4 : 0.4;
  // embers rise from the two hearths
  emberT -= dt;
  if (emberT <= 0) {
    emberT = 0.4;
    if (window.__fire) burst(window.__fire.position.clone().add(V3(0, 1.2, 0)), 0xff9a3d, 2, 0.8);
    if (homeFirePos) burst(homeFirePos.clone(), 0xff9a3d, 2, 0.8);
  }
});

// ---------- stone cairns: old waypoint landmarks (they no longer save) ----------
// ---------- settings ----------
const SETTINGS_KEY = 'little-planet-settings-v1';
const SETTINGS_GROUPS = [
  { id: 'gameplay', icon: '🌱', name: 'Gameplay', desc: 'Difficulty, weather, thief encounters and saves' },
  { id: 'graphics', icon: '✨', name: 'Graphics', desc: 'Quality and visual effects' },
  { id: 'camera', icon: '🎥', name: 'Camera', desc: 'Distance, orbit speed and cursor' },
  { id: 'interface', icon: '🖥️', name: 'Interface', desc: 'Text, contrast and hazard alerts' },
  { id: 'audio', icon: '🔊', name: 'Audio', desc: 'Chimes, barks and toasts' },
];
const SETTINGS_DEFS = [
  { id: 'sound', group: 'audio', name: 'Sound', desc: 'Chimes, barks & toasts', opts: [true, false], labels: { true: 'On 🔊', false: 'Off 🔇' } },
  { id: 'quality', group: 'graphics', name: 'Graphics quality', desc: 'Low helps slow devices', opts: ['high', 'low'], labels: { high: 'High ✨', low: 'Low ⚡' } },
  { id: 'artStyle', group: 'graphics', name: 'Art style', desc: 'Papercraft board: printed paper palette, ink outlines, paper texture', opts: ['storybook', 'papercraft'], labels: { storybook: 'Storybook 📖', papercraft: 'Papercraft diorama 🏺' } },
  { id: 'hero', group: 'gameplay', name: 'Traveler', desc: 'Pip the Sprout Keeper or Nova the Starlight Explorer', opts: ['pip', 'nova'], labels: { pip: 'Pip 🌱', nova: 'Nova ⭐' } },
  { id: 'cam', group: 'camera', name: 'Camera orbit speed', desc: 'Mouse-drag sensitivity', opts: ['slow', 'normal', 'fast'], labels: { slow: 'Slow', normal: 'Normal', fast: 'Fast' } },
  { id: 'cameraDistance', group: 'camera', name: 'Camera distance', desc: 'Follow-camera framing', opts: [0.4, 0.5, 0.7, 1.0], labels: { 0.4: 'Very close', 0.5: 'Close', 0.7: 'Medium', 1: 'Wide' } },
  { id: 'cursor', group: 'camera', name: 'Context cursor', desc: 'Axe, sword & tool icons over the world', opts: [true, false], labels: { true: 'On 🖱️', false: 'Off' } },
  { id: 'autosave', group: 'gameplay', name: 'Autosave', desc: 'Sleep and trades save quietly on their own', opts: [true, false], labels: { true: 'On 💾', false: 'Off ✋' } },
  { id: 'difficulty', group: 'gameplay', name: 'Life difficulty', desc: 'How hard the planet pushes back', opts: ['cozy', 'standard', 'frontier'], labels: { cozy: 'Cozy 🌤️', standard: 'Standard ⛅', frontier: 'Frontier 🌩️' } },
  { id: 'effects', group: 'graphics', name: 'Flashes & shake', desc: 'Reduced is easier on the eyes', opts: ['full', 'reduced'], labels: { full: 'Full ✨', reduced: 'Reduced 🧘' } },
  { id: 'textSize', group: 'interface', name: 'Text size', desc: 'HUD and journal text', opts: ['normal', 'large'], labels: { normal: 'Normal', large: 'Large 🔎' } },
  { id: 'contrast', group: 'interface', name: 'High contrast', desc: 'Stronger panels and outlines', opts: ['normal', 'high'], labels: { normal: 'Normal', high: 'High ◐' } },
  { id: 'hazardPause', group: 'interface', name: 'Pause on hazard', desc: 'Freeze the game when a hazard begins', opts: [false, true], labels: { false: 'Off', true: 'On ⏸️' } },
  { id: 'hazardIcons', group: 'interface', name: 'Hazard icons', desc: 'Colorblind-safe text badges', opts: ['emoji', 'safe'], labels: { emoji: 'Emoji', safe: 'Safe [STORM]' } },
  { id: 'harshWeather', group: 'gameplay', name: 'Harsh weather', desc: 'Major hazards and damage', opts: [true, false], labels: { true: 'On ⛈️', false: 'Off 🌤️' } },
  { id: 'thieves', group: 'gameplay', name: 'Thieves & rustlers', desc: 'Night robber and poacher encounters', opts: [true, false], labels: { true: 'On 🥷', false: 'Off 🕊️' } },
  { id: 'permadeath', group: 'gameplay', name: 'Permadeath', desc: 'No respawn after death — return to title', opts: [false, true], labels: { false: 'Off', true: 'On 💀' } },
];
let settings = { sound: true, quality: 'high', artStyle: 'storybook', hero: 'pip', cam: 'normal', cameraDistance: 0.5, autosave: true, cursor: true, difficulty: 'standard', effects: 'full', textSize: 'normal', contrast: 'normal', hazardPause: false, hazardIcons: 'emoji', harshWeather: true, thieves: true, permadeath: false };
try { Object.assign(settings, JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}')); } catch { /* fresh */ }
function persistSettings() { try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { /* private mode */ } }
function applySettings() {
  muted = (settings.sound === false);
  const sb = document.getElementById('btn-sound');
  if (sb) sb.textContent = muted ? '🔇' : '🔊';
  try { renderer.setPixelRatio(settings.quality === 'low' ? 1 : Math.min(devicePixelRatio, 1.5)); } catch { /* headless */ }
  try { composer.setPixelRatio(renderer.getPixelRatio()); composer.setSize(innerWidth, innerHeight); } catch { /* headless */ }
  updatePaperTexel();
  applyArtStyle();
  try {
    const shadowSize = settings.quality === 'low' ? 1024 : 2048;
    if (sun.shadow.mapSize.x !== shadowSize) {
      sun.shadow.mapSize.set(shadowSize, shadowSize);
      if (sun.shadow.map) { sun.shadow.map.dispose(); sun.shadow.map = null; }
      renderer.shadowMap.needsUpdate = true;
    }
  } catch { /* headless */ }
  applyFollowZoom();
  const heroKey = HERO_CHARACTERS[settings.hero] ? settings.hero : 'pip';
  settings.hero = heroKey;
  if (heroKey !== activeHeroKey) loadHeroCharacter(heroKey);
  try {
    const custom = settings.cursor !== false && !('ontouchstart' in window);
    document.body.classList.toggle('custom-cursor', custom);
    if (!custom) hideContextCursor();
  } catch { /* headless */ }
  try {
    document.body.classList.toggle('text-large', settings.textSize === 'large');
    document.body.classList.toggle('contrast-high', settings.contrast === 'high');
  } catch { /* headless */ }
}
// Papercraft diorama art style: smooth watercolor cardstock terrain,
// world-space fibrous paper & warm gouache materials on all props, matte teal
// paper water with hand-drawn ripples, clean cream cardstock clouds, and a
// geometry-aware G-buffer pass for crisp inner cream cut-paper rims + fine
// warm sepia ink outlines.
const _paperPatchedMats = new WeakSet();
function patchMaterialForPapercraft(m) {
  if (!m || !m.isMeshStandardMaterial || _paperPatchedMats.has(m)) return;
  if (m === planetMesh?.userData?._paperMat || m === planetMesh?.userData?._origMat) return;
  if (m.userData?.isPaperCloud) return;
  _paperPatchedMats.add(m);
  const prevCompile = m.onBeforeCompile;
  const prevKey = m.customProgramCacheKey ? m.customProgramCacheKey.bind(m) : () => '';
  m.customProgramCacheKey = () => `${prevKey()}|papercraft-prop-v1`;
  m.onBeforeCompile = (shader, r) => {
    if (prevCompile) prevCompile.call(m, shader, r);
    shader.uniforms.uPaper = paperMatUniforms.uPaper;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `
        #include <common>
        varying vec3 vPWorldPos;
      `)
      .replace('#include <project_vertex>', `
        #include <project_vertex>
        vec4 _pwp = vec4(transformed, 1.0);
        #ifdef USE_INSTANCING
          _pwp = instanceMatrix * _pwp;
        #endif
        vPWorldPos = (modelMatrix * _pwp).xyz;
      `);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `
        #include <common>
        uniform float uPaper;
        varying vec3 vPWorldPos;
        float ppHash(vec3 p) {
          p = fract(p * vec3(443.897, 441.423, 437.195));
          p += dot(p, p.yzx + 19.19);
          return fract((p.x + p.y) * p.z);
        }
        float ppNoise(vec3 p) {
          vec3 i = floor(p), f = fract(p);
          f = f * f * (3.0 - 2.0 * f);
          return mix(
            mix(mix(ppHash(i), ppHash(i + vec3(1,0,0)), f.x),
                mix(ppHash(i + vec3(0,1,0)), ppHash(i + vec3(1,1,0)), f.x), f.y),
            mix(mix(ppHash(i + vec3(0,0,1)), ppHash(i + vec3(1,0,1)), f.x),
                mix(ppHash(i + vec3(0,1,1)), ppHash(i + vec3(1,1,1)), f.x), f.y),
            f.z
          );
        }
      `)
      .replace('#include <color_fragment>', `
        #include <color_fragment>
        if (uPaper > 0.01) {
          vec3 pc = diffuseColor.rgb;
          float lum = dot(pc, vec3(0.299, 0.587, 0.114));
          // Harmonize props into the warm hand-painted gouache cardstock palette
          float isGreen = smoothstep(0.015, 0.09, pc.g - max(pc.r, pc.b));
          float brightG = smoothstep(0.16, 0.36, lum);
          vec3 deepPine = vec3(pc.g * 0.54, pc.g * 0.78, pc.g * 0.24);
          vec3 oliveLeaf = vec3(pc.g * 1.06, pc.g * 0.96, pc.g * 0.26);
          pc = mix(pc, mix(deepPine, oliveLeaf, brightG), isGreen * 0.52);
          // Warm coral-rose & blush cream gouache for cherry blossoms & warm reds
          float isPink = smoothstep(0.05, 0.18, pc.r - pc.g) * smoothstep(0.18, 0.45, pc.b);
          pc = mix(pc, vec3(pc.r * 1.02, pc.g * 0.88 + pc.r * 0.08, pc.b * 0.72), isPink * 0.58);
          // Warm ivory paper tint on bright whites (wool, walls, snow)
          float isWhite = smoothstep(0.60, 0.88, min(pc.r, min(pc.g, pc.b)));
          pc = mix(pc, pc * vec3(1.01, 0.98, 0.91), isWhite * 0.65);

          // World-space watercolor wash + cold-pressed cardstock fiber grain
          float wash = ppNoise(vPWorldPos * 1.35) * 0.60 + ppNoise(vPWorldPos * 3.4 + 5.1) * 0.40;
          float tooth = ppNoise(vPWorldPos * 10.5);
          // Hand-painted gouache brushstroke mottling on cherry blossoms & foliage
          float mottleAmp = mix(0.18, 0.34, clamp(isPink + isGreen, 0.0, 1.0));
          pc *= (1.0 - mottleAmp * 0.5) + wash * mottleAmp;
          // Warm cream petal dabs + deeper coral accents on cherry blossom canopies
          if (isPink > 0.2) {
            float dab = ppNoise(vPWorldPos * 4.8 + 11.3);
            pc = mix(pc, vec3(0.95, 0.84, 0.72), smoothstep(0.66, 0.88, dab) * isPink * 0.52);
            pc = mix(pc, vec3(0.58, 0.22, 0.18), (1.0 - smoothstep(0.14, 0.34, dab)) * isPink * 0.42);
          }
          // Painterly leaf flecks on green trees & bushes
          if (isGreen > 0.2) {
            float fleck = ppNoise(vPWorldPos * 5.4 + 3.7);
            pc *= 0.88 + fleck * 0.26;
          }
          pc *= 0.935 + tooth * 0.13;

          diffuseColor.rgb = mix(diffuseColor.rgb, pc, uPaper);
        }
      `)
      .replace('#include <roughnessmap_fragment>', `
        #include <roughnessmap_fragment>
        roughnessFactor = mix(roughnessFactor, 1.0, uPaper);
      `)
      .replace('#include <metalnessmap_fragment>', `
        #include <metalnessmap_fragment>
        metalnessFactor = mix(metalnessFactor, 0.0, uPaper);
      `)
      .replace('#include <opaque_fragment>', `
        if (uPaper > 0.01) {
          // Soft cool-slate shadow bounce + delicate grazing warm cream cardstock edge catchlight
          float nv = abs(dot(normalize(normal), normalize(vViewPosition)));
          float rim = pow(1.0 - clamp(nv, 0.0, 1.0), 3.2);
          outgoingLight += diffuseColor.rgb * vec3(0.055, 0.062, 0.085) * uPaper;
          outgoingLight += vec3(0.96, 0.91, 0.78) * rim * (0.045 + 0.06 * smoothstep(0.05, 0.5, dot(diffuseColor.rgb, vec3(0.3, 0.6, 0.1)))) * uPaper;
        }
        #include <opaque_fragment>
      `);
  };
  m.needsUpdate = true;
}

function patchPapercraftSubtree(root) {
  if (!root) return;
  root.traverse((o) => {
    const m = o.material;
    if (!m) return;
    for (const mat of (Array.isArray(m) ? m : [m])) patchMaterialForPapercraft(mat);
  });
}

function setPapercraftShading(on) {
  try {
    paperMatUniforms.uPaper.value = on ? 1 : 0;
    // Swap planet terrain between original faceted origami and smooth watercolor cardstock
    if (planetMesh) {
      if (on) {
        const pa = getPlanetPaperAssets();
        if (planetMesh.geometry !== pa.geo) planetMesh.geometry = pa.geo;
        if (planetMesh.material !== pa.mat) planetMesh.material = pa.mat;
      } else if (planetMesh.userData._origGeo && planetMesh.userData._origMat) {
        if (planetMesh.geometry !== planetMesh.userData._origGeo) planetMesh.geometry = planetMesh.userData._origGeo;
        if (planetMesh.material !== planetMesh.userData._origMat) planetMesh.material = planetMesh.userData._origMat;
      }
    }
    // Soften fog-of-war shroud tint in Papercraft mode so unexplored ground reads as cozy twilight paper
    if (fogShroud?.material?.uniforms?.uColor) {
      fogShroud.material.uniforms.uColor.value.setHex(on ? 0x162230 : 0x090c0f);
    }
    scene.traverse((o) => {
      const m = o.material;
      if (!m) return;
      for (const mat of (Array.isArray(m) ? m : [m])) {
        if (!mat) continue;
        if (mat.userData?.isPaperCloud) {
          if (mat.userData.__origCloudCol === undefined) mat.userData.__origCloudCol = mat.color.getHex();
          mat.color.setHex(on ? 0xfaf4e4 : mat.userData.__origCloudCol);
          mat.roughness = on ? 1.0 : 0.94;
          mat.opacity = on ? 0.96 : 0.9;
          continue;
        }
        if (on && mat.isMeshStandardMaterial) patchMaterialForPapercraft(mat);
      }
    });
  } catch { /* headless */ }
}

const _paperHidden = [];
let _paperScanAt = -99;
function renderPaperGBuffer() {
  if (!papercraftCam || !planetMesh) return;
  const now = clock.elapsedTime;
  if (now - _paperScanAt > 2.5) {
    _paperScanAt = now;
    patchPapercraftSubtree(scene);
  }
  _paperHidden.length = 0;
  scene.traverse((o) => {
    if (!o.visible || o === planetMesh) return;
    if (o.isPoints || o.isSprite || o.isLine || o.userData?.noPaperOutline) {
      o.visible = false;
      _paperHidden.push(o);
      return;
    }
    if (o.isMesh && o.material) {
      const m = Array.isArray(o.material) ? o.material[0] : o.material;
      if (m && (m.transparent || m.depthWrite === false || m.userData?.noPaperOutline || m.userData?.isPaperCloud)) {
        o.visible = false;
        _paperHidden.push(o);
      }
    }
  });

  const prevTarget = renderer.getRenderTarget();
  const prevBg = scene.background;
  const prevOverride = scene.overrideMaterial;
  const prevAutoClear = renderer.autoClear;
  const prevShadow = renderer.shadowMap.enabled;
  const prevClearCol = renderer.getClearColor(_mixCol).clone();
  const prevClearAlpha = renderer.getClearAlpha();
  const prevLayerMask = camera.layers.mask;
  const prevPlanetVis = planetMesh.visible;
  try {
    scene.background = null;
    renderer.shadowMap.enabled = false;
    renderer.setRenderTarget(paperGTarget);
    renderer.setClearColor(0x000000, 0);
    renderer.autoClear = false;
    renderer.clear(true, true, false);

    // Draw 1: smooth terrain only (layer 2) -> writes depth + tag 0.5
    planetMesh.visible = true;
    camera.layers.set(2);
    scene.overrideMaterial = paperTerrainGMat;
    renderer.render(scene, camera);

    // Draw 2: solid 3D props (layer 0, terrain hidden) -> writes tag 1.0 occluded by terrain depth
    planetMesh.visible = false;
    camera.layers.set(0);
    scene.overrideMaterial = paperPropGMat;
    renderer.render(scene, camera);
  } finally {
    planetMesh.visible = prevPlanetVis;
    camera.layers.mask = prevLayerMask;
    scene.overrideMaterial = prevOverride;
    scene.background = prevBg;
    renderer.autoClear = prevAutoClear;
    renderer.shadowMap.enabled = prevShadow;
    renderer.setClearColor(prevClearCol, prevClearAlpha);
    renderer.setRenderTarget(prevTarget);
    for (let i = 0; i < _paperHidden.length; i++) _paperHidden[i].visible = true;
    _paperHidden.length = 0;
  }
}

function renderSceneFrame() {
  if (papercraftCam) renderPaperGBuffer();
  composer.render();
}

// papercraftCam declared near the shader pass above
function applyArtStyle() {
  const paper = settings.artStyle === 'papercraft';
  papercraftCam = paper ? 1 : 0;
  try {
    paperPass.enabled = paper;
    paperPass.uniforms.uAmount.value = paper ? 1 : 0;
  } catch { /* headless */ }
  setPapercraftShading(paper);
  try { updateSky(); } catch { /* early boot */ }
}
function camFactor() { return settings.cam === 'slow' ? 0.5 : (settings.cam === 'fast' ? 2 : 1); }
function applyFollowZoom() {
  const base = Number(settings.cameraDistance) || 0.5;
  followZoom = base * followZoomScale;
}
// ---------- save slots (3) ----------
const SLOT_COUNT = 3;
const LEGACY_KEY = 'little-planet-save-v1';
const slotKey = (i) => `little-planet-slot-${i}-v1`;
let activeSlot = 0;
let playtime = 0;
function migrateLegacySave() {
  try {
    if (!localStorage.getItem(LEGACY_KEY)) return;
    for (let i = 0; i < SLOT_COUNT; i++) if (localStorage.getItem(slotKey(i))) return; // slots already in use
    localStorage.setItem(slotKey(0), localStorage.getItem(LEGACY_KEY));
    localStorage.removeItem(LEGACY_KEY);
    setTimeout(() => toast('📦 Old save moved to Slot 1.'), 3000);
  } catch { /* private mode */ }
}
function readSlot(i) {
  try {
    const raw = localStorage.getItem(slotKey(i));
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}
function anySaves() { for (let i = 0; i < SLOT_COUNT; i++) if (readSlot(i)) return true; return false; }
const SAVE_KEY = slotKey(0); // legacy alias (unused by new code)
// Glowing remedy herbs grow on bushes: pick (E), keep in the pack, press R.
function makeHerbBush() {
  const g = new THREE.Group();
  g.add(mesh(new THREE.IcosahedronGeometry(0.7, 1), mat(0x2f7e5f), 0, 0.5, 0));
  const glow = new THREE.Group();
  const gm = new THREE.MeshStandardMaterial({ color: 0x50ffaa, emissive: 0x1a8a5a, emissiveIntensity: 0.8, flatShading: true });
  for (let k = 0; k < 6; k++)
    glow.add(mesh(new THREE.SphereGeometry(0.13, 6, 5), gm, rand(-0.5, 0.5), rand(0.3, 0.95), rand(-0.5, 0.5), false));
  g.add(glow);
  tickers.push((t) => { gm.emissiveIntensity = 0.6 + Math.sin(t * 2.5) * 0.3; });
  return { g, glow };
}
function plantHerbBush(la, lon, parent) {
  const { g: bush, glow } = makeHerbBush();
  const b = latLonToVec3(la, lon, 0);
  orientOnSphere(bush, latLonToVec3(la, lon, heightFor(b.normalize()) + 0.05), rand(Math.PI * 2));
  parent.add(bush);
  addNode({
    type: 'remedy', item: 'remedy', name: 'Remedy Herbs', verb: 'Gather', icon: '🌿', color: 0x50ffaa, chime: 700,
    lat: la, lon, kind: 'REMEDY', tool: null, stock: 2, respawn: 75,
    onDeplete: () => (glow.visible = false), onRegrow: () => (glow.visible = true),
  });
}
const CHECKPOINTS = [
  { id: 'clover', lat: 4.5, lon: 52.5, name: 'Clover Fields' },
  { id: 'fernwood', lat: 14, lon: 156, name: 'Fernwood Camp' },
  { id: 'oasis', lat: 8, lon: 106, name: 'Sunstone Oasis' },
  { id: 'cove', lat: 13, lon: 277, name: 'Shell Cove' },
  { id: 'reef', lat: -1, lon: 224, name: 'Tideglass Reef' },
  { id: 'ember', lat: 5, lon: 323, name: 'Ember Heights' },
  { id: 'north', lat: 58, lon: 136, name: 'Northlight' },
];
function buildCheckpoints() {
  for (const c of CHECKPOINTS) {
    const g = new THREE.Group();
    // cairn: stacked stones
    g.add(mesh(new THREE.CylinderGeometry(0.7, 0.9, 0.5, 7), mat(0x8fa3b8), 0, 0.25, 0));
    g.add(mesh(new THREE.CylinderGeometry(0.5, 0.65, 0.45, 7), mat(0x9fb4c8), 0, 0.7, 0));
    g.add(mesh(new THREE.CylinderGeometry(0.3, 0.45, 0.4, 6), mat(0xb9c9d8), 0, 1.1, 0));
    const base = latLonToVec3(c.lat, c.lon, 0);
    orientOnSphere(g, latLonToVec3(c.lat, c.lon, heightFor(base.normalize()) + 0.05), rand(Math.PI * 2));
    scene.add(g);
  }
}
buildCheckpoints();
// Remedy herb bushes: two on the ice near the bears, two in kinder climates.
{
  const herbParent = new THREE.Group();
  scene.add(herbParent);
  plantHerbBush(59, 128, herbParent);
  plantHerbBush(61, 145, herbParent);
  plantHerbBush(15, 164, herbParent);
  plantHerbBush(6, 44, herbParent);
}
function snapshot() {
  const progression = saveProgression();
  return {
    v: 2, at: Date.now(),
    pos: playerPos.toArray(), facing: facing.toArray(), heading: moveDirSmooth.toArray(),
    inv: { ...inv }, meters: { ...meters },
    tools: { ...tools },
    hasAxe,
    life: saveLife(),
    // v2 top-level systems (also mirrored inside life.progression for v1 compatibility)
    research: progression.research,
    weapons: { loadout: progression.loadout, ammo: progression.ammo, mag: progression.mag, condition: progression.condition, unlocked: progression.unlockedWeapons },
    weather: progression.weather,
    threats: progression.threats,
    hero: { gearSet: Life.chapter || 0, ageLook: 'auto', scars: [...(Life.scars || [])] },
    npcs: NPCS.map((n) => ({ id: n.id, counts: n.trades.map((t) => t.count), met: n.met, lineIdx: n.lineIdx })),
    wonders: wonders.map((w) => ({ id: w.id, done: w.done, stage: w.stage || 0 })),
    bridges: bridges.map((b) => b.fixed),
    bears: bears.map((b) => ({ hp: b.hp, dead: b.dead, pos: b.pos.toArray() })),
    fishStage,
    fishSource,
    fog: fogSnapshot(),
    boat: { pos: (inBoat ? boatN : skiffParkN).toArray(), heading: (inBoat ? boatHeading : skiffParkHeading).toArray(), inBoat, fishSource, craft: inBoat ? craftMode : 'skiff' },
    quest: questSnapshot(),
    meta: {
      at: Date.now(), day: Life.day, season: SEASONS[seasonNow()], gen: Life.gen,
      house: Home.house, playtime: Math.floor(playtime),
    },
  };
}
// v1 saves stored progression inside life.progression; lift it to the v2 slots.
function migrateSave(s) {
  if (!s) return s;
  if (!s.v || s.v < 2) {
    const p = s.life?.progression || {};
    s.v = 2;
    s.research = s.research || p.research || null;
    s.weapons = s.weapons || {
      loadout: p.loadout || null, ammo: p.ammo || null, mag: p.mag || null, condition: p.condition || null, unlocked: p.unlockedWeapons || null,
    };
    s.weather = s.weather || p.weather || null;
    s.threats = s.threats || p.threats || null;
    s.hero = s.hero || { gearSet: s.life?.chapter ?? 0, ageLook: 'auto', scars: s.life?.scars || [] };
  }
  return s;
}
// Silent save of the active slot. `force` ignores the autosave setting.
function saveCheckpoint(force) {
  if (!force && !settings.autosave) return; // autosave off: menu saves only
  try { localStorage.setItem(slotKey(activeSlot), JSON.stringify(snapshot())); } catch { /* private mode */ }
}
function loadSave() {
  try {
    const raw = localStorage.getItem(slotKey(activeSlot));
    return raw ? migrateSave(JSON.parse(raw)) : null;
  } catch { return null; }
}
function applySave(s, respawn) {
  if (!s) return false;
  s = migrateSave(s);
  // v2 top-level systems win; fall back to the v1 life.progression block
  if (s.life && (s.research || s.weapons || s.weather || s.threats)) {
    if (!s.life.progression) s.life.progression = {};
    const p = s.life.progression;
    p.research = s.research || p.research;
    p.loadout = s.weapons?.loadout || p.loadout;
    p.ammo = s.weapons?.ammo || p.ammo;
    p.mag = s.weapons?.mag || p.mag;
    p.condition = s.weapons?.condition || p.condition;
    p.unlockedWeapons = s.weapons?.unlocked || p.unlockedWeapons;
    p.weather = s.weather || p.weather;
    p.threats = s.threats || p.threats;
    s.life.progression = p;
  }
  Object.assign(inv, s.inv);
  Object.assign(meters, s.meters);
  if (meters.hunger === undefined) meters.hunger = 100;
  if (meters.warmth === undefined) meters.warmth = 100;
  if (meters.morale === undefined) meters.morale = 80;
  for (const k of ['fish', 'meat', 'egg', 'milk', 'meal', 'fur', 'leather']) if (inv[k] === undefined) inv[k] = 0;
  if (s.life) restoreLife(s.life);
  if (s.tools) Object.assign(tools, s.tools);
  // Saves from before the forge quest carried an axe; keep it for them.
  hasAxe = s.hasAxe === undefined ? true : !!s.hasAxe;
  for (const sn of s.npcs || []) {
    const n = NPCS.find((x) => x.id === sn.id);
    if (!n) continue;
    (sn.counts || []).forEach((c, i) => { if (n.trades[i]) n.trades[i].count = c; });
    n.met = !!sn.met;
    n.lineIdx = sn.lineIdx || 0;
  }
  if (respawn) {
    meters.health = Math.max(meters.health, 60);
    meters.hunger = Math.max(meters.hunger ?? 0, 40);
    meters.morale = Math.max(meters.morale ?? 0, 40);
  } // wake up patched, not pristine
  for (const sw of s.wonders || []) {
    const w = wonders.find((x) => x.id === sw.id);
    if (w) { w.done = sw.done; w.stage = sw.stage || 0; }
  }
  // re-apply wonder visuals so a restored save looks right
  if (byId('light').done) { reefLampM.emissiveIntensity = 2.4; reefBeamM.opacity = 0.4; reefLight.intensity = 40; }
  if (byId('aurora').done) aurora.target = 1;
  (s.bridges || []).forEach((f, i) => { if (f && bridges[i]) bridges[i].fixed = true; });
  (s.bears || []).forEach((sb, i) => {
    const b = bears[i];
    if (!b) return;
    b.hp = sb.hp; b.dead = !!sb.dead;
    if (Array.isArray(sb.pos)) b.pos.fromArray(sb.pos);
    if (b.dead && b.interact) b.interact.kind = '🏆 BEAR BESTED';
  });
  if (typeof s.fishStage === 'number') fishStage = s.fishStage;
  if (s.fishSource) fishSource = s.fishSource;
  if (s.meta && typeof s.meta.playtime === 'number') playtime = s.meta.playtime;
  if (Array.isArray(s.pos)) {
    playerPos.fromArray(s.pos);
    const n0 = playerPos.clone().normalize();
    playerPos.copy(n0).multiplyScalar(R + heightFor(n0) + 0.1);
  }
  if (typeof fogRestoreFromSave === 'function') fogRestoreFromSave(s.fog, respawn);
  if (Array.isArray(s.facing)) facing.fromArray(s.facing);
  if (Array.isArray(s.heading)) moveDirSmooth.fromArray(s.heading);
  restoreBoatState(s.boat || null);
  questLoad(s.quest);
  renderCollection(); renderJournal(); renderStats();
  if (started) questResume();
  return true;
}
// ---------- input state (declared early: boot/startGame touch orbitYaw) ----------
let dragging = false, px = 0, py = 0, orbitYaw = 0, orbitPitch = 0;
let downX = 0, downY = 0, downT = 0, downOnCanvas = false;
let moveTargetN = null; // click-to-move destination (surface normal)

// ---------- Pocket-RPG engine: click/E-once auto-act, dash, levels, telegraphs ----------
// One click (or one E press) locks a target; the hero walks over and performs the
// whole job automatically: chop → fell → split → loot, or pursue → auto-swing.
let activeTask = null; // { interact, timer, kind }
let dashT = 0, dashCd = 0, dashIFrames = 0;
let dashDir = new THREE.Vector3(1, 0, 0);
let critBuff = 0; // next N auto-swings crit after a Clean Dodge
const RPG_WEAPONS = [
  { name: 'Rusty Hatchet', chop: 1, dmg: 1, swing: 0.62 },
  { name: 'Iron Broadaxe', chop: 1.4, dmg: 1.35, swing: 0.55 },
  { name: 'Sunstone Greataxe', chop: 1.8, dmg: 1.7, swing: 0.48 },
  { name: 'Starforged Blade', chop: 2.2, dmg: 2.1, swing: 0.4 },
];
const RPG = { level: 1, xp: 0, xpNext: 35, weapon: 0, perkChop: 1, perkRun: 1, perkTame: 1 };
window.__rpgChopMult = 1;
window.__rpgDmgMult = 1;
window.__rpgSwing = 0.62;
function rpgWeaponDef() { return RPG_WEAPONS[Math.min(RPG.weapon, RPG_WEAPONS.length - 1)]; }
function rpgRefreshMults() {
  const w = rpgWeaponDef();
  window.__rpgChopMult = w.chop * (RPG.perkChop || 1);
  window.__rpgDmgMult = w.dmg;
  window.__rpgSwing = w.swing * (typeof hasTech === 'function' && hasTech('holster') ? 0.92 : 1);
}
rpgRefreshMults();
function spawnPopup(worldPos, text, color = '#ffe596', big = false) {
  try {
    const box = document.getElementById('popups');
    if (!box || !worldPos || !worldPos.clone) return;
    const v = worldPos.clone().project(camera);
    if (v.z > 1) return;
    const el = document.createElement('div');
    el.className = 'rpg-popup';
    el.textContent = text;
    el.style.color = color;
    if (big) el.style.fontSize = '19px';
    el.style.left = `${((v.x * 0.5 + 0.5) * innerWidth + (Math.random() * 36 - 18)) | 0}px`;
    el.style.top = `${((-v.y * 0.5 + 0.5) * innerHeight - 30) | 0}px`;
    box.appendChild(el);
    setTimeout(() => el.remove(), 1150);
    while (box.children.length > 24) box.firstChild.remove();
  } catch { /* headless */ }
}
onPopup = (pos, text, color) => spawnPopup(pos, text, color || '#ffe596');
const RPG_PERKS = [
  { id: 'chop', name: "Lumberjack's Rhythm", desc: '+30% work speed', apply: () => { RPG.perkChop = (RPG.perkChop || 1) * 1.3; } },
  { id: 'run', name: 'Fleetfoot', desc: '+12% move speed, faster dash', apply: () => { RPG.perkRun = (RPG.perkRun || 1) * 1.12; } },
  { id: 'tame', name: 'Beast Friend', desc: 'dog + battles, +25 max HP', apply: () => { RPG.perkTame = (RPG.perkTame || 1) + 1; meters.health = Math.min(150, meters.health + 25); } },
];
onGainXp = (amount, pos) => {
  if (!amount || playerDead) return;
  RPG.xp += amount;
  if (pos) spawnPopup(pos, `+${Math.round(amount)} XP`, '#9df0a8');
  let leveled = false;
  while (RPG.xp >= RPG.xpNext && RPG.level < 20) {
    RPG.xp -= RPG.xpNext;
    RPG.level++;
    threatLevel = RPG.level;
    RPG.xpNext = Math.round(35 + (RPG.level - 1) * 28);
    leveled = true;
    const perk = RPG_PERKS[(RPG.level - 2) % RPG_PERKS.length];
    try { perk.apply(); } catch { /* noop */ }
    rpgRefreshMults();
    meters.health = Math.min(150, meters.health + 40);
    meters.energy = Math.min(100, meters.energy + 40);
    burst(player.position.clone(), 0xffd97a, 30, 3);
    chime(880); setTimeout(() => chime(1170), 150);
    toast(`⭐ Level ${RPG.level}! Perk: ${perk.name} (${perk.desc}) — the wilds grow bolder.`);
    if (player.position) spawnPopup(player.position.clone(), `LEVEL ${RPG.level}!`, '#ffd97a', true);
    try { renderStats(); } catch { /* noop */ }
    try { saveCheckpoint(); } catch { /* noop */ }
  }
  if (!leveled) { try { renderStats(); } catch { /* noop */ } }
};
// glowing target ring under the locked RPG target
const targetRing = new THREE.Mesh(
  new THREE.RingGeometry(1.15, 1.5, 40).rotateX(-Math.PI / 2),
  new THREE.MeshBasicMaterial({ color: 0x7dff9a, transparent: true, opacity: 0.85, depthWrite: false, side: THREE.DoubleSide })
);
targetRing.visible = false;
scene.add(targetRing);
function taskColor(kind) {
  if (kind === 'BEAR' || kind === 'WOLF' || (kind || '').includes('BEAR') || (kind || '').includes('WOLF') || (kind || '').includes('APEX')) return 0xff6b6b;
  if ((kind || '').includes('WONDER') || (kind || '').includes('HOMESTEAD') || (kind || '').includes('BUILD')) return 0xffd97a;
  return 0x7dff9a;
}
function setAutoTask(it) {
  if (!it || playerDead) return false;
  if (activeTask && activeTask.interact === it) { clearAutoTask(); return true; } // toggle off
  activeTask = { interact: it, timer: 0.35, kind: it.kind || '' };
  moveTargetN = it.pos.clone().normalize();
  try {
    targetRing.visible = true;
    targetRing.material.color.setHex(taskColor(it.kind));
    const n = it.pos.clone().normalize();
    targetRing.position.copy(n).multiplyScalar(R + heightFor(n) + 0.25);
    targetRing.lookAt(0, 0, 0);
    targetRing.rotateX(Math.PI / 2);
  } catch { /* noop */ }
  return true;
}
function clearAutoTask() {
  activeTask = null;
  try { targetRing.visible = false; } catch { /* noop */ }
}
function taskIsCombat(it) {
  if (!it) return false;
  if (it.bear || it.wolf || it.robber || it.prey || it.ambient) return true;
  const k = (it.kind || '');
  return k.includes('BEAR') || k.includes('WOLF') || k.includes('ROBBER') || k.includes('DEER') || k.includes('HARE');
}
function taskIsGather(it) { return !!(it && it.node); }
function taskIsBuild(it) { return !!(it && it.buildSite); }
function taskIsWonder(it) { return !!(it && it.id && ['flame', 'harvest', 'oasis', 'bell', 'light', 'scan', 'aurora', 'plant'].includes(it.id)); }
// per-frame auto-action driver (called from updatePlayer when in range)
function updateAutoTask(dt) {
  if (!activeTask || playerDead || inBoat) return;
  const it = activeTask.interact;
  // target went away: node fully cleared + regrowing, bear dead + looted, etc.
  if (!it || !interactables.includes(it)) { clearAutoTask(); return; }
  if (it.node && it.node.depleted && !(it.node.fallRoot && it.node.trunkStock > 0)) {
    // let regrow nodes release the hero; trunk-splitting keeps going
    if (it.node.respawnT > 0) { clearAutoTask(); return; }
  }
  if ((it.bear && it.bear.dead) || (it.wolf && it.wolf.hp <= 0)) { clearAutoTask(); return; }
  if (taskIsWonder(it) && byId(it.id)?.done && it.id !== 'plant') { clearAutoTask(); return; }
  const d = player.position.distanceTo(it.pos);
  const reach = (it.radius || 3.6) + 0.6;
  const rw = activeRanged();
  const rangedReady = !!rw && ammoCount(rw) > 0;
  // stop at a working distance, not at the outer interact radius
  const stopD = it.node ? 1.7 : (taskIsCombat(it) ? (rangedReady ? Math.min(11, rw.range * 0.72) : 3.4) : Math.min(reach, 2.5));
  if (d > stopD) {
    // walk into range
    moveTargetN = it.pos.clone().normalize();
    try {
      const n = it.pos.clone().normalize();
      targetRing.position.copy(n).multiplyScalar(R + heightFor(n) + 0.25);
    } catch { /* noop */ }
    return;
  }
  // in range: face the target and work it on cooldown
  try {
    const n = playerPos.clone().normalize();
    const want = it.pos.clone().sub(player.position).addScaledVector(n, -it.pos.clone().sub(player.position).dot(n));
    if (want.lengthSq() > 1e-6) {
      facing.lerp(want.normalize(), 1 - Math.exp(-10 * dt)).normalize();
      moveDirSmooth.lerp(facing, 1 - Math.exp(-8 * dt));
    }
  } catch { /* noop */ }
  moveTargetN = null;
  activeTask.timer -= dt;
  if (activeTask.timer > 0) return;
  if (taskIsCombat(it)) {
    activeTask.timer = Math.max(0.3, rangedReady ? rw.rate : window.__rpgSwing || 0.55);
    const target = it.bear || it.wolf || it.robber || it.prey || it.ambient;
    if (rangedReady && d <= rw.range && fireAt(target)) return;
    if (it.bear) attackBear(it.bear);
    else if (it.wolf) attackWolf(it.wolf);
    else if (it.robber) attackRobber(it.robber);
    else if (it.prey) attackPrey(it.prey);
    else if (it.ambient) huntAmbient(it.ambient);
  } else if (taskIsGather(it)) {
    // one full swung chop per cycle; the hit lands on the contact frame
    activeTask.timer = CHOP_DUR + 0.08;
    if (chopT <= 0) swingChop(it.node);
  } else if (taskIsBuild(it)) {
    // hammer the rising frame on the same contact beat as a chop
    activeTask.timer = CHOP_DUR + 0.08;
    if (chopT <= 0) {
      const b = it.buildSite;
      startChop(null, 'build');
      chopImpactFx = () => { if (activeBuild === b) buildImpact(b); };
    }
  } else if (taskIsWonder(it)) {
    activeTask.timer = 1.0;
    (it.onUse || onUse)(it);
  } else {
    // talk / cook / plot / build / board: single interaction, then release
    try { (it.onUse || onUse)(it); } catch { /* noop */ }
    clearAutoTask();
  }
}
function tryDash() {
  if (playerDead || inBoat || dashCd > 0 || meters.energy < 6) return false;
  const n = playerPos.clone().normalize();
  const dir = facing.clone().addScaledVector(n, -facing.dot(n));
  if (dir.lengthSq() < 1e-6) return false;
  dir.normalize();
  dashDir.copy(dir);
  dashT = 0.2; dashCd = 1.1 / (RPG.perkRun || 1); dashIFrames = 0.32;
  meters.energy = Math.max(0, meters.energy - 6);
  burst(player.position.clone(), 0xffffff, 8, 1.4);
  chime(900);
  return true;
}

// ==================== SIMULATION MODE (autopilot explorer) ====================
// The explorer plays itself: it reads the active trail quest, gathers what the
// step needs, builds at the homestead, trades, researches, fishes, sleeps and
// claims rewards — then keeps going. Any WASD key or canvas click hands control
// straight back to the player.
const Simulation = { on: false, speed: 1, plan: 'Idle', thinkT: 0, saveT: 30, stuckT: 0, stuckPos: null, fishCd: 0, simFromTitle: false, stallT: 0, stallCount: 0, stallPos: null, blacklist: {} };
function simPlan(text) {
  if (!text || Simulation.plan === text) return;
  Simulation.plan = text;
  const el = document.getElementById('sim-plan');
  if (el) el.textContent = text;
}
function simRefreshHud() {
  const chip = document.getElementById('sim-status');
  if (chip) chip.classList.toggle('hidden', !Simulation.on);
  for (const b of document.querySelectorAll('[data-sim-speed]')) {
    b.classList.toggle('on', Simulation.on && Number(b.dataset.simSpeed) === Simulation.speed);
  }
  const pb = document.getElementById('btn-simulation-pause');
  if (pb) pb.textContent = Simulation.on ? 'Stop Simulation ⏹️' : 'Simulation Mode 🤖';
}
function setSimulation(on, speed) {
  if (on) {
    if (!started) { toast('🤖 Simulation needs a loaded game first.'); return false; }
    if (speed) Simulation.speed = Math.max(1, Math.min(4, Number(speed) || 1));
    Simulation.on = true;
    Simulation.thinkT = 0;
    try { closeTrade(); closeBuild(); closeWorkshop(); closeAlmanac(); closeLoadout(); closeBounty(); toggleJournal(false); } catch { /* noop */ }
    try { if (placement) cancelPlacement(true); } catch { /* noop */ }
    document.getElementById('pause-overlay')?.classList.add('hidden');
    paused = false;
    simPlan('Taking stock…');
    simRefreshHud();
    toast('🤖 Simulation mode — the explorer plays itself. WASD or click to take control.');
    chime(760);
    return true;
  }
  return stopSimulation();
}
function stopSimulation(reason) {
  if (!Simulation.on) return false;
  Simulation.on = false;
  try { clearAutoTask(); } catch { /* noop */ }
  try { if (placement) cancelPlacement(true); } catch { /* noop */ }
  simRefreshHud();
  if (reason !== 'silent') toast('🤖 Simulation stopped — you have control.');
  chime(420);
  return true;
}
function simLabelOf(it) {
  try { return typeof it.label === 'function' ? it.label() : (it.label || it.kind || 'something'); } catch { return it.kind || 'something'; }
}
function simNearest(pred) {
  let best = null, bd = Infinity;
  for (const it of interactables) {
    if (!it || !it.pos || !pred(it)) continue;
    if (it.id && Simulation.blacklist[it.id] > performance.now()) continue;
    if (it.bear && it.bear.dead) continue;
    if (it.wolf && it.wolf.hp <= 0) continue;
    const d = player.position.distanceTo(it.pos);
    if (d < bd) { bd = d; best = it; }
  }
  return best ? { it: best, d: bd } : null;
}
function simWalkTo(it, label) {
  if (!it || !it.pos) return false;
  if (activeTask?.interact !== it) setAutoTask(it);
  simPlan(label || `Heading to ${simLabelOf(it)}`);
  return player.position.distanceTo(it.pos) <= (((it.radius || 3.6) + 1.3));
}
function simUseNow(it, label) {
  if (!it) return false;
  const reach = (it.radius || 3.6) + 1.3;
  if (player.position.distanceTo(it.pos) > reach) { simWalkTo(it, label); return true; }
  try { (it.onUse || onUse)(it); } catch { /* noop */ }
  simPlan(label || simLabelOf(it));
  return true;
}
function simGatherItem(item, label) {
  if (item === 'wood' && !hasAxe) return false;
  if (item === 'stone' && !hasTech('hand-tools')) {
    const t = TECH.find((x) => x.id === 'hand-tools');
    if (t && techAvailable(t).ok) { startResearch('hand-tools'); simPlan('Researching Hand Tools…'); return true; }
    if (t) {
      // bench busy (or insight short): don't just stand here — let the caller
      // fall back to other useful work while the research finishes
      simPlan(`Hand Tools: ${techAvailable(t).why}`);
      return false;
    }
  }
  const found = simNearest((it) => {
    if (!it.node || it.node.item !== item) return false;
    return !it.node.depleted || (it.node.fallRoot && it.node.trunkStock > 0);
  });
  if (!found) { simPlan(`Looking for ${item}…`); return false; }
  simWalkTo(found.it, label || `Gathering ${item}…`);
  return true;
}
function simBuild(id, label) {
  const b = BUILD_DEFS.find((x) => x.id === id);
  if (!b) return false;
  if (activeBuild || Home.build) { simPlan('Finishing the current structure…'); return true; }
  const aff = buildAfford(b);
  if (!aff.ok) {
    const miss = Object.entries(b.cost).find(([k, n]) => (inv[k] || 0) < n);
    if (miss && miss[0] === 'gold') { simPlan(`${label || b.name} — earning gold…`); return simIncomeStep(); }
    if (miss) {
      simPlan(`${label || b.name} — gathering ${miss[0]}…`);
      if (simGatherItem(miss[0])) return true;
      return simGenericStep() || true; // e.g. bench busy: go do something useful meanwhile
    }
    simPlan(`${b.name}: ${aff.why}`);
    return true;
  }
  openBuild();
  const ok = doBuild(b);
  if (placement) {
    const base = SITE_DEFAULTS[placement.key] || { lat: HOME.lat, lon: HOME.lon };
    const offs = [[0, 0], [1.6, 0], [-1.6, 0], [0, 1.6], [0, -1.6], [2.6, 2], [-2.6, -1.6]];
    let placed = false;
    for (const [dla, dlo] of offs) {
      if (placeSiteAt(base.lat + dla, base.lon + dlo)) { placed = true; break; }
      if (!placement) break;
    }
    if (placement) cancelPlacement(true);
    try { closeBuild(); } catch { /* noop */ }
    simPlan(placed ? `${b.name} under way…` : `${b.name} site chosen…`);
    return true;
  }
  try { closeBuild(); } catch { /* noop */ }
  simPlan(ok ? `${b.name} done.` : `${label || b.name}…`);
  return true;
}
function simTrade(npcId, tradeId, label) {
  const n = NPCS.find((x) => x.id === npcId);
  const t = n?.trades?.find((x) => x.id === tradeId);
  if (!n || !t) return false;
  const aff = tradeAfford(n, t);
  if (!aff.ok) { simPlan(`${t.blurb} — ${aff.why}`); return true; }
  const d = player.position.distanceTo(n.mesh.position);
  if (d > 6) {
    clearAutoTask();
    moveTargetN = n.mesh.position.clone().normalize();
    simPlan(label || `Heading to ${n.name}…`);
    return true;
  }
  clearAutoTask();
  openTrade(n);
  doTrade(n, t);
  try { closeTrade(); } catch { /* noop */ }
  simPlan(label || `Trading with ${n.name}…`);
  return true;
}
function simClaimRewards() {
  for (const c of Life.dailyContracts || []) {
    if (!c.claimed && dailyProgress(c) >= c.need) { claimDaily(c); simPlan('Claiming a finished contract…'); return true; }
  }
  for (const b of BOUNTIES) {
    if (!BountyClaimed[b.id] && (b.get() || 0) >= b.target) { claimBounty(b.id); simPlan('Claiming a bounty…'); return true; }
  }
  for (const w of WANTED) {
    if (Threats.wanted?.[w.name] === 'captured') { claimWanted(w.name); simPlan('Delivering a captured outlaw…'); return true; }
  }
  return false;
}
function simResearchStep() {
  if (!Research.queue || !Research.queued) {
    const t = TECH.find((x) => !hasTech(x.id) && techAvailable(x).ok);
    if (t) { startResearch(t.id); simPlan(`Researching ${t.name}…`); return true; }
  }
  if (Research.queue) { simPlan(`Researching ${TECH.find((x) => x.id === Research.queue.id)?.name || '…'}…`); return false; }
  const next = TECH.find((x) => !hasTech(x.id) && x.req.every(hasTech));
  if (next) {
    for (const [k, need] of Object.entries(next.cost)) {
      if ((inv[k] || 0) < need) { simPlan(`${next.name} — gathering ${k}…`); return simGatherItem(k) || true; }
    }
    if (Research.insight < next.insight) { simPlan(`${next.name} — earning insight…`); return false; }
  }
  return false;
}
function simFishStep() {
  if (FishGame.active) { simPlan('Reeling in a rare catch…'); return true; }
  const found = simNearest((it) => it.id === 'fish' || String(it.id || '').startsWith('fishzone-'));
  if (!found) return false;
  if (fishStage === 1 && found.d < 7) {
    try { found.it.onUse(found.it); } catch { /* noop */ }
    simPlan('Reeling in…');
    return true;
  }
  simWalkTo(found.it, 'Heading out to fish…');
  return true;
}
function simIncomeStep() {
  if (simClaimRewards()) return true;
  const stall = BUILD_DEFS.find((x) => x.id === 'stall');
  if (stall && !Home.stall && buildAfford(stall).ok) return simBuild('stall', 'Raising a market stall');
  const cinder = NPCS.find((x) => x.id === 'cinder');
  if (cinder && player.position.distanceTo(cinder.mesh.position) < 8 && (inv.stone || 0) >= 2) {
    return simTrade('cinder', 'stone-gold', 'Trading stone for gold…');
  }
  if ((inv.stone || 0) < 4) { if (simGatherItem('stone', 'Mining stone to sell…')) return true; }
  if (cinder) {
    moveTargetN = cinder.mesh.position.clone().normalize();
    simPlan('Heading to Cinder to sell stone…');
    return true;
  }
  return true;
}
function simGenericStep() {
  if (simResearchStep()) return true;
  const barnIt = interactables.find((x) => x.id === 'home-barn');
  if (barnIt && Home.barn && animals.some((a) => !a.fed)) { simWalkTo(barnIt, 'Feeding the herd…'); return true; }
  const thirsty = interactables.find((x) => String(x.id || '').startsWith('plot') && Home.plots[Number(String(x.id).slice(4))]?.crop && !Home.plots[Number(String(x.id).slice(4))]?.water);
  if (thirsty) { simWalkTo(thirsty, 'Watering the crops…'); return true; }
  const foodTotal = (inv.food || 0) + (inv.fish || 0) + (inv.meat || 0) + (inv.meal || 0);
  if (foodTotal < 4) { if (simGatherItem('food', 'Foraging food…')) return true; }
  if ((inv.wood || 0) < 6) { if (simGatherItem('wood', 'Stocking wood…')) return true; }
  if ((inv.stone || 0) < 4) { if (simGatherItem('stone', 'Stocking stone…')) return true; }
  if (simFishStep()) return true;
  return false;
}
function simWonderStep(qid) {
  const it = interactables.find((x) => x.id === qid);
  if (!it) return false;
  simWalkTo(it, `Working on ${simLabelOf(it)}…`);
  return true;
}
function simPlotStep() {
  if (!Home.plots.some((p) => p.bought)) return simBuild('plot0', 'Tilling a field plot…');
  const it = interactables.find((x) => x.id === 'plot0');
  if (!it) return false;
  return simUseNow(it, 'Tending the field plot…');
}
function simQuestStep(step) {
  const id = step.id;
  switch (id) {
    case 'smith-fruit':
      if ((inv.food || 0) >= 5) return false;
      return simGatherItem('food', 'Gathering fruit for Cinder…') || simFishStep() || true;
    case 'smith-axe':
      if ((inv.food || 0) < 5) return simGatherItem('food', 'Gathering fruit for the axe…') || true;
      return simTrade('cinder', 'forge-axe', 'Trading fruit for a hand axe…');
    case 'camp-wood':
      return (inv.wood || 0) >= 3 ? false : (simGatherItem('wood', 'Gathering wood for camp…') || simGenericStep() || true);
    case 'camp-fire': return simBuild('campfire', 'Lighting the campfire');
    case 'camp-tent': return Home.tent || Home.house > 0 ? false : simBuild('tent', 'Pitching the tent');
    case 'night-sleep': {
      if (!shelterBuilt()) return simBuild('tent', 'Pitching a tent to sleep in');
      const bed = interactables.find((x) => x.id === 'home-bed');
      if (bed) { simWalkTo(bed, 'Heading to sleep…'); return true; }
      sleepUntilMorning();
      return true;
    }
    case 'night-meal': {
      if ((Life.stats.meals || 0) >= 1) return false;
      const prod = (inv.food || 0) + (inv.fish || 0) + (inv.meat || 0) + (inv.egg || 0) + (inv.milk || 0);
      if ((inv.meal || 0) > 0) { eatFood(); simPlan('Eating a hearty meal…'); return true; }
      if (Home.campfire && prod >= 2) {
        const fire = interactables.find((x) => x.id === 'home-fire');
        if (fire) { simWalkTo(fire, 'Cooking at the campfire…'); return true; }
        cookMeal();
        return true;
      }
      return simGatherItem('food', 'Finding food to cook…') || simFishStep() || true;
    }
    case 'roots-house':
      if (Home.house >= 2) return false;
      if (Home.house === 0) {
        if (!Home.tent) return simBuild('tent', 'Pitching a tent first');
        return simBuild('hut', 'Raising the mud hut');
      }
      return simBuild('house1', 'Building the farmhouse');
    case 'roots-well':
      if (!wellUnlocked()) { const bed = interactables.find((x) => x.id === 'home-bed'); if (bed) { simWalkTo(bed, 'Sleeping to unlock the well…'); return true; } return true; }
      return simBuild('well', 'Digging the stone well');
    case 'roots-harvest':
    case 'harvest-reach':
    case 'harvest-1':
    case 'harvest-2':
    case 'harvest-3':
      return simPlotStep();
    case 'flame-reach': case 'flame-1': case 'flame-2': case 'flame-3': return simWonderStep('flame');
    case 'oasis-reach': case 'oasis-1': case 'oasis-2': case 'oasis-3': return simWonderStep('oasis');
    case 'bell-reach': case 'bell-ring': return simWonderStep('bell');
    case 'light-reach': case 'light-lit': return simWonderStep('light');
    case 'scan-reach': case 'scan-done': return simWonderStep('scan');
    case 'aurora-reach': case 'aurora-done': return simWonderStep('aurora');
    case 'prosper-barn': return simBuild('barn1', 'Raising the barn');
    case 'prosper-hand':
      if (!Home.cabin) return simBuild('cabin', 'Building a worker cabin');
      if ((inv.gold || 0) < 5) return simIncomeStep();
      return simBuild('hire', 'Hiring a farmhand');
    case 'prosper-gold': case 'legacy-gold': return simIncomeStep();
    case 'family-marry': {
      if (Life.spouse) return false;
      const marina = NPCS.find((x) => x.id === 'marina');
      if (!marina) return false;
      if (!Life.ring) {
        if (Home.house < 2) return simBuild('house1', 'Building the farmhouse for the ring…');
        if ((inv.gold || 0) < 5 || (inv.stone || 0) < 2) return simIncomeStep();
        return simBuild('ring', 'Forging the sunstone ring');
      }
      const d = player.position.distanceTo(marina.mesh.position);
      if (d > 6) { moveTargetN = marina.mesh.position.clone().normalize(); simPlan('Heading to Marina…'); return true; }
      if ((marina.hearts || 0) >= 4) { proposeTo(marina); simPlan('Proposing to Marina…'); return true; }
      if ((inv.food || 0) < 1) return simGatherItem('food', 'Foraging a gift for Marina…') || true;
      if ((Life.lastGift[marina.id] ?? -1) === Life.day) {
        simPlan('Marina already has today’s gift — off to other work…');
        return simGenericStep() || true;
      }
      giveGift(marina);
      simPlan('Winning Marina’s heart…');
      return true;
    }
    case 'family-child': return simBuild('child', 'Welcoming a child');
    case 'legacy-house':
      if (Home.house >= 3) return false;
      if (Home.house < 2) return simBuild('house1', 'Building the farmhouse');
      return simBuild('house2', 'Building the big farmhouse + cellar');
    case 'legacy-teen': case 'legacy-storm':
      simPlan('Living the homestead life while time passes…');
      return simGenericStep() || true;
    case 'retire-done': {
      try {
        if (hearthRetireReady()) { retireToHeir(); simPlan('Passing the axe to the heir…'); return true; }
      } catch { /* noop */ }
      simPlan('Preparing the heirloom legacy…');
      return simGenericStep() || true;
    }
    default:
      return false;
  }
}
function simThink() {
  if (!started || paused) return;
  if (playerDead) { simPlan('Down… recovering at the last save.'); return; }
  if (sleeping) { simPlan('Sleeping until dawn…'); return; }
  try { if (placement) cancelPlacement(true); } catch { /* noop */ }
  if (activeBuild?.interact) { simWalkTo(activeBuild.interact, 'Building…'); return; }
  if (pendingTrait && pendingTrait.length) {
    try { chooseTrait(pendingTrait[0]); } catch { /* noop */ }
    simPlan('Choosing a life trait…');
    return;
  }
  try {
    if (!document.getElementById('chapter-card')?.classList.contains('hidden')) closeChapterCard();
    if (npcOpen) closeTrade();
    if (workshopOpen) closeWorkshop();
    if (almanacOpen) closeAlmanac();
    if (loadoutOpen) closeLoadout();
    if (buildOpen) closeBuild();
    if (bountyOpen) closeBounty();
  } catch { /* noop */ }
  if (inBoat) {
    simPlan('At sea — heading back to shore…');
    const land = nearestLand(boatN);
    if (land) leaveBoat();
    else moveTargetN = latLonToVec3(-17.6, 56, 0).normalize(); // sail for the dock shore
    return;
  }
  if (packSize() < packCap() && groundCrates.length) {
    const c = simNearest((it) => it.crate && it.crate.count > 0);
    if (c && c.d < 25) { simUseNow(c.it, 'Picking up a dropped crate…'); return; }
  }
  if (FishGame.active) { simPlan('Reeling in a rare catch…'); return; }
  if (meters.health < 50 && (inv.remedy || 0) > 0) { useRemedy(); simPlan('Treating wounds…'); return; }
  const hasFood = ['meal', 'meat', 'milk', 'food', 'fish', 'egg'].some((k) => (inv[k] || 0) > 0);
  if ((meters.hunger ?? 100) < 60) {
    if (hasFood) { eatFood(); simPlan('Eating…'); return; }
    if (simGatherItem('food', 'Foraging food…')) return;
  }
  if (isNight() && shelterBuilt()) {
    const bed = interactables.find((x) => x.id === 'home-bed');
    if (bed) { simWalkTo(bed, 'Sleeping until dawn…'); return; }
    sleepUntilMorning();
    return;
  }
  if (simClaimRewards()) return;
  if (shelterBuilt() && packSize() >= packCap() - 1) {
    const st = interactables.find((x) => x.id === 'home-storage');
    if (st) {
      if (player.position.distanceTo(st.pos) < 7) {
        const moved = depositAllItems(true);
        simPlan(moved > 0 ? 'Stashing bulk goods at shelter…' : 'Pack is full of travel goods…');
        if (moved > 0) return;
      } else { simWalkTo(st, 'Heading home to stash the pack…'); return; }
    }
  }
  const q = QUESTS[questIndex];
  const step = q?.subs.find((s) => !questSubDone(s));
  if (step && simQuestStep(step)) return;
  if (simGenericStep()) return;
  simPlan(q ? `Following: ${q.title}` : 'Exploring the little planet…');
}
function updateSimulation(dt) {
  if (!Simulation.on) return;
  // per-frame reflexes: rare-fish window and the gather sweet spot
  if (FishGame.active) {
    Simulation.fishCd -= dt;
    if (Simulation.fishCd <= 0 && FishGame.pos >= FishGame.sweetMin && FishGame.pos <= FishGame.sweetMax) {
      Simulation.fishCd = 0.12;
      fishGameTap();
    }
  }
  if (chopT > 0 && !gatherTapLock && chopT >= CHOP_IMPACT - 0.13 && chopT <= CHOP_IMPACT + 0.13) {
    try { tryGatherTiming(); } catch { /* noop */ }
  }
  // stall watchdog: if the hero barely moved for several seconds while the
  // plan expects progress, escalate — rethink, pathfind nudge, then blacklist
  // the offending target so the planner picks something else.
  if (!playerDead && !sleeping && !FishGame.active) {
    if (!Simulation.stallPos) Simulation.stallPos = player.position.clone();
    Simulation.stallT += dt;
    if (Simulation.stallT > 4) {
      const moved = player.position.distanceTo(Simulation.stallPos);
      const busy = ['Sleeping', 'Choosing a life trait', 'Reeling in', 'Treating wounds', 'Eating', 'Researching'].some((p) => Simulation.plan.startsWith(p));
      if (moved > 1.2 || busy) Simulation.stallCount = 0;
      else Simulation.stallCount++;
      Simulation.stallT = 0;
      Simulation.stallPos = player.position.clone();
      if (Simulation.stallCount === 2) {
        try { clearAutoTask(); } catch { /* noop */ }
        simPlan('Rethinking…');
      } else if (Simulation.stallCount === 3) {
        try {
          const tp = (activeTask?.interact?.pos || homeSpot(HOME.lat, HOME.lon, 0)).clone().normalize();
          playerPos = tp.clone().multiplyScalar(R + heightFor(tp) + 0.1);
          snapFollowCamera();
          simPlan('Finding the path…');
        } catch { /* noop */ }
      } else if (Simulation.stallCount >= 4) {
        const tid = activeTask?.interact?.id;
        if (tid) Simulation.blacklist[tid] = performance.now() + 30000;
        try { clearAutoTask(); } catch { /* noop */ }
        Simulation.stallCount = 0;
        simPlan('Trying a different approach…');
      }
    }
  } else {
    Simulation.stallT = 0;
    Simulation.stallCount = 0;
    if (Simulation.stallPos) Simulation.stallPos.copy(player.position);
  }
  Simulation.saveT -= dt;
  if (Simulation.saveT <= 0) { Simulation.saveT = 45; try { saveCheckpoint(); } catch { /* noop */ } }
  Simulation.thinkT -= dt;
  if (Simulation.thinkT <= 0) { Simulation.thinkT = 0.35; simThink(); }
}
tickers.push((t, dt) => updateSimulation(dt));
document.getElementById('sim-stop')?.addEventListener('click', (e) => { e.stopPropagation(); stopSimulation(); });
for (const b of document.querySelectorAll('[data-sim-speed]')) {
  b.addEventListener('pointerdown', (e) => e.stopPropagation());
  b.addEventListener('click', (e) => {
    e.stopPropagation();
    Simulation.speed = Math.max(1, Math.min(4, Number(b.dataset.simSpeed) || 1));
    simRefreshHud();
    toast(`🤖 Simulation speed ${Simulation.speed}×`);
  });
}
document.getElementById('btn-simulation-pause')?.addEventListener('click', () => {
  if (Simulation.on) { stopSimulation(); resumeGame(); }
  else { resumeGame(); setSimulation(true); }
});
document.getElementById('btn-simulation')?.addEventListener('click', () => {
  Simulation.simFromTitle = true;
  if (anySaves()) openSlots('load');
  else openSlots('new');
  toast('🤖 Simulation starts after you pick a save slot.');
});
addEventListener('keydown', (e) => {
  if (!Simulation.on) return;
  if (['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.code)) stopSimulation();
});
canvas.addEventListener('pointerdown', (e) => { if (Simulation.on) stopSimulation(); }, true);
// soft blob shadow + cream-gold origami foot ring to ground the hero
const heroShadow = new THREE.Mesh(
  new THREE.CircleGeometry(0.85, 16).rotateX(-Math.PI / 2),
  new THREE.MeshBasicMaterial({ color: 0x0d1f14, transparent: true, opacity: 0.3, depthWrite: false })
);
heroShadow.add(new THREE.Mesh(
  new THREE.RingGeometry(0.92, 1.03, 24).rotateX(-Math.PI / 2),
  new THREE.MeshBasicMaterial({ color: 0xf4e4b4, transparent: true, opacity: 0.72, depthWrite: false, side: THREE.DoubleSide })
));
scene.add(heroShadow);
function updateHeroGear() {
  try {
    const axe = player?.userData?.axe;
    if (axe) {
      const tier = Math.min(equippedMelee().tier, 3);
      axe.scale.setScalar(0.95 + tier * 0.06);
      axe.traverse((o) => {
        if (o.isMesh && o.material && o.material.metalness > 0.3) {
          o.material.emissive = o.material.emissive || new THREE.Color(0);
          o.material.emissive.setHex([0x000000, 0x1a0d00, 0x6b3a00, 0x3a6bff][tier]);
          o.material.emissiveIntensity = tier * 0.35;
        }
      });
    }
  } catch { /* noop */ }
}
let gearTickAt = -9;
tickers.push((t) => {
  if (t - gearTickAt < 0.5) return;
  gearTickAt = t;
  updateHeroGear();
});
tickers.push(() => {
  try {
    heroShadow.visible = !inBoat && !player.userData.swimming;
    const n = playerPos.clone().normalize();
    heroShadow.position.copy(n).multiplyScalar(R + heightFor(n) + 0.06);
    heroShadow.lookAt(0, 0, 0);
    heroShadow.rotateX(Math.PI / 2);
    const air = THREE.MathUtils.clamp(hopH * 2, 0, 1);
    heroShadow.material.opacity = 0.3 * (1 - air * 0.6);
    heroShadow.scale.setScalar(1 + air * 0.4);
  } catch { /* noop */ }
});
// drifting ambient motes: dandelion seeds over the farm, heat dust over the oasis
{
  const moteGeo = new THREE.BufferGeometry();
  const MN = 90;
  const mp = new Float32Array(MN * 3), mSeed = [];
  for (let i = 0; i < MN; i++) {
    const farm = i < 55;
    const la = farm ? rand(-6, 20) : rand(-2, 18), lo = farm ? rand(28, 66) : rand(94, 124);
    const n = latLonToVec3(la, lo, 0).normalize();
    const p = n.clone().multiplyScalar(R + heightFor(n) + rand(0.8, 3.2));
    mp[i * 3] = p.x; mp[i * 3 + 1] = p.y; mp[i * 3 + 2] = p.z;
    mSeed.push({ la, lo, ph: rand(6), sp: rand(0.2, 0.7), farm });
  }
  moteGeo.setAttribute('position', new THREE.BufferAttribute(mp, 3));
  const moteMat = new THREE.PointsMaterial({ color: 0xfff6d8, size: 0.32, transparent: true, opacity: 0.55, depthWrite: false });
  const motes = new THREE.Points(moteGeo, moteMat);
  motes.frustumCulled = false;
  scene.add(motes);
  tickers.push((t) => {
    const arr = moteGeo.attributes.position;
    for (let i = 0; i < MN; i++) {
      const s = mSeed[i];
      const n = latLonToVec3(s.la + Math.sin(t * s.sp + s.ph) * 1.2, s.lo + t * s.sp * 0.6, 0).normalize();
      const p = n.clone().multiplyScalar(R + heightFor(n) + 1.6 + Math.sin(t * 0.9 + s.ph) * 1.1);
      arr.array[i * 3] = p.x; arr.array[i * 3 + 1] = p.y; arr.array[i * 3 + 2] = p.z;
    }
    arr.needsUpdate = true;
    moteMat.opacity = 0.4 + Math.sin(t * 0.7) * 0.12;
  });
}
// ---------- menus: title, pause, settings, save slots ----------
let started = false, paused = true;
function fmtPlaytime(sec) {
  const m = Math.floor((sec || 0) / 60), h = Math.floor(m / 60);
  return h > 0 ? `${h}h ${m % 60}m` : `${m}m`;
}
function houseName(t, tent = false) { return t >= 2 ? `Farmhouse T${t - 1}` : (t === 1 ? 'Hut' : (tent ? 'Tent' : 'Camp')); }
function slotSummary(i) {
  const s = readSlot(i);
  if (!s) return { empty: true, name: `Slot ${i + 1}`, meta: 'Empty — a fresh start' };
  const m = s.meta || {};
  const day = s.life?.day ?? m.day ?? 1;
  const season = m.season || SEASONS[seasonOf(day)];
  const gen = s.life?.gen ?? m.gen ?? 1;
  const house = houseName(s.life?.home?.build?.target ?? s.life?.home?.house ?? m.house ?? 0, !!s.life?.home?.tent);
  return { empty: false, name: `Slot ${i + 1}`, meta: `Day ${day} · ${season} · Gen ${gen} · ${house} · ${fmtPlaytime(m.playtime)}` };
}
function startGame(fresh) {
  document.getElementById('title-overlay').style.display = 'none';
  document.getElementById('pause-overlay').classList.add('hidden');
  document.getElementById('settings-overlay').classList.add('hidden');
  document.getElementById('options-overlay').classList.add('hidden');
  document.getElementById('controls-overlay').classList.add('hidden');
  document.getElementById('help-overlay').classList.add('hidden');
  started = true; paused = false;
  fogShroud.visible = true;
  orbitYaw = 0; // title-vista drift must not lean the first walk into a curve
  renderStats();
  applyHeroChapter(Life.chapter || 0);
  if (fresh) {
    questNew();
    Life.dailyContracts = genDailyContracts();
    pushStory('You arrived on the little planet with empty hands and a stubborn heart.', '🌱');
    rollForecast();
    saveCheckpoint(true);
    toast('🌱 A new life begins! Follow the trail objective.');
    chime(660);
  }
  questResume();
}
function showTitle() {
  try { if (Simulation.on) stopSimulation('silent'); } catch { /* early boot */ }
  started = false; paused = true;
  try { fogShroud.visible = false; } catch { /* early boot */ }
  questHide();
  closeTrade(); closeBuild(); closeStorage(); toggleJournal(false);
  closeWorkshop(); closeAlmanac(); closeLoadout(); closeTraitChoice(); closeRobber(); closeBounty();
  document.getElementById('chapter-card').classList.add('hidden');
  document.getElementById('help-overlay').classList.add('hidden');
  document.getElementById('pause-overlay').classList.add('hidden');
  document.getElementById('settings-overlay').classList.add('hidden');
  document.getElementById('options-overlay').classList.add('hidden');
  document.getElementById('controls-overlay').classList.add('hidden');
  document.getElementById('slot-picker').classList.add('hidden');
  document.getElementById('title-buttons').classList.remove('hidden');
  document.getElementById('title-overlay').style.display = 'flex';
  refreshTitleButtons();
}
function refreshTitleButtons() {
  document.getElementById('btn-continue').disabled = !anySaves();
}
let slotMode = 'load', armSlot = -1, armDelete = -1;
function openSlots(mode) {
  slotMode = mode; armSlot = -1; armDelete = -1;
  document.getElementById('slot-title').textContent = mode === 'new' ? 'START A NEW LIFE IN…' : 'CONTINUE FROM…';
  document.getElementById('title-buttons').classList.add('hidden');
  document.getElementById('slot-picker').classList.remove('hidden');
  renderSlots();
  chime(520);
}
function renderSlots() {
  const box = document.getElementById('slot-list');
  box.innerHTML = '';
  for (let i = 0; i < SLOT_COUNT; i++) {
    const info = slotSummary(i);
    const row = document.createElement('div');
    row.className = 'slot-row';
    const b = document.createElement('button');
    b.className = 'slot-btn';
    const cantLoad = slotMode === 'load' && info.empty;
    b.disabled = !!cantLoad;
    b.innerHTML = `<div class="slot-name">${info.name}</div><div class="slot-meta">${
      slotMode === 'new' && !info.empty ? (armSlot === i ? 'Tap again to OVERWRITE ⚠️' : info.meta) : info.meta
    }</div>`;
    b.onclick = () => {
      if (slotMode === 'load') {
        if (Simulation.simFromTitle) sessionStorage.setItem('lp-sim', '1');
        sessionStorage.setItem('lp-boot-load', String(i));
        location.reload();
      } else {
        if (!info.empty && armSlot !== i) { armSlot = i; renderSlots(); return; }
        if (Simulation.simFromTitle) sessionStorage.setItem('lp-sim', '1');
        try { localStorage.removeItem(slotKey(i)); } catch { /* private mode */ }
        sessionStorage.setItem('lp-boot-new', String(i));
        location.reload();
      }
    };
    row.appendChild(b);
    if (!info.empty) {
      const del = document.createElement('button');
      del.className = 'slot-del' + (armDelete === i ? ' armed' : '');
      del.title = 'Delete save';
      del.textContent = armDelete === i ? '⁉️' : '×';
      del.onclick = () => {
        if (armDelete !== i) { armDelete = i; renderSlots(); return; }
        try { localStorage.removeItem(slotKey(i)); } catch { /* private mode */ }
        armDelete = -1; armSlot = -1;
        toast('🗑️ Save deleted.');
        renderSlots(); refreshTitleButtons();
      };
      row.appendChild(del);
    }
    box.appendChild(row);
  }
}
function openPause() {
  if (!started) return;
  paused = true;
  closeTrade(); closeBuild(); closeStorage(); toggleJournal(false);
  const m = slotSummary(activeSlot);
  document.getElementById('pause-sub').textContent = `${m.meta} · Autosave ${settings.autosave ? 'on 💾' : 'off ✋'}`;
  document.getElementById('pause-overlay').classList.remove('hidden');
  chime(440);
}
function resumeGame() {
  document.getElementById('pause-overlay').classList.add('hidden');
  document.getElementById('settings-overlay').classList.add('hidden');
  document.getElementById('options-overlay').classList.add('hidden');
  document.getElementById('controls-overlay').classList.add('hidden');
  document.getElementById('help-overlay').classList.add('hidden');
  paused = false;
  orbitYaw = 0; // pause-menu drift must not angle the next walk
  chime(520);
}
function manualSave() {
  saveCheckpoint(true);
  toast(`💾 Saved to Slot ${activeSlot + 1}.`);
  const m = slotSummary(activeSlot);
  document.getElementById('pause-sub').textContent = `${m.meta} · Autosave ${settings.autosave ? 'on 💾' : 'off ✋'}`;
}
function quitToTitle() {
  saveCheckpoint(true);
  showTitle();
  toast('🏠 Saved. See you soon, traveler.');
}
let settingsReturn = 'title'; // where the Back button goes
let settingsGroup = null; // null = category list, id = submenu
let optionsReturn = 'title';
function openSettings(from) {
  settingsReturn = from || 'title';
  settingsGroup = null;
  renderSettings();
  document.getElementById('settings-overlay').classList.remove('hidden');
  chime(520);
}
function closeSettings() {
  document.getElementById('settings-overlay').classList.add('hidden');
}
function openOptions(from) {
  optionsReturn = from || 'title';
  document.getElementById('options-overlay').classList.remove('hidden');
  chime(500);
}
function closeOptions() {
  document.getElementById('options-overlay').classList.add('hidden');
}
function openControls() {
  document.getElementById('controls-overlay').classList.remove('hidden');
  chime(540);
}
function closeControls() {
  document.getElementById('controls-overlay').classList.add('hidden');
}
function renderSettings() {
  const cats = document.getElementById('settings-categories');
  const sub = document.getElementById('settings-sub');
  const list = document.getElementById('settings-list');
  const subTitle = document.getElementById('settings-sub-title');
  const erase = document.getElementById('btn-erase-saves');
  if (!cats || !sub || !list) return;
  if (!settingsGroup) {
    cats.classList.remove('hidden');
    sub.classList.add('hidden');
    if (erase) erase.classList.remove('hidden');
    cats.innerHTML = '';
    for (const g of SETTINGS_GROUPS) {
      const count = SETTINGS_DEFS.filter((d) => d.group === g.id).length;
      const b = document.createElement('button');
      b.className = 'set-cat';
      b.innerHTML = `<span class="cat-icon">${g.icon}</span><span class="cat-copy"><span class="cat-name">${g.name}</span><span class="cat-desc">${g.desc}</span></span><span class="cat-arrow">${count} ›</span>`;
      b.onclick = () => { settingsGroup = g.id; renderSettings(); chime(560); };
      cats.appendChild(b);
    }
  } else {
    cats.classList.add('hidden');
    sub.classList.remove('hidden');
    if (erase) erase.classList.add('hidden');
    const g = SETTINGS_GROUPS.find((x) => x.id === settingsGroup);
    if (subTitle) subTitle.textContent = `${g?.icon || ''} ${(g?.name || 'Settings').toUpperCase()}`;
    list.innerHTML = '';
    for (const d of SETTINGS_DEFS.filter((x) => x.group === settingsGroup)) {
      const b = document.createElement('button');
      b.className = 'set-row';
      b.innerHTML = `<span class="set-name">${d.name}<span class="set-desc">${d.desc}</span></span><span class="set-val">${d.labels[settings[d.id]]}</span>`;
      b.onclick = () => {
        const i = d.opts.indexOf(settings[d.id]);
        settings[d.id] = d.opts[(i + 1) % d.opts.length];
        if (d.id === 'cameraDistance') followZoomScale = 1;
        persistSettings(); applySettings(); renderSettings();
        chime(600);
      };
      list.appendChild(b);
    }
  }
  if (erase) {
    erase.classList.toggle('armed', !!erase.dataset.armed);
    erase.textContent = erase.dataset.armed ? 'Tap again to ERASE EVERYTHING ⚠️' : 'Erase ALL saves 🗑️';
  }
  const back = document.getElementById('btn-settings-back');
  if (back) back.textContent = '← Back';
}
// ---------- life journey / research / weather / loadout UI ----------
let workshopOpen = false, almanacOpen = false, loadoutOpen = false, traitOpen = false, robberOpen = null;
let journalTab = 'story', lastJourneyHud = -9;
function renderChapterHUD() {
  const ribbon = document.getElementById('chapter-ribbon');
  if (!ribbon) return;
  ribbon.classList.remove('hidden');
  const ch = chapterNow();
  const icon = document.getElementById('chapter-icon');
  const name = document.getElementById('chapter-name');
  const age = document.getElementById('chapter-age');
  if (icon) icon.textContent = ch.icon;
  if (name) name.textContent = `Chapter ${Life.chapter + 1} · ${ch.name}  ${chapterProgress()}`;
  if (age) age.textContent = `Age ${Math.round(Life.age || ch.age)}`;
}
function renderWeatherChip() {
  const chip = document.getElementById('weather-chip');
  if (!chip) return;
  chip.classList.remove('hidden');
  const active = Weather.active[0] ? HAZARDS[Weather.active[0].id] : null;
  const today = Weather.today ? HAZARDS[Weather.today] : null;
  const next = Weather.next ? HAZARDS[Weather.next] : null;
  const ic = document.getElementById('weather-icon');
  const tx = document.getElementById('weather-text');
  const nx = document.getElementById('weather-next');
  if (ic) ic.textContent = active ? hazardIcon(Weather.active[0].id) : today ? hazardIcon(Weather.today) : (isNight() ? '🌙' : '☀️');
  if (tx) tx.textContent = active ? active.name : today ? today.name : 'Clear skies';
  if (nx) nx.textContent = next ? `· next ${hazardIcon(Weather.next)}` : (Home.radio ? '· 4-day forecast' : Home.weatherStation ? '· 3-day forecast' : '');
}
tickers.push((t) => {
  if (t - lastJourneyHud < 0.4) return;
  lastJourneyHud = t;
  if (workshopOpen) updateWorkshopProgress();
});
let treeView = null;
let treeSuppressClick = false;
function treeMetrics() {
  const rows = Math.max(...TECH_ERAS.map((_, e) => TECH.filter((t) => t.era === e).length));
  return { W: 560, H: Math.max(190, 34 + rows * 20 + 16) };
}
function treeApply() {
  const host = document.getElementById('workshop-tree');
  const svg = host && host.querySelector ? host.querySelector('svg') : null;
  if (!svg) return;
  const { W, H } = treeMetrics();
  if (!treeView) treeView = { x: 0, y: 0, w: W, h: H };
  treeView.w = Math.max(90, Math.min(W * 1.4, treeView.w));
  treeView.h = treeView.w * (H / W);
  treeView.x = Math.max(-W * 0.25, Math.min(W * 1.25 - treeView.w, treeView.x));
  treeView.y = Math.max(-H * 0.25, Math.min(H * 1.25 - treeView.h, treeView.y));
  svg.setAttribute('viewBox', `${treeView.x.toFixed(1)} ${treeView.y.toFixed(1)} ${treeView.w.toFixed(1)} ${treeView.h.toFixed(1)}`);
  const label = document.getElementById('tree-zoom-label');
  if (label) label.textContent = `${Math.round((W / treeView.w) * 100)}%`;
}
function treeZoom(factor, fx = 0.5, fy = 0.5) {
  const { W, H } = treeMetrics();
  if (!treeView) treeView = { x: 0, y: 0, w: W, h: H };
  const cx = treeView.x + fx * treeView.w;
  const cy = treeView.y + fy * treeView.h;
  const w = Math.max(90, Math.min(W * 1.4, treeView.w * factor));
  treeView = { x: cx - fx * w, y: cy - fy * w * (H / W), w, h: w * (H / W) };
  treeApply();
}
function treeReset() { treeView = null; treeApply(); }
function attachTreeInteractions(svg) {
  if (!svg) return;
  const pointers = new Map();
  let pan = null, pinchDist = null;
  svg.addEventListener('wheel', (e) => {
    e.preventDefault();
    const r = svg.getBoundingClientRect();
    const fx = Math.max(0, Math.min(1, (e.clientX - r.left) / (r.width || 560)));
    const fy = Math.max(0, Math.min(1, (e.clientY - r.top) / (r.height || 190)));
    treeZoom(e.deltaY < 0 ? 0.82 : 1.22, fx, fy);
  }, { passive: false });
  svg.addEventListener('pointerdown', (e) => {
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try { svg.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    if (pointers.size === 1) { pan = { x: e.clientX, y: e.clientY, moved: 0 }; svg.classList.add('dragging'); }
  });
  svg.addEventListener('pointermove', (e) => {
    if (!pointers.has(e.pointerId)) return;
    const prev = pointers.get(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size >= 2) {
      const [a, b] = [...pointers.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      if (pinchDist) treeZoom(d / pinchDist);
      pinchDist = d;
      pan = null;
      return;
    }
    if (!pan || !treeView) return;
    const r = svg.getBoundingClientRect();
    const dx = e.clientX - pan.x, dy = e.clientY - pan.y;
    treeView.x -= dx / (r.width || 560) * treeView.w;
    treeView.y -= dy / (r.height || 190) * treeView.h;
    pan.x = e.clientX; pan.y = e.clientY;
    pan.moved += Math.abs(dx) + Math.abs(dy);
    treeApply();
  });
  const end = (e) => {
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinchDist = null;
    if (pan && pan.moved > 4) treeSuppressClick = true;
    pan = null;
    svg.classList.remove('dragging');
  };
  svg.addEventListener('pointerup', end);
  svg.addEventListener('pointercancel', end);
  svg.addEventListener('click', (e) => {
    if (treeSuppressClick) { e.preventDefault(); e.stopPropagation(); treeSuppressClick = false; }
  }, true);
}
function techTreeSVG() {
  const W = 560;
  const rows = Math.max(...TECH_ERAS.map((_, e) => TECH.filter((t) => t.era === e).length));
  const H = Math.max(190, 34 + rows * 20 + 16);
  const pos = new Map();
  for (let era = 0; era < TECH_ERAS.length; era++) {
    const arr = TECH.filter((t) => t.era === era);
    arr.forEach((t, i) => pos.set(t.id, { x: 38 + era * 108, y: 26 + i * 20 }));
  }
  let edges = '';
  for (const t of TECH) for (const r of t.req) {
    const a = pos.get(r), b = pos.get(t.id);
    if (a && b) edges += `<line x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" stroke="rgba(255,217,122,0.28)" stroke-width="1"/>`;
  }
  let nodes = '';
  for (const t of TECH) {
    const p = pos.get(t.id);
    if (!p) continue;
    const done = hasTech(t.id);
    const av = techAvailable(t);
    const fill = done ? '#9df0a8' : av.ok ? '#ffd97a' : '#596873';
    const reqTxt = t.req.length ? t.req.map((r) => TECH.find((x) => x.id === r)?.name || r).join(', ') : 'none';
    const costTxt = Object.entries(t.cost).map(([k, n]) => `${n} ${ITEM_ICON[k] || k}`).join(', ') + (t.insight ? `, ${t.insight} insight` : '');
    const status = done ? 'Researched ✓' : av.ok ? 'Available' : `Locked — ${av.why}`;
    nodes += `<g class="node" data-tech="${t.id}"><circle cx="${p.x}" cy="${p.y}" r="6" fill="${fill}" stroke="#0c1620" stroke-width="1.5"><title>${t.name} — ${t.desc}\nRequires: ${reqTxt}\nCost: ${costTxt}\nStatus: ${status}</title></circle></g>`;
  }
  const eras = TECH_ERAS.map((n, e) => `<text x="${38 + e * 108}" y="${H - 6}" text-anchor="middle">${n}</text>`).join('');
  return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">${edges}${nodes}${eras}</svg>`;
}
function openWorkshop() {
  if (playerDead) return;
  workshopOpen = true;
  document.getElementById('workshop-overlay').classList.remove('hidden');
  renderWorkshop();
  chime(520);
}
function closeWorkshop() {
  workshopOpen = false;
  document.getElementById('workshop-overlay').classList.add('hidden');
}
function benchStatusText() {
  const active = Research.queue ? TECH.find((t) => t.id === Research.queue.id) : null;
  const next = Research.queued ? TECH.find((t) => t.id === Research.queued.id) : null;
  if (!active) return Home.workshop ? 'Bench idle — choose a technology' : 'Build a Workshop at the homestead board (H)';
  const pct = Math.round((Research.queue.t / Research.queue.dur) * 100);
  return `🔬 ${active.name} ${pct}%${next ? ` · next: ${next.name}` : ' · queue open'}`;
}
function updateWorkshopProgress() {
  const q = document.getElementById('workshop-queue');
  if (q) q.textContent = benchStatusText();
  const bar = document.getElementById('workshop-bar');
  const fill = document.getElementById('workshop-bar-fill');
  if (!bar || !fill) return;
  const show = !!Research.queue;
  bar.classList.toggle('hidden', !show);
  if (show) fill.style.width = `${Math.max(2, Math.min(100, (Research.queue.t / Research.queue.dur) * 100))}%`;
}
function renderWorkshop() {
  const list = document.getElementById('workshop-list');
  if (!list) return;
  const eraEl = document.getElementById('workshop-era');
  if (eraEl) eraEl.textContent = TECH_ERAS[researchEra()];
  const ins = document.getElementById('workshop-insight');
  if (ins) ins.textContent = `💡 ${Research.insight} insight · ${Research.unlocked.length} techs · ${TECH_ERAS[researchEra()]}`;
  updateWorkshopProgress();
  const tree = document.getElementById('workshop-tree');
  if (tree) {
    tree.innerHTML = techTreeSVG();
    attachTreeInteractions(tree.querySelector ? tree.querySelector('svg') : null);
    treeApply();
    for (const node of tree.querySelectorAll('.node')) node.onclick = () => startResearch(node.dataset.tech);
  }
  list.innerHTML = '';
  if (!Home.workshop) {
    const note = document.createElement('div');
    note.className = 'almanac-row';
    note.innerHTML = `<span class="when">🔧</span><span class="what">Build a <b>Workshop</b> on the homestead board first. Then research opens up.</span>`;
    list.appendChild(note);
  }
  for (let era = 0; era < TECH_ERAS.length; era++) {
    const group = TECH.filter((t) => t.era === era);
    if (!group.length) continue;
    const h = document.createElement('div');
    h.className = 'tech-era';
    h.textContent = `${era}. ${TECH_ERAS[era]}`;
    list.appendChild(h);
    for (const t of group) {
      const av = techAvailable(t);
      const done = hasTech(t.id);
      const b = document.createElement('button');
      b.className = 'tech-card' + (done ? ' done' : '');
      b.disabled = !av.ok;
      const cost = Object.entries(t.cost).map(([k, n]) => `${n}${ITEM_ICON[k] || k}`).join(' ') + (t.insight ? ` + ${t.insight}💡` : '');
      const reqTxt = t.req.length ? `Requires ${t.req.map((r) => TECH.find((x) => x.id === r)?.name || r).join(' + ')}. ` : '';
      b.style.marginLeft = `${era * 10}px`;
      b.style.borderLeft = era > 0 ? `2px solid rgba(255,217,122,${0.18 + era * 0.08})` : '';
      b.innerHTML = `<span class="tech-main"><span class="tech-name">${t.name}</span><span class="tech-desc">${reqTxt}${t.desc}${done ? '' : (av.ok ? '' : ` — ${av.why}`)}</span></span><span class="tech-cost">${done ? '✓' : cost}</span>`;
      b.onclick = () => startResearch(t.id);
      list.appendChild(b);
    }
  }
  if (Home.workshop) {
    const h = document.createElement('div');
    h.className = 'tech-era';
    h.textContent = 'Ammunition';
    list.appendChild(h);
    for (const [kind, label, cost] of [
      ['bullets', 'Cartridges', '1🪙 + 1🪨 → 2'],
      ['shells', 'Shotgun shells', '2🪙 + 2🪨 → 2'],
      ['arrows', 'Arrows', '1🪵 → 4'],
      ['javelins', 'Javelins', '1🪵 → 2'],
      ['bolts', 'Crossbow bolts', '1🪵 + 1🪨 → 4'],
      ['stones', 'Sling stones', '1🪨 → 4'],
    ]) {
      const b = document.createElement('button');
      b.className = 'tech-card';
      b.innerHTML = `<span class="tech-main"><span class="tech-name">Craft ${label}</span><span class="tech-desc">${cost} · have ${Ammo[kind] || 0}</span></span><span class="tech-cost">Craft</span>`;
      b.onclick = () => buyAmmo(kind, kind === 'arrows' || kind === 'stones' ? 4 : 2);
      list.appendChild(b);
    }
    const lh = document.createElement('div');
    lh.className = 'tech-era';
    lh.textContent = 'Leatherworking';
    list.appendChild(lh);
    const lb = document.createElement('button');
    lb.className = 'tech-card';
    lb.innerHTML = `<span class="tech-main"><span class="tech-name">Cure Leather</span><span class="tech-desc">2🟫 fur → 1🟤 leather · have ${inv.leather || 0} leather, ${inv.fur || 0} fur</span></span><span class="tech-cost">Craft</span>`;
    lb.onclick = () => craftLeather();
    list.appendChild(lb);
  }
}
function openAlmanac() {
  if (playerDead) return;
  almanacOpen = true;
  document.getElementById('almanac-overlay').classList.remove('hidden');
  renderAlmanac();
  chime(520);
}
function closeAlmanac() {
  almanacOpen = false;
  document.getElementById('almanac-overlay').classList.add('hidden');
}
function renderAlmanac() {
  const box = document.getElementById('almanac-body');
  if (!box) return;
  box.innerHTML = '';
  const active = Weather.active.map((h) => (HAZARDS[h.id] ? { ...HAZARDS[h.id], id: h.id } : null)).filter(Boolean);
  if (active.length) {
    const h = document.createElement('div');
    h.className = 'journal-eyebrow';
    h.textContent = 'ACTIVE WARNINGS';
    box.appendChild(h);
    for (const hz of active) {
      const row = document.createElement('div');
      row.className = 'almanac-row hazard';
      row.innerHTML = `<span class="when">${hazardIcon(hz.id)}</span><span class="what"><b>${hz.name}</b> — ${hz.desc}</span>`;
      box.appendChild(row);
    }
  }
  const h2 = document.createElement('div');
  h2.className = 'journal-eyebrow';
  h2.style.marginTop = '8px';
  h2.textContent = 'FORECAST';
  box.appendChild(h2);
  const seedRow = document.createElement('div');
  seedRow.className = 'almanac-row';
  seedRow.innerHTML = `<span class="when">🎲</span><span class="what">Daily run seed #${(Life.seed || 1).toString(36).toUpperCase()} · day ${Life.day}</span>`;
  box.appendChild(seedRow);
  const days = Weather.forecast.length ? Weather.forecast : [{ day: Life.day + 1, id: Weather.next }];
  for (const f of days) {
    const hz = f.id ? HAZARDS[f.id] : null;
    const row = document.createElement('div');
    row.className = 'almanac-row';
    row.innerHTML = `<span class="when">Day ${f.day}</span><span class="what">${hz ? `${hazardIcon(f.id)} ${hz.name}` : '☀️ Clear / mild'}</span>`;
    if (hz) {
      const counters = hazardCounterTags(f.id);
      const c = document.createElement('span');
      c.className = counters.length ? 'ok' : 'warn';
      c.textContent = counters.length ? `ready: ${counters.slice(0, 3).join(', ')}` : 'no counter ready';
      row.appendChild(c);
    }
    box.appendChild(row);
  }
  const h3 = document.createElement('div');
  h3.className = 'journal-eyebrow';
  h3.style.marginTop = '8px';
  h3.textContent = 'YOUR COUNTERS';
  box.appendChild(h3);
  const tags = hazardCounterTags(Weather.next || 'thunder');
  const row = document.createElement('div');
  row.className = 'almanac-row';
  row.innerHTML = `<span class="when">🛡️</span><span class="what">${tags.length ? tags.join(' · ') : 'None yet — build storm shutters, a cellar, a well and a barn.'}</span>`;
  box.appendChild(row);
  if (Research.insight >= 0) {
    const tip = document.createElement('div');
    tip.className = 'journal-sub';
    tip.style.marginTop = '8px';
    tip.textContent = `Next hazard: ${Weather.next ? HAZARDS[Weather.next].name : 'none forecast'}. Research counters at the workshop (K).`;
    box.appendChild(tip);
  }
}
function openLoadout() {
  if (playerDead) return;
  loadoutOpen = true;
  document.getElementById('loadout-overlay').classList.remove('hidden');
  renderLoadout();
  chime(520);
}
function closeLoadout() {
  loadoutOpen = false;
  document.getElementById('loadout-overlay').classList.add('hidden');
}
function renderLoadout() {
  const box = document.getElementById('loadout-body');
  if (!box) return;
  box.innerHTML = '';
  const addGroup = (title) => {
    const h = document.createElement('div');
    h.className = 'journal-eyebrow';
    h.style.marginTop = '6px';
    h.textContent = title;
    box.appendChild(h);
  };
  addGroup('MELEE');
  for (const w of Object.values(WEAPONS).filter((x) => x.melee)) {
    const b = document.createElement('button');
    b.className = 'loadout-btn' + (Loadout.melee === w.id ? ' equipped' : '');
    b.disabled = !UnlockedWeapons.includes(w.id);
    b.innerHTML = `<strong>${w.name}${Loadout.melee === w.id ? ' · equipped' : ''}</strong><span>${w.desc} · ${w.dmg.toFixed(2)}× damage · ${w.rate.toFixed(2)}s swing · ⚙ ${Math.round(weaponCondition(w.id))}%</span>`;
    b.onclick = () => equipWeapon(w.id);
    box.appendChild(b);
  }
  addGroup('RANGED');
  const ranged = Object.values(WEAPONS).filter((x) => x.ranged);
  if (!ranged.length) {
    const p = document.createElement('div'); p.className = 'journal-sub'; p.textContent = 'Research firearms to unlock ranged weapons.'; box.appendChild(p);
  }
  for (const w of ranged) {
    const b = document.createElement('button');
    b.className = 'loadout-btn' + (Loadout.ranged === w.id ? ' equipped' : '');
    b.disabled = !UnlockedWeapons.includes(w.id);
    b.innerHTML = `<strong>${w.name}${Loadout.ranged === w.id ? ' · equipped' : ''}</strong><span>${w.desc} · ${w.dmg.toFixed(1)}× · range ${w.range} · mag ${ensureMag(w)}/${magCapacity(w)} · ${w.ammo}: ${Ammo[w.ammo] || 0} · ⚙ ${Math.round(weaponCondition(w.id))}%</span>`;
    b.onclick = () => equipWeapon(w.id);
    box.appendChild(b);
  }
  const reloadBtn = document.createElement('button');
  reloadBtn.className = 'loadout-btn';
  reloadBtn.innerHTML = `<strong>Reload (X)</strong><span>${reloadT > 0 ? `Reloading… ${reloadT.toFixed(1)}s` : (equippedRanged() ? `Load ${magCapacity(equippedRanged())} rounds from ${Ammo[equippedRanged().ammo] || 0} reserve` : 'Equip a ranged weapon first')}</span>`;
  reloadBtn.disabled = !equippedRanged();
  reloadBtn.onclick = () => startReload();
  box.appendChild(reloadBtn);
  addGroup('CONDITION & REPAIR');
  const worn = UnlockedWeapons.filter((id) => weaponCondition(id) < 100);
  if (!worn.length) {
    const row = document.createElement('div');
    row.className = 'almanac-row';
    row.innerHTML = `<span class="when">🛠️</span><span class="what">All weapons in good order. Wear comes from combat and gunfire.</span>`;
    box.appendChild(row);
  }
  for (const id of worn) {
    const w = WEAPONS[id];
    if (!w) continue;
    const cost = repairCost(id);
    const row = document.createElement('div');
    row.className = 'almanac-row';
    row.innerHTML = `<span class="when">⚙ ${Math.round(weaponCondition(id))}%</span><span class="what">${w.name}</span>`;
    const btn = document.createElement('button');
    btn.className = 'loadout-btn';
    btn.style.width = 'auto'; btn.style.padding = '5px 12px'; btn.style.fontSize = '11px';
    btn.textContent = Home.gunsmith ? `Repair (${cost.gold}🪙 ${cost.stone}🪨)` : 'Needs gunsmith';
    btn.disabled = !Home.gunsmith;
    btn.onclick = () => repairWeapon(id);
    row.appendChild(btn);
    box.appendChild(row);
  }
  addGroup('AMMUNITION');
  for (const [kind, label] of [['bullets', 'Cartridges 🔫'], ['shells', 'Shells 💥'], ['arrows', 'Arrows 🏹'], ['javelins', 'Javelins 🪃'], ['bolts', 'Bolts ⚡'], ['stones', 'Sling stones 🪨']]) {
    const row = document.createElement('div');
    row.className = 'almanac-row';
    row.innerHTML = `<span class="when">${Ammo[kind] || 0}</span><span class="what">${label}</span><span class="ok">craft at the workshop (K)</span>`;
    box.appendChild(row);
  }
  addGroup('TOOLS');
  const tier = researchEra();
  const row = document.createElement('div');
  row.className = 'almanac-row';
  row.innerHTML = `<span class="when">${['Handmade', 'Copper', 'Iron', 'Mechanical', 'Powder'][tier]}</span><span class="what">Axe ×${(tools.axe || 1).toFixed(2)} · Pick ×${(tools.pick || 1).toFixed(2)}</span>`;
  box.appendChild(row);
}
function openTraitChoice() {
  if (!pendingTrait || !pendingTrait.length) { toast('🌱 A new path will open at the next chapter.'); return; }
  traitOpen = true;
  document.getElementById('trait-overlay').classList.remove('hidden');
  const body = document.getElementById('trait-body');
  const title = document.getElementById('trait-title');
  const sub = document.getElementById('trait-sub');
  if (title) title.textContent = `Chapter ${Life.chapter + 1} — ${chapterNow().name}`;
  if (sub) sub.textContent = 'Choose the trait that will shape the rest of this life.';
  body.innerHTML = '';
  for (const id of pendingTrait) {
    const t = TRAITS[id];
    if (!t) continue;
    const b = document.createElement('button');
    b.className = 'trait-btn';
    b.innerHTML = `<strong>${t.icon} ${t.name}</strong><span>${t.desc}</span>`;
    b.onclick = () => chooseTrait(id);
    body.appendChild(b);
  }
}
function closeTraitChoice() {
  traitOpen = false;
  const el = document.getElementById('trait-overlay');
  if (el) el.classList.add('hidden');
}
function openRobberDialog(r) {
  if (!r) return;
  robberOpen = r;
  r.state = 'wait';
  document.getElementById('robber-overlay').classList.remove('hidden');
  const title = document.getElementById('robber-title');
  const line = document.getElementById('robber-line');
  if (title) title.textContent = r.name || 'A robber blocks the path.';
  if (line) line.textContent = r.demandText || '“Hand over your coin and no one gets hurt.”';
  const box = document.getElementById('robber-choices');
  box.innerHTML = '';
  const add = (label, sub, fn) => {
    const b = document.createElement('button');
    b.className = 'robber-btn';
    b.innerHTML = `<strong>${label}</strong><span>${sub}</span>`;
    b.onclick = fn;
    box.appendChild(b);
  };
  if (r.traveller) {
    const t = r.traveller;
    add('Welcome them', 'Share a meal and hear their story.', () => resolveTraveller(t, 'welcome'));
    add('Ask what they carry', 'A cautious welcome.', () => resolveTraveller(t, 'ask'));
    add('Send them on their way', 'No risks today.', () => resolveTraveller(t, 'leave'));
    return;
  }
  if (r.poacher) {
    add('Free the trapped hare', 'Recover the snare and let the hare go (+2🍎, +insight, +reputation).', () => {
      inv.food = (inv.food || 0) + 2;
      addRep('kind', 1);
      grantInsight(3, 'Freed a trapped hare');
      pushStory('Freed a hare from a poacher’s snare in the woods.', '🐇');
      r.state = 'leave';
      closeRobber();
      saveCheckpoint();
      toast('🐇 The hare bolts for the ferns. The poacher curses and leaves.');
    });
    add('Drive them off', 'Confront the poacher — they will not risk a fight.', () => {
      Threats.robbersDrivenOff = (Threats.robbersDrivenOff || 0) + 1;
      addRep('feared', 1);
      r.state = 'flee';
      closeRobber();
      saveCheckpoint();
      toast('😤 The poacher grabs their traps and runs.');
    });
    add('Leave them be', 'Walk away. The snares stay set.', () => {
      r.state = 'leave';
      closeRobber();
    });
    return;
  }
  if (r.hp <= r.maxHp * 0.6) {
    add('Spare — alive bounty', 'Bring them in alive for a larger reward (+6🪙, +4💡).', () => {
      closeRobber();
      captureRobber(r);
    });
  }
  add('Pay the toll', 'Lose 3🪙 or 2🍎 and they leave.', () => {
    if (inv.gold >= 3) inv.gold -= 3; else if (inv.food >= 2) inv.food -= 2; else { toast('You have nothing worth taking.'); return; }
    addRep('honest', 1);
    r.state = 'leave'; closeRobber(); saveCheckpoint(); toast('💰 They take the toll and vanish into the dark.');
  });
  add('Refuse — fight', 'Draw your weapon and drive them off.', () => {
    closeRobber();
    if (r.interact) setAutoTask(r.interact);
  });
  add('Intimidate', 'A gun or a high level can end this without blood. (needs a ranged weapon)', () => {
    closeRobber();
    if (!equippedRanged()) { toast('No firearm to back up the threat.'); return; }
    if (Math.random() < 0.7 + Math.min(0.2, (Threats.reputation || 0) * 0.02)) { r.state = 'flee'; Threats.robbersDrivenOff++; addRep('feared', 1); grantInsight(2, 'Intimidated a robber'); toast('😤 They back away and run.'); }
    else { toast('They call your bluff!'); if (r.interact) setAutoTask(r.interact); }
    saveCheckpoint();
  });
}
function closeRobber() {
  robberOpen = null;
  document.getElementById('robber-overlay').classList.add('hidden');
}
function handleEscape() {
  const vis = (id) => !document.getElementById(id)?.classList.contains('hidden');
  if (!started) {
    if (vis('controls-overlay')) { closeControls(); return; }
    if (vis('settings-overlay')) { closeSettings(); return; }
    if (vis('help-overlay')) { document.getElementById('help-overlay').classList.add('hidden'); return; }
    if (vis('options-overlay')) { closeOptions(); return; }
    return;
  }
  if (placement) { cancelPlacement(); return; }
  if (!document.getElementById('chapter-card').classList.contains('hidden')) { closeChapterCard(); return; }
  if (workshopOpen || almanacOpen || loadoutOpen || traitOpen || robberOpen || bountyOpen) {
    closeWorkshop(); closeAlmanac(); closeLoadout(); closeTraitChoice(); closeRobber(); closeBounty();
    return;
  }
  if (storageOpen) { closeStorage(); return; }
  if (npcOpen || buildOpen) { closeTrade(); closeBuild(); return; }
  if (vis('controls-overlay')) { closeControls(); return; }
  if (vis('settings-overlay')) { closeSettings(); return; }
  if (vis('help-overlay')) { document.getElementById('help-overlay').classList.add('hidden'); return; }
  if (vis('options-overlay')) { closeOptions(); return; }
  toggleJournal(false);
  if (!document.getElementById('pause-overlay').classList.contains('hidden')) resumeGame();
  else openPause();
}
// Boot: pending new/load flags (set before reload) win; otherwise show the title.
migrateLegacySave();
try {
  const bootNew = sessionStorage.getItem('lp-boot-new');
  const bootLoad = sessionStorage.getItem('lp-boot-load');
  sessionStorage.removeItem('lp-boot-new'); sessionStorage.removeItem('lp-boot-load');
  applySettings();
  if (bootNew !== null && bootNew !== undefined) {
    activeSlot = Math.min(SLOT_COUNT - 1, Math.max(0, parseInt(bootNew) || 0));
    startGame(true);
    if (sessionStorage.getItem('lp-sim')) { sessionStorage.removeItem('lp-sim'); setSimulation(true); }
  } else if (bootLoad !== null && bootLoad !== undefined) {
    activeSlot = Math.min(SLOT_COUNT - 1, Math.max(0, parseInt(bootLoad) || 0));
    const prev = loadSave();
    if (prev && (prev.v === 1 || prev.v === 2)) {
      // defer one frame: wonders/bridges/reef visuals all exist by now
      setTimeout(() => {
        if (applySave(prev, false)) {
          startGame(false);
          toast('🧭 Welcome back — save restored.');
          if (sessionStorage.getItem('lp-sim')) { sessionStorage.removeItem('lp-sim'); setSimulation(true); }
        } else showTitle();
      }, 50);
    } else showTitle();
  } else showTitle();
} catch { try { showTitle(); } catch { /* no DOM */ } }
Object.assign(window.__lp, {
  bears, animals, wolves, meters, useRemedy, attackBear, damagePlayer, saveCheckpoint, loadSave, applySave,
  playerPos: () => playerPos.clone(),
  spawnAnimal, spawnDog, spawnWolves,
  npcs: NPCS, openTrade, closeTrade, doTrade,
  slots: { readSlot, slotSummary, openSlots, manualSave, quitToTitle },
  settings, applySettings, openSettings, openPause, resumeGame, showTitle,
  settingsDefs: SETTINGS_DEFS, autoRespawn: () => !settings.permadeath,
  pacing: { dayLen: DAY_LEN, daysPerSeason: DAYS_PER_SEASON, yearDays: DAYS_PER_SEASON * 4 },
  terrain: { height: (lat, lon) => heightFor(latLonToVec3(lat, lon, 0).normalize()), biome: (lat, lon) => biomeAt(latLonToVec3(lat, lon, 0).normalize()) },
  life: Life, home: Home, research: Research, weather: Weather, threats: Threats, season: seasonNow,
  buffs: { state: () => ({ ...Buffs }), pending: () => Life.pendingMealBuff, cook: cookMeal, eat: eatFood, apply: applyMealBuff },
  homeProps: () => { const out = {}; homeGroup.traverse((o) => { const p = o.userData && o.userData.prop; if (p) out[p] = (out[p] || 0) + 1; }); return out; },
  rebuildHome: rebuildHomestead,  tech: { list: TECH, start: startResearch, available: techAvailable, level: techLevel, has: hasTech, era: researchEra, grant: grantInsight, queue: () => Research.queue, queued: () => Research.queued, fishingTier, farmingTier, buildingTier, harvestYield, buildSpeedMult, apply: applyTech },
  tree: { zoom: treeZoom, reset: treeReset, view: () => treeView },
  weapons: { list: WEAPONS, loadout: Loadout, mode: () => WeaponState.mode, toggle: toggleWeapon, ammo: Ammo, mag: Mag, condition: Condition, cond: weaponCondition, wear: wearWeapon, repair: repairWeapon, magCap: magCapacity, unlocked: UnlockedWeapons, unlock: unlockWeapon, equip: equipWeapon, fire: fireAt, manual: manualFire, reload: startReload, reloading: () => reloadT },
  chapters: { list: CHAPTERS, current: chapterNow, advance: advanceChapter, chooseTrait, pending: () => pendingTrait, hero: applyHeroChapter, openTrait: openTraitChoice, showCard: showChapterCard, closeCard: closeChapterCard },
  hazard: (id) => startHazard(id), spawnRobber, spawnPoacher, killRobber, openRobber: openRobberDialog,
  bridges, floodWashout, releaseStranded,
  lightning: { spawn: spawnLightningStrike, resolve: resolveLightningStrike, strikes: () => Weather.strikes },
  burnHomestead, burnTree, burnNearbyTrees, lavaBlock: blockLavaMovement,
  lavaCells: () => (hazardProps && hazardProps.flow) ? hazardProps.flow : [],
  wildfireCells: () => (hazardProps && hazardProps.cells) ? hazardProps.cells : [],
  recoverHerd, captureRobber, addHerdTrail, rustleHerd, killAnimal, interactables, stealTool,
  counters: hazardCounterTags, ward: hazardWard, swing: () => window.__rpgSwing, hazardIcon, renderWeatherChip,
  gather: { start: (kind) => startChop(null, kind), stop: () => { chopT = 0; chopQueue = null; }, kind: () => gatherAction, actionFor: nodeGatherAction, pose: currentChopPose, hit: (nd) => gatherHit(nd), timing: () => ({ chopT, combo: gatherCombo, sweet: gatherSweet, lock: gatherTapLock }), tryTiming: tryGatherTiming, setTiming: (v) => { chopT = THREE.MathUtils.clamp(Number(v) || 0, 0, 0.999); updateGatherTimingUI(); },
    lastPickup: () => window.__lastPickup, lastKind: () => window.__lastGatherKind,
    sample: (kind, t) => { const set = poseSetForAction(kind); return { useTool: set === CHOP, tool: set === CHOP ? 'axe' : set === BUILD ? 'hammer' : null, crouch: set.crouch ? kfAt(set.crouch, t) : 0, shR: kfAt(set.shR, t) }; } },
  crops: { cycle: (i) => plotCycle(i), mesh: (i) => plotMesh[i], harvestYield },
  build: {
    defs: BUILD_DEFS, site: (key) => siteFor(key), siteKey: siteKeyFor, siteBuilt,
    active: () => (activeBuild ? { id: activeBuild.def.id, name: activeBuild.def.name, t: activeBuild.t, dur: activeBuild.dur, house: activeBuild.house, site: { ...activeBuild.site } } : null),
    distance: () => (activeBuild ? player.position.distanceTo(activeBuild.interact.pos) : null),
    placement: () => (placement ? { id: placement.def.id, key: placement.key, valid: placement.valid, why: placement.why } : null),
    placeAt: (lat, lon) => placeSiteAt(lat, lon), cancel: () => cancelPlacement(),
    start: (id) => {
      const b = BUILD_DEFS.find((x) => x.id === id);
      if (!b) return false;
      if (!buildOpen) openBuild();
      return doBuild(b);
    },
    finish: () => finishBuildTask(),
  },
  makeVillager,
  telegraph: { set: setTelegraph, clear: clearTelegraph, get: () => Weather.telegraph },
  weatherSeed: { forecast: seededForecast, daySeed, roll: rollForecast, seed: () => Life.seed },
  prey: Prey, spawnPrey, huntPrey, killPrey, attackPrey, overnightTech, craftLeather, preyInfo: PREY_INFO,
  wildlife: { prey: Prey, caps: PREY_CAP, overnight: overnightWildlife, farmOvernight: overnightAnimals, revive: reviveAmbient },
  artifacts: { list: ARTIFACTS, claimed: ArtifactState.claimed, count: () => ArtifactState.count, claim: claimArtifact, refresh: refreshArtifactVisuals },
  seaLife: SEA_LIFE,
  travellers: Travellers, spawnTraveller, overnightTravellers, resolveTraveller,
  threat: { scale: threatScale, level: () => threatLevel, gainXp: (n) => onGainXp(n, player.position.clone()) },
  ambient: { list: ambientWanderers, hunt: huntAmbient, kill: killAmbient },
  fog: { reveal: (la, lo) => fogReveal(la, lo, true), reset: fogClearMask, points: () => fogPoints.length, circles: fogSnapshot },
  fishing: { zones: FISH_ZONES, species: FISH_TYPES, zoneAt: (lat, lon) => fishZoneAt(latLonToVec3(lat, lon, 0).normalize()), book: () => Life.fishBook, cast: (id) => fishFrom('sea', id), game: FishGame, startGame: startFishGame, tapGame: fishGameTap, landFish, closeGame: closeFishGame },
  bounties: { list: BOUNTIES, claimed: BountyClaimed, open: openBounty, claim: claimBounty, render: renderBounty, wanted: WANTED, claimWanted,
    daily: { list: () => Life.dailyContracts, defs: DAILY_DEFS, generate: genDailyContracts, progress: dailyProgress, claim: claimDaily, overnight: overnightContracts } },
  retire: { ready: hearthRetireReady, go: retireToHeir },
  reputation: { value: () => Threats.reputation || 0, tier: repTier, rebate: reputationRebate },
  sfx: { log: sfxLog, weather: weatherSound, footstep: sfxFootstep, swim: sfxSwim, row: sfxRow, swing: sfxSwing, hit: sfxHit, hurt: sfxHurt, bird: sfxBird, roar: sfxRoar, croc: sfxCroc, bear: sfxBear, wolf: sfxWolfHowl, whale: sfxWhale, dolphin: sfxDolphin, shark: sfxShark, orca: sfxOrca, traveller: sfxTraveller, motif: sfxMotif },
  waypoint: { dropAt: (lat, lon) => { const n = latLonToVec3(lat, lon, 0).normalize(); placeWaypoint(n.clone().multiplyScalar(R + heightFor(n))); }, toggle: toggleGlobePin, get: () => waypointPos ? waypointPos.toArray() : null },
  sim: { state: () => ({ on: Simulation.on, speed: Simulation.speed, plan: Simulation.plan }), start: (sp) => setSimulation(true, sp), stop: () => stopSimulation(), think: simThink },
  storage: { store: shelterStore, cap: storageCap, used: storageUsed, open: openStorage, close: closeStorage, deposit: depositItem, withdraw: withdrawItem, depositAll: depositAllItems, withdrawAll: withdrawAllItems },
  crates: { list: groundCrates, drop: dropCrate, spawn: spawnCrate, take: takeCrate, clear: clearAllCrates },
  chart: { percent: () => Chart.percent, fog: fogCompletion, check: checkChartMilestones, perks: applyChartPerks, milestones: () => ({ ...(Life.chartMilestones || {}) }) },
  legacy: { score: legacyScore, story: lifeStorySummary, parts: legacyScoreParts },
  journal: { open: toggleJournal, tab: (t) => { journalTab = t; renderJournal(); } },
  hero: { lod: refreshHeroLod, portrait: setHeroPortrait, level: () => player.userData.lodLevel, character: () => activeHeroKey, setCharacter: (k) => { if (HERO_CHARACTERS[k]) { settings.hero = k; persistSettings(); applySettings(); } }, list: () => Object.keys(HERO_CHARACTERS), swimming: () => !!player.userData.swimming, axeVisible: () => !!(player.userData.axe && player.userData.axe.visible), hammerVisible: () => !!(player.userData.hammer && player.userData.hammer.visible), buildHold: () => heroBuildHold, heldTool: () => currentChopPose().tool, meshes: () => player.userData.meshCount, drawCalls: () => renderer.info.render.calls, triangles: () => renderer.info.render.triangles, heroCalls: measureHeroDrawCalls, refreshTools: applyHeroToolGear,
    gear: () => ({ rod: !!player.userData.gear?.rod?.visible, saw: !!player.userData.gear?.sawTool?.visible, drill: !!player.userData.gear?.drillTool?.visible, holster: !!player.userData.gear?.holster?.visible, heat: !!player.userData.gear?.heatCloak?.visible, rifle: !!player.userData.gear?.rifleG?.visible, sling: !!player.userData.gear?.rifleG?.visible }) },
  nova: {
    lantern: () => !!(player.userData.starLantern && player.userData.starLantern.visible),
    lanternOn: () => !!player.userData.lanternOn,
    light: () => player.userData.lanternLight?.intensity || 0,
    clip: () => player.userData.starClip,
    sparkles: () => sparkles,
    sparkleVisible: () => sparkles.filter((s) => s.g.visible).length,
    starMats: () => player.userData.starMats,
    glbLoaded: () => !!player.userData.heroGlb?.loaded,
    glbFailed: () => !!player.userData.heroGlb?.failed,
    glbError: () => player.userData.heroGlb?.error || '',
    glbSource: () => player.userData.heroGlb?.source || 'procedural',
    glbClips: () => player.userData.heroGlb?.clips || [],
    glbState: () => player.userData.heroGlb?.state || '',
    glbBones: () => Object.keys(player.userData.heroGlb?.bones || {}),
    glbMeshes: () => player.userData.heroGlb?.meshCount || 0,
    glbAxeParent: () => player.userData.heroGlb?.axeParent || '',
    glbLanternParent: () => player.userData.heroGlb?.lanternParent || '',
    glbGearParents: () => player.userData.heroGlb?.gearParents || {},
    glbActionTime: (name) => player.userData.heroGlb?.actions?.[name]?.time || 0,
    proceduralVisible: () => !!player.userData.heroGlb?.procedural?.[0]?.visible,
  },
  openWorkshop, closeWorkshop, openAlmanac, closeAlmanac, openLoadout, closeLoadout,
  photo: (o) => { photoMode = o || null; if (o) camPos.copy(player.position).addScaledVector(facing, o.dist ?? 3.4); },
  pickAt: (x, y) => {
    const it = pickInteractableAt(x, y);
    return it ? { id: it.id, icon: cursorIconFor(it), label: cursorLabelFor(it), kind: it.kind } : null;
  },
  cursorInfo: () => ({ icon: cursorIconNow, shown: cursorShown }),
  cursorIconFor,
  anim: () => {
    const axe = player.userData.axe;
    const hp = new THREE.Vector3(), ap = new THREE.Vector3();
    player.worldToLocal(axe.getWorldPosition(ap));
    const head = axe.children.find((c) => c.geometry && c.geometry.type === 'ExtrudeGeometry');
    if (head) player.worldToLocal(head.getWorldPosition(hp));
    return {
      chopT, attackT, dashT, dashCd,
      armR: player.userData.armR.rotation.x, armL: player.userData.armL.rotation.x,
      elbowR: player.userData.elbowR.rotation.x, elbowL: player.userData.elbowL.rotation.x,
      wristR: player.userData.wristR.rotation.x, wristL: player.userData.wristL.rotation.x,
      torsoYaw: player.userData.torso.rotation.y,
      axe: [ap.x, ap.y, ap.z].map((v) => +v.toFixed(2)),
      head: [hp.x, hp.y, hp.z].map((v) => +v.toFixed(2)),
    };
  },
  camera,
  scene,
  renderer,
});
// Live read-only views (defineProperties - NOT inside assign, which would freeze values)
Object.defineProperties(window.__lp, {
  playerDead: { get() { return playerDead; } },
  paused: { get() { return paused; } },
  started: { get() { return started; } },
  activeSlot: { get() { return activeSlot; } },
  dog: { get() { return dogEnt; } },
});

 // ---------- input ----------
const keys = {};
addEventListener('keydown', (e) => {
  if (['Space', 'Tab', 'KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyQ', 'KeyE', 'KeyM', 'KeyP', 'KeyV', 'KeyF', 'KeyR', 'KeyH', 'KeyJ', 'KeyK', 'KeyN', 'KeyL', 'KeyX', 'KeyB', 'KeyC', 'Digit1', 'Digit2', 'Digit3', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.code)) e.preventDefault();
  keys[e.code] = true;
  if (['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.code)) {
    moveTargetN = null; // manual steering cancels click-to-move
    if (activeTask && !taskIsCombat(activeTask.interact)) clearAutoTask();
  }
  if (e.code === 'Escape') { handleEscape(); return; }
  if (!started || paused) return;
  if (e.code === 'KeyE' && !e.repeat && FishGame.active) { fishGameTap(); return; }
  if (e.code === 'KeyE' && !e.repeat && chopT > 0) { tryGatherTiming(); return; }
  if (e.code === 'KeyK') { workshopOpen ? closeWorkshop() : openWorkshop(); return; }
  if (e.code === 'KeyN') { almanacOpen ? closeAlmanac() : openAlmanac(); return; }
  if (e.code === 'KeyL') { loadoutOpen ? closeLoadout() : openLoadout(); return; }
  if (e.code === 'KeyB') { bountyOpen ? closeBounty() : openBounty(); return; }
  if (workshopOpen || almanacOpen || loadoutOpen || traitOpen || robberOpen || bountyOpen) return;
  if (e.code === 'KeyC' && !playerDead) { toggleThirdPersonView(); return; }
  if (e.code === 'Digit1' && !playerDead) { equipWeapon(Loadout.melee); return; }
  if (e.code === 'Tab' && !playerDead) { toggleWeapon(); return; }
  if (e.code === 'Digit2' && !playerDead) {
    if (Loadout.ranged) equipWeapon(Loadout.ranged);
    else toast('🎒 No ranged weapon equipped — open Loadout (L).');
    return;
  }
  if (e.code === 'Digit3' && !playerDead) {
    lampHeld = !lampHeld;
    toast(lampHeld ? '🏮 Star lantern in hand.' : '🏮 Star lantern stowed.');
    return;
  }
  if (e.code === 'KeyE' && !playerDead && !npcOpen && !buildOpen) {
    // RPG style: one press locks the nearby target and the hero does the whole job.
    const t = currentTarget || activeTask?.interact;
    if (t && setAutoTask(t)) return;
    if (currentTarget) (currentTarget.onUse || onUse)(currentTarget);
  }
  if (e.code === 'KeyQ' && !playerDead) { if (!e.repeat) tryDash(); return; }
  if (e.code === 'KeyF' && !playerDead) eatFood();
  if (e.code === 'KeyR' && !playerDead) useRemedy();
  if (e.code === 'KeyX' && !playerDead) { startReload(); return; }
  if (e.code === 'KeyH' && !playerDead && !npcOpen) { if (placement) cancelPlacement(); else buildOpen ? closeBuild() : openBuild(); }
  if (e.code === 'KeyM') toggleGlobe();
  if (e.code === 'KeyP') toggleGlobePin();
  if (e.code === 'KeyV' && !playerDead) { toggleStorageNearShelter(); return; }
  if (e.code === 'KeyJ') toggleJournal();
});
addEventListener('keyup', (e) => (keys[e.code] = false));
const clickRay = new THREE.Raycaster();

// ---------- context cursor: axe over trees, sword over predators, etc. ----------
const CURSOR_ICONS = {
  axe: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M7 20.5 15 11"/><path d="M12.5 3.6c3.4-.9 6.4.5 7.7 2.6-3 1.5-4.5 3.6-4.9 6.3-2.7-1.7-4.3-4.8-2.8-8.9Z" fill="currentColor" stroke="none"/></svg>`,
  pick: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M7 21 13 10.5"/><path d="M4.5 7.5c4.5-3.6 10.5-3.6 15 0-3.8 1-6 2.8-7 5.2-1-2.4-4-4.2-8-5.2Z" fill="currentColor" stroke="none"/></svg>`,
  sword: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 18 16.5 7.5"/><path d="M15.5 4 20 8.5 21.2 5.8 18.2 2.8Z" fill="currentColor" stroke="none"/><path d="M4.2 14.1 9.9 19.8"/><path d="M4.5 19.5 6.5 21.5"/></svg>`,
  berry: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 21V10"/><path d="M12 13c-4 0-6-2.7-6-5.5 3 0 6 2 6 5.5Z" fill="currentColor" stroke="none"/><circle cx="8.5" cy="7" r="2.1" fill="currentColor" stroke="none"/><circle cx="14.5" cy="5.8" r="2" fill="currentColor" stroke="none"/><circle cx="12" cy="9.8" r="1.9" fill="currentColor" stroke="none"/></svg>`,
  shears: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M7 4 17 16.5"/><path d="M17 4 7 16.5"/><circle cx="5" cy="19" r="2.5"/><circle cx="19" cy="19" r="2.5"/></svg>`,
  talk: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5h16v10.5H9l-4.5 4v-4H4Z" fill="currentColor" stroke="none" opacity=".9"/><circle cx="9" cy="10" r="1.1" fill="#13242f" stroke="none"/><circle cx="12" cy="10" r="1.1" fill="#13242f" stroke="none"/><circle cx="15" cy="10" r="1.1" fill="#13242f" stroke="none"/></svg>`,
  pot: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 10h14v6a4 4 0 0 1-4 4H9a4 4 0 0 1-4-4Z"/><path d="M3 10h18"/><path d="M9 6c0-1.2 1.2-1.2 1.2-2.4M13.5 6c0-1.2 1.2-1.2 1.2-2.4"/></svg>`,
  hammer: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M7 21 14 11.5"/><path d="M11.5 3.5 19 5.5 20.5 10.5 14.5 12 10.5 6Z" fill="currentColor" stroke="none"/></svg>`,
  rod: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 20.5C11 20 17 14 19 4.5"/><path d="M19 7v4.5a3.2 3.2 0 0 1-3.2 3.2H14"/><circle cx="13" cy="17" r="2.2"/></svg>`,
  oar: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 20 15 7"/><path d="M13.5 4.5c2.5-1.4 5.4-.6 6.5 1.2.9 1.6.1 3.7-1.8 5.2-2.3 1.8-5 1.3-6-.6-.8-1.6 0-4.1 1.3-5.8Z" fill="currentColor" stroke="none" opacity=".85"/></svg>`,
  star: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2.5c.7 5 3.8 8.1 8.8 8.8-5 .7-8.1 3.8-8.8 8.8-.7-5-3.8-8.1-8.8-8.8 5-.7 8.1-3.8 8.8-8.8Z" fill="currentColor" stroke="none"/></svg>`,
  seed: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 21V11"/><path d="M12 14c-3.5 0-6-2.5-6-6 3.5 0 6 2.5 6 6Z" fill="currentColor" stroke="none"/><path d="M12 11c0-3.5 2.5-6 6-6 0 3.5-2.5 6-6 6Z" fill="currentColor" stroke="none" opacity=".7"/></svg>`,
  water: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3c3.5 4.6 6 8 6 11.2A6 6 0 0 1 6 14.2C6 11 8.5 7.6 12 3Z" fill="currentColor" stroke="none" opacity=".9"/></svg>`,
  basket: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 10h16l-1.6 8.5a2 2 0 0 1-2 1.5H7.6a2 2 0 0 1-2-1.5Z"/><path d="M8 10 10 4M16 10 14 4M8 14v2M12 14v2M16 14v2"/></svg>`,
  moon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5Z" fill="currentColor" stroke="none"/></svg>`,
  paw: `<svg viewBox="0 0 24 24" fill="currentColor"><ellipse cx="7" cy="8" rx="2.1" ry="2.7"/><ellipse cx="12" cy="6.2" rx="2.1" ry="2.7"/><ellipse cx="17" cy="8" rx="2.1" ry="2.7"/><ellipse cx="19" cy="13.5" rx="1.9" ry="2.4"/><path d="M12 11c3.3 0 6 2.4 6 5.2 0 2.4-2 3.8-4.3 3.8-.8 0-1.3-.3-1.7-.3s-.9.3-1.7.3C8 20 6 18.6 6 16.2 6 13.4 8.7 11 12 11Z"/></svg>`,
  leaf: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 19C4 11 9 4 20 4c0 11-7 16-15 15Z" fill="currentColor" stroke="none" opacity=".9"/><path d="M6 18 14 10"/></svg>`,
  shell: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 21c-5 0-9-3.5-9-8 0-4 4-9 9-9s9 5 9 9c0 4.5-4 8-9 8Z" fill="currentColor" stroke="none" opacity=".85"/><path d="M12 20V6M8 19l3-11M16 19l-3-11" stroke="#13242f" stroke-width="1.4"/></svg>`,
  travel: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.5"/><ellipse cx="12" cy="12" rx="8.5" ry="3.2"/><path d="M12 3.5v17"/><circle cx="17" cy="7" r="1.3" fill="currentColor" stroke="none"/></svg>`,
};
const CURSOR_COLORS = {
  axe: '#ffd97a', pick: '#c9d6e0', sword: '#ff8787', berry: '#ff8fb3', shears: '#9df0a8',
  talk: '#9fdcff', pot: '#ffb35a', hammer: '#ffd97a', rod: '#9fdcff', oar: '#9fdcff',
  star: '#ffe596', seed: '#9df0a8', water: '#7ad9ff', basket: '#ffd97a', moon: '#c9b8ff',
  paw: '#e7b653', leaf: '#7dff9a', shell: '#f7c8c8', travel: '#9fdcff',
};
function cursorIconFor(it) {
  if (!it) return null;
  if (it.bear) return it.bear.cub ? 'paw' : 'sword';
  if (it.ambient?.hunt?.apex) return 'sword';
  if (it.prey || it.ambient) return 'paw';
  if (it.wolf || it.robber) return 'sword';
  if (it.npc) return 'talk';
  if (it.node) {
    const t = it.node.type;
    if (t === 'wood') return 'axe';
    if (t === 'stone') return 'pick';
    if (t === 'food') return 'berry';
    if (t === 'wool') return 'shears';
    if (t === 'remedy') return 'leaf';
  }
  const id = it.id || '';
  if (id.startsWith('plot')) {
    const pi = parseInt(id.slice(4), 10);
    const p = Home.plots[pi];
    if (p && p.crop && p.growth >= 3) return 'basket';
    if (p && p.crop && !p.water) return 'water';
    return 'seed';
  }
  if (id.startsWith('animal')) return 'basket';
  if (id === 'home-bed') return 'moon';
  if (id === 'home-fire') return 'pot';
  if (id === 'home-well') return 'water';
  if (id === 'home-barn') return 'basket';
  if (id === 'home-door' || id === 'home-stall' || id === 'home-workshop') return 'hammer';
  if (id === 'skiff' || id === 'home-dock') return 'oar';
  if (id === 'fish' || id.startsWith('fishzone-')) return 'rod';
  if (id.startsWith('shell')) return 'shell';
  if (id === 'lagoon') return 'water';
  if (id === 'plant') return 'leaf';
  if (id === 'harvest') return 'basket';
  return 'star';
}
function cursorLabelFor(it) {
  if (!it) return '';
  if (it.node) return `${it.node.verb} ${it.node.name}`;
  if (it.bear) return it.bear.cub ? 'Shoo cub' : 'Fight bear';
  if (it.prey) return `Hunt ${it.prey.name}`;
  if (it.ambient?.hunt?.apex) return `Apex — keep distance (${it.ambient.hunt.name})`;
  if (it.ambient) return `Hunt ${it.ambient.hunt?.name || 'wildlife'}`;
  if (it.wolf) return 'Fight wolf';
  if (it.robber) return 'Confront robber';
  if (it.npc) return `Talk to ${it.npc.name}`;
  if (it.id && it.id.startsWith('plot')) return 'Tend plot';
  if (it.id && it.id.startsWith('animal')) return 'Visit livestock';
  if (it.id && it.id.startsWith('fishzone-')) return 'Fish here';
  if (it.id === 'home-dock') return 'Dock';
  const names = {
    flame: 'Tend flame', harvest: 'Tend harvest', oasis: 'Wake oasis', bell: 'Ring bell',
    light: 'Light beacon', scan: 'Scan volcano', aurora: 'Wake aurora', plant: 'Nurture sprout',
    fish: 'Fish here', skiff: 'Board skiff', lagoon: 'Wade in',
    'home-bed': 'Sleep', 'home-fire': 'Cook', 'home-well': 'Draw water',
    'home-door': 'Home', 'home-barn': 'Barn · feed herd', 'home-stall': 'Market',
    'home-workshop': 'Research & craft',
  };
  if (names[it.id]) return names[it.id];
  if ((it.id || '').startsWith('shell')) return 'Pocket shell';
  return (it.kind || 'Interact').replace(/^[^\w]+\s*/, '');
}
const cursorEl = document.getElementById('cursor');
const cursorIco = cursorEl && cursorEl.querySelector ? cursorEl.querySelector('.cursor-ico') : null;
const cursorLabelEl = cursorEl && cursorEl.querySelector ? cursorEl.querySelector('.cursor-label') : null;
let cursorX = 0, cursorY = 0, cursorDirty = false, cursorShown = false, cursorIconNow = null;
const _lastCursorCam = new THREE.Vector3();
const isTouchDevice = 'ontouchstart' in window;
function hideContextCursor() {
  cursorShown = false;
  if (cursorEl) { cursorEl.classList.remove('on', 'hot', 'dragging', 'aiming'); }
}
const _pickV = new THREE.Vector3(), _pickTop = new THREE.Vector3(), _pickUp = new THREE.Vector3();
function pickInteractableAt(x, y) {
  if (!started || paused || !interactables.length) return null;
  const W = innerWidth, H = innerHeight;
  let best = null, bestScore = 1e9;
  for (const it of interactables) {
    if (!it.pos) continue;
    if (it.bear && it.bear.dead) continue;
    if (it.wolf && it.wolf.hp <= 0) continue;
    _pickV.copy(it.pos).project(camera);
    if (_pickV.z > 1) continue;
    const sx = (_pickV.x * 0.5 + 0.5) * W, sy = (-_pickV.y * 0.5 + 0.5) * H;
    const px = Math.hypot(sx - x, sy - y);
    if (px > 130) continue;
    _pickUp.copy(it.pos).normalize();
    const hgt = it.node ? 3.0 : (it.bear || it.wolf ? 1.9 : 2.2);
    _pickTop.copy(it.pos).addScaledVector(_pickUp, hgt).project(camera);
    const ty = (-_pickTop.y * 0.5 + 0.5) * H;
    const rpx = Math.max(18, Math.abs(ty - sy) * 0.9 + 12);
    if (px > rpx) continue;
    if (px < bestScore) { bestScore = px; best = it; }
  }
  if (!best || !planetMesh) return best;
  // reject targets hidden behind the planet
  clickRay.setFromCamera({ x: (x / W) * 2 - 1, y: -(y / H) * 2 + 1 }, camera);
  const hit = clickRay.intersectObject(planetMesh, false)[0];
  if (hit && hit.distance < camera.position.distanceTo(best.pos) - 1.6) return null;
  return best;
}
function setCursorState(icon, label, color) {
  if (!cursorEl) return;
  cursorEl.classList.toggle('hot', !!icon);
  if (icon && icon !== cursorIconNow) {
    cursorIconNow = icon;
    if (cursorIco) cursorIco.innerHTML = CURSOR_ICONS[icon] || CURSOR_ICONS.star;
    if (cursorLabelEl) cursorLabelEl.textContent = label || '';
    cursorEl.style.setProperty('--cur', color || '#fdf2d0');
  } else if (icon && cursorLabelEl && cursorLabelEl.textContent !== (label || '')) {
    cursorLabelEl.textContent = label || '';
  }
  if (!icon) cursorIconNow = null;
}
function refreshContextCursor() {
  if (!cursorShown) return;
  if (placement) {
    setCursorState('hammer', placement.valid ? 'Place here' : (placement.why || 'Choose land'), placement.valid ? CURSOR_COLORS.hammer : '#ff8787');
    return;
  }
  if (globeMode) {
    clickRay.setFromCamera({ x: (cursorX / innerWidth) * 2 - 1, y: -(cursorY / innerHeight) * 2 + 1 }, camera);
    const hit = planetMesh ? clickRay.intersectObject(planetMesh, false)[0] : null;
    if (hit) setCursorState('travel', 'Fast travel', CURSOR_COLORS.travel);
    else setCursorState(null, '');
    return;
  }
  const it = pickInteractableAt(cursorX, cursorY);
  if (!it) { setCursorState(null, ''); return; }
  const icon = cursorIconFor(it);
  setCursorState(icon, cursorLabelFor(it), CURSOR_COLORS[icon] || '#fdf2d0');
}
addEventListener('pointermove', (e) => {
  cursorX = e.clientX; cursorY = e.clientY; cursorDirty = true;
  if (placement) updatePlacementGhost(cursorX, cursorY);
  const overWorld = e.target === canvas || e.target === document.body;
  const enabled = settings.cursor !== false && !isTouchDevice;
  if (overWorld && enabled && started && !paused) {
    cursorShown = true;
    if (cursorEl) {
      cursorEl.classList.add('on');
      cursorEl.style.transform = `translate3d(${cursorX}px, ${cursorY}px, 0)`;
      cursorEl.classList.toggle('dragging', dragging);
    }
  } else hideContextCursor();
});
document.addEventListener('pointerleave', hideContextCursor);
addEventListener('blur', hideContextCursor);

function clickToMove(x, y) {
  if (!planetMesh || !started || paused) return;
  // build placement: the next click on the ground chooses the site
  if (placement) { updatePlacementGhost(x, y); confirmPlacement(); return; }
  clickRay.setFromCamera({ x: (x / innerWidth) * 2 - 1, y: -(y / innerHeight) * 2 + 1 }, camera);
  // globe view: click a far shore to fast-travel there (the debug goto, now a feature)
  if (globeMode) {
    if (globePinMode) { dropWaypointAt(x, y); return; }
    const hits = clickRay.intersectObjects([planetMesh, ocean], false);
    if (!hits.length) return;
    const p = hits[0].point.clone().normalize();
    const lat = Math.asin(THREE.MathUtils.clamp(p.y, -1, 1)) / DEG;
    let lon = Math.atan2(p.z, p.x) / DEG;
    if (lon < 0) lon += 360;
    playerPos = p.clone().multiplyScalar(R + heightFor(p) + 0.1);
    moveDirSmooth.copy(latLonToVec3(lat, lon + 8, 0)).sub(playerPos);
    moveDirSmooth.addScaledVector(p, -moveDirSmooth.dot(p)).normalize();
    facing.copy(moveDirSmooth);
    lastBehind.copy(moveDirSmooth);
    burst(player.position.clone(), 0x9fdcff, 18, 2);
    chime(760);
    toast('🧭 Fast travel — the planet turns beneath you.');
    toggleGlobe();
    snapFollowCamera();
    renderStats();
    return;
  }
  // RPG priority: clicking a person, tree, beast, or wonder locks it as a task.
  const best = pickInteractableAt(x, y);
  if (best) {
    if (setAutoTask(best)) {
      burst(best.pos.clone(), 0x7dff9a, 6, 1.0);
      return;
    }
  }
  clearAutoTask();
  clickRay.setFromCamera({ x: (x / innerWidth) * 2 - 1, y: -(y / innerHeight) * 2 + 1 }, camera);
  const hits = clickRay.intersectObjects([planetMesh, ocean], false);
  if (!hits.length) return; // clicked the sky
  moveTargetN = hits[0].point.clone().normalize();
  burst(hits[0].point.clone(), 0xffffff, 8, 1.2); // ripple where you pointed
}
canvas.addEventListener('contextmenu', (e) => e.preventDefault());
canvas.addEventListener('pointerdown', (e) => {
  if (e.button === 2) {
    e.preventDefault();
    if (placement) { cancelPlacement(); return; }
    if (globeMode) { dropWaypointAt(e.clientX, e.clientY); return; }
    try { cursorEl?.classList.add('aiming'); } catch { /* noop */ }
    if (started && !paused && !playerDead) manualFire(e.clientX, e.clientY);
    return;
  }
  dragging = true; px = e.clientX; py = e.clientY; downX = e.clientX; downY = e.clientY; downT = performance.now(); downOnCanvas = true; ac();
});
addEventListener('pointerup', (e) => {
  try { cursorEl?.classList.remove('aiming'); } catch { /* noop */ }
  if (e.button === 2) return;
  dragging = false;
  if (downOnCanvas && Math.hypot(e.clientX - downX, e.clientY - downY) < 6 && performance.now() - downT < 500) clickToMove(e.clientX, e.clientY);
  downOnCanvas = false;
});
addEventListener('pointercancel', () => { try { cursorEl?.classList.remove('aiming'); } catch { /* noop */ } });
addEventListener('pointermove', (e) => {
  if (!dragging) return;
  const dx = e.clientX - px, dy = e.clientY - py;
  if (globeMode) {
    globeTheta -= dx * 0.006 * camFactor();
    globePhi = THREE.MathUtils.clamp(globePhi - dy * 0.005 * camFactor(), 0.08, Math.PI - 0.08);
    globeIdleAt = clock.elapsedTime;
    px = e.clientX; py = e.clientY;
    return;
  }
  const yawDelta = dx * 0.005 * camFactor();
  orbitPitch += dy * 0.005 * camFactor();
  orbitPitch = THREE.MathUtils.clamp(orbitPitch, -0.5, 0.7);
  // Drag turns the traveler (not just the camera): rotate the shared heading
  // around the local surface normal so W stays straight-on-screen. Rotating
  // only the camera offset would feed back into steering and spiral.
  try {
    const n0 = (inBoat ? boatN : playerPos).clone().normalize();
    moveDirSmooth.applyAxisAngle(n0, yawDelta);
    moveDirSmooth.addScaledVector(n0, -moveDirSmooth.dot(n0));
    if (moveDirSmooth.lengthSq() > 1e-6) moveDirSmooth.normalize();
    facing.applyAxisAngle(n0, yawDelta);
    facing.addScaledVector(n0, -facing.dot(n0));
    if (facing.lengthSq() > 1e-6) facing.normalize();
    lastBehind.applyAxisAngle(n0, yawDelta);
    lastBehind.addScaledVector(n0, -lastBehind.dot(n0));
    if (lastBehind.lengthSq() > 1e-6) lastBehind.normalize();
    if (inBoat) {
      boatHeading.applyAxisAngle(n0, yawDelta);
      boatHeading.addScaledVector(n0, -boatHeading.dot(n0));
      if (boatHeading.lengthSq() > 1e-6) boatHeading.normalize();
    }
  } catch { /* heading not ready yet */ }
  px = e.clientX; py = e.clientY;
});
addEventListener('wheel', (e) => {
  if (!started || paused) return;
  if (e.target !== canvas && e.target !== document.body) return;
  e.preventDefault();
  const dz = Math.exp(THREE.MathUtils.clamp(e.deltaY, -120, 120) * 0.0017);
  if (globeMode) globeZoom = THREE.MathUtils.clamp(globeZoom * dz, 0.72, 1.6);
  else {
    followZoomScale = THREE.MathUtils.clamp(followZoomScale * dz, 0.7, 2.0);
    applyFollowZoom();
  }
  globeIdleAt = clock.elapsedTime;
}, { passive: false });
// ---------- touch controls (joystick + buttons, touch devices only) ----------
const touchMove = { x: 0, y: 0 };
if ('ontouchstart' in window) {
  document.body.classList.add('touch');
  const stick = document.getElementById('stick');
  const knob = document.getElementById('stick-knob');
  let stickId = null;
  const setKnob = (dx, dy) => { knob.style.transform = `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px))`; };
  const drive = (e) => {
    const r = stick.getBoundingClientRect();
    let dx = e.clientX - (r.left + r.width / 2), dy = e.clientY - (r.top + r.height / 2);
    const len = Math.hypot(dx, dy), max = 45;
    if (len > max) { dx = (dx / len) * max; dy = (dy / len) * max; }
    touchMove.x = dx / max; touchMove.y = dy / max;
    setKnob(dx, dy);
  };
  stick.addEventListener('pointerdown', (e) => { stickId = e.pointerId; try { stick.setPointerCapture(stickId); } catch { /* noop */ } drive(e); e.preventDefault(); });
  stick.addEventListener('pointermove', (e) => { if (e.pointerId === stickId) drive(e); });
  const release = (e) => { if (e.pointerId === stickId) { stickId = null; touchMove.x = 0; touchMove.y = 0; setKnob(0, 0); } };
  stick.addEventListener('pointerup', release);
  stick.addEventListener('pointercancel', release);
  const hold = (id, down, up) => {
    const b = document.getElementById(id);
    b.addEventListener('pointerdown', (e) => { e.preventDefault(); down(); });
    if (up) { b.addEventListener('pointerup', up); b.addEventListener('pointercancel', up); }
  };
  hold('btn-act', () => {
    if (!started || paused || npcOpen || buildOpen) return;
    const t = currentTarget || activeTask?.interact;
    if (t && setAutoTask(t)) return;
    if (currentTarget) (currentTarget.onUse || onUse)(currentTarget);
  });
  hold('btn-hop', () => { if (started && !paused) keys.Space = true; }, () => (keys.Space = false));
  hold('btn-eat', () => { if (started && !paused) eatFood(); });
  hold('btn-heal', () => { if (started && !paused) useRemedy(); });
  hold('btn-run', () => { if (started && !paused) keys.ShiftLeft = true; }, () => (keys.ShiftLeft = false));
}
let globeMode = false;
// Reference-style orbit camera state: globe drag/zoom, and a follow distance
// that matches the demo's wide diorama framing (planet radius × ~0.9).
let globeTheta = -0.42, globePhi = 0.9, globeZoom = 1;
let globeIdleAt = 0;
function globeDistance() {
  // Pull back on portrait screens so the whole sphere fits across the width.
  return R * 3.1 * globeZoom * Math.max(1, 1 / camera.aspect);
}
let thirdPerson = false; // C: Tomb Raider-style over-the-shoulder chase camera
function toggleThirdPersonView() {
  thirdPerson = !thirdPerson;
  if (thirdPerson && globeMode) globeMode = false;
  // give the camera a clean starting angle when entering the low chase view
  if (thirdPerson) orbitPitch = Math.min(0.2, Math.max(-0.2, orbitPitch));
  toast(thirdPerson ? '🎥 Third-person camera — drag to look around' : '🎥 Tactical camera');
}
let photoMode = null; // { dist, height, side, aim } — QA portrait camera
let waypointN = null, waypointPos = null, waypointG = null, globePinMode = false;
function makeWaypointBeacon() {
  const g = new THREE.Group();
  const ringM = new THREE.MeshBasicMaterial({ color: 0x9fdcff, transparent: true, opacity: 0.8, depthWrite: false, side: THREE.DoubleSide });
  const ring = new THREE.Mesh(new THREE.TorusGeometry(0.62, 0.045, 6, 24).rotateX(Math.PI / 2), ringM);
  g.add(ring);
  const beamM = new THREE.MeshBasicMaterial({ color: 0x9fdcff, transparent: true, opacity: 0.28, depthWrite: false });
  const beam = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.11, 2.7, 6), beamM);
  beam.position.y = 1.35; g.add(beam);
  const tipM = new THREE.MeshStandardMaterial({ color: 0x9fdcff, emissive: 0x3d9fce, emissiveIntensity: 1.8 });
  const tip = new THREE.Mesh(new THREE.OctahedronGeometry(0.16, 0), tipM);
  tip.position.y = 2.8; g.add(tip);
  const glowM = new THREE.SpriteMaterial({ map: makeGlowTexture(), color: 0x9fdcff, transparent: true, opacity: 0.5, depthWrite: false, blending: THREE.AdditiveBlending });
  const glow = new THREE.Sprite(glowM); glow.position.y = 2.8; glow.scale.setScalar(1.2); g.add(glow);
  g.visible = false; scene.add(g);
  waypointG = { g, ring, beam, tip, glow, ringM, beamM };
  return g;
}
function placeWaypoint(p) {
  const n = p.clone().normalize();
  waypointN = n.clone();
  waypointPos = n.clone().multiplyScalar(R + Math.max(heightFor(n), 0.12) + 0.1);
  if (!waypointG) makeWaypointBeacon();
  waypointG.g.position.copy(waypointPos);
  orientOnSphere(waypointG.g, waypointPos, 0);
  waypointG.g.visible = true;
  const dist = Math.round(player.position.distanceTo(waypointPos));
  const chip = document.getElementById('waypoint-chip');
  if (chip) {
    chip.classList.remove('hidden');
    const d = document.getElementById('waypoint-dist'); if (d) d.textContent = `${dist}m`;
    const dir = document.getElementById('waypoint-dir'); if (dir) dir.textContent = compassTo(waypointPos);
  }
  toast(`📍 Waypoint pinned — ${dist}m ${compassTo(waypointPos)}. Right-click the globe to move it.`);
  chime(720);
}
function dropWaypointAt(x, y) {
  if (!planetMesh) return false;
  clickRay.setFromCamera({ x: (x / innerWidth) * 2 - 1, y: -(y / innerHeight) * 2 + 1 }, camera);
  const hits = clickRay.intersectObjects([planetMesh, ocean], false);
  if (!hits.length) return false;
  placeWaypoint(hits[0].point);
  return true;
}
function toggleGlobePin() {
  globePinMode = !globePinMode;
  if (globePinMode && !globeMode) toggleGlobe();
  toast(globePinMode ? '📍 Pin mode — left-click the globe to drop a waypoint.' : '📍 Pin mode off — globe clicks fast-travel again.');
  chime(globePinMode ? 760 : 420);
}
tickers.push((t, dt) => {
  if (!waypointG || !waypointPos) return;
  const pulse = 1 + Math.sin(t * 3.2) * 0.12;
  waypointG.ring.scale.setScalar(pulse);
  waypointG.ringM.opacity = 0.55 + Math.sin(t * 3.2) * 0.2;
  waypointG.glow.material.opacity = 0.38 + Math.sin(t * 2.1) * 0.12;
  waypointG.tip.rotation.y = t * 1.4;
  const chip = document.getElementById('waypoint-chip');
  if (chip) {
    chip.classList.remove('hidden');
    const dist = Math.round(player.position.distanceTo(waypointPos));
    const distEl = document.getElementById('waypoint-dist');
    const dirEl = document.getElementById('waypoint-dir');
    if (distEl) distEl.textContent = `${dist}m`;
    if (dirEl) dirEl.textContent = compassTo(waypointPos);
  }
});
function toggleGlobe() {
  globeMode = !globeMode;
  if (globeMode) {
    // Start over the traveler's own patch of the planet, like the reference.
    const n0 = playerPos.clone().normalize();
    globeTheta = Math.atan2(n0.x, n0.z);
    globePhi = Math.acos(THREE.MathUtils.clamp(n0.y, -0.95, 0.95));
    globeIdleAt = clock.elapsedTime;
  }
  toast(globeMode ? '🌐 Globe view — the patchwork planet' : '🧭 Back to traveler view');
}
document.getElementById('btn-globe').onclick = toggleGlobe;
document.getElementById('btn-workshop').onclick = () => (workshopOpen ? closeWorkshop() : openWorkshop());
document.getElementById('btn-almanac').onclick = () => (almanacOpen ? closeAlmanac() : openAlmanac());
document.getElementById('btn-loadout').onclick = () => (loadoutOpen ? closeLoadout() : openLoadout());
document.getElementById('btn-bounty').onclick = () => (bountyOpen ? closeBounty() : openBounty());
document.getElementById('btn-close-bounty').onclick = closeBounty;
document.getElementById('btn-bounty-leave').onclick = closeBounty;
document.getElementById('card-begin').onclick = closeChapterCard;
document.getElementById('btn-permadeath').onclick = () => {
  document.getElementById('gameover').classList.add('hidden');
  showTitle();
};
for (const [id, fn] of [['tree-zoom-in', () => treeZoom(0.8)], ['tree-zoom-out', () => treeZoom(1.25)], ['tree-reset', () => treeReset()]]) {
  const el = document.getElementById(id);
  if (el) el.onclick = fn;
}
document.getElementById('btn-close-workshop').onclick = closeWorkshop;
document.getElementById('btn-workshop-leave').onclick = closeWorkshop;
document.getElementById('btn-close-almanac').onclick = closeAlmanac;
document.getElementById('btn-almanac-leave').onclick = closeAlmanac;
document.getElementById('btn-close-loadout').onclick = closeLoadout;
document.getElementById('btn-loadout-leave').onclick = closeLoadout;
document.getElementById('btn-close-robber').onclick = closeRobber;
for (const b of qsa('#journal-tabs .jtab')) {
  b.onclick = () => { journalTab = b.dataset.tab || 'story'; renderJournal(); };
}
for (const id of ['workshop-overlay', 'almanac-overlay', 'loadout-overlay']) {
  const el = document.getElementById(id);
  if (el) el.addEventListener('pointerdown', (e) => { if (e.target.id === id) { closeWorkshop(); closeAlmanac(); closeLoadout(); } });
}
document.getElementById('btn-sound').onclick = () => {
  settings.sound = !settings.sound;
  persistSettings(); applySettings();
  toast(settings.sound ? 'Sound on — wind and bells' : 'Sound off');
};
document.getElementById('btn-help').onclick = () => document.getElementById('help-overlay').classList.remove('hidden');
document.getElementById('btn-close-help').onclick = () => document.getElementById('help-overlay').classList.add('hidden');
document.getElementById('btn-close-journal').onclick = () => toggleJournal(false);
document.getElementById('wonder-tracker').onclick = () => toggleJournal();
document.getElementById('btn-pause').onclick = () => { if (started && !paused) openPause(); };
// title / pause / options / settings menus
document.getElementById('btn-continue').onclick = () => openSlots('load');
document.getElementById('btn-newgame').onclick = () => openSlots('new');
document.getElementById('btn-slot-back').onclick = () => {
  document.getElementById('slot-picker').classList.add('hidden');
  document.getElementById('title-buttons').classList.remove('hidden');
};
document.getElementById('btn-title-options').onclick = () => openOptions('title');
document.getElementById('btn-resume').onclick = () => resumeGame();
document.getElementById('btn-save').onclick = () => manualSave();
document.getElementById('btn-pause-options').onclick = () => openOptions('pause');
document.getElementById('btn-quit-title').onclick = () => quitToTitle();
document.getElementById('btn-options-controls').onclick = () => openControls();
document.getElementById('btn-options-settings').onclick = () => openSettings('options');
document.getElementById('btn-options-help').onclick = () => document.getElementById('help-overlay').classList.remove('hidden');
document.getElementById('btn-options-back').onclick = () => closeOptions();
document.getElementById('btn-close-controls').onclick = () => closeControls();
document.getElementById('btn-controls-back').onclick = () => closeControls();
document.getElementById('btn-close-settings').onclick = () => closeSettings();
document.getElementById('btn-settings-back').onclick = () => closeSettings();
document.getElementById('btn-settings-section-back').onclick = () => { settingsGroup = null; renderSettings(); };
for (const [id, close] of [['options-overlay', closeOptions], ['controls-overlay', closeControls]]) {
  const el = document.getElementById(id);
  if (el) el.addEventListener('pointerdown', (e) => { if (e.target.id === id) close(); });
}
document.getElementById('btn-erase-saves').onclick = (e) => {
  const b = e.currentTarget;
  if (!b.dataset.armed) { b.dataset.armed = '1'; renderSettings(); return; }
  delete b.dataset.armed;
  try {
    for (let i = 0; i < SLOT_COUNT; i++) localStorage.removeItem(slotKey(i));
    localStorage.removeItem(LEGACY_KEY);
  } catch { /* private mode */ }
  toast('🗑️ All saves erased. A clean horizon.');
  chime(200);
  renderSettings(); refreshTitleButtons();
  if (!document.getElementById('slot-picker').classList.contains('hidden')) renderSlots();
};
document.getElementById('btn-close-npc').onclick = () => closeTrade();
document.getElementById('btn-npc-leave').onclick = () => closeTrade();
document.getElementById('btn-close-build').onclick = () => closeBuild();
document.getElementById('btn-build-leave').onclick = () => closeBuild();
document.getElementById('place-cancel')?.addEventListener('click', () => cancelPlacement());
document.getElementById('build-overlay').addEventListener('pointerdown', (e) => {
  if (e.target.id === 'build-overlay') closeBuild();
});
document.getElementById('npc-overlay').addEventListener('pointerdown', (e) => {
  if (e.target.id === 'npc-overlay') closeTrade(); // click the backdrop to say farewell
});
// Help opens only via the ⚙ button, so the 3D planet is visible from the first frame.

// ---------- HUD refs ----------
const biomeCode = document.getElementById('biome-code');
const biomeName = document.getElementById('biome-name');
const biomeDesc = document.getElementById('biome-desc');
const biomeLabel = document.getElementById('biome-label');
let currentTarget = null, lastBiome = '';

// ---------- main loop ----------
const clock = new THREE.Clock();
let perfFrames = 0, perfStart = performance.now(), perfTuned = false, perfStarted = false;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  perfFrames = 0;
  perfStart = performance.now();
});
const camPos = new THREE.Vector3(), camLook = new THREE.Vector3();
const camUp = new THREE.Vector3(0, 1, 0); // smoothed up: world-Y in globe view, surface normal when following
const lastBehind = new THREE.Vector3(0, 0, 1); // smoothed behind-the-back follow direction
const tmpF = new THREE.Vector3(), tmpR = new THREE.Vector3(), tmpM = new THREE.Vector3(), axis = new THREE.Vector3();

// Hard snap for teleports/fast travel: the follow camera must not lerp across
// the planet (it can pass through an occluder box and freeze).
function snapFollowCamera() {
  const n0 = playerPos.clone().normalize();
  const f = moveDirSmooth.clone().addScaledVector(n0, -moveDirSmooth.dot(n0));
  if (f.lengthSq() < 1e-6) f.copy(lastBehind);
  if (f.lengthSq() < 1e-6) f.copy(V3(0, 0, 1));
  f.normalize();
  const dist = R * 0.914 * followZoom;
  camPos.copy(playerPos).addScaledVector(f, -Math.cos(0.88) * dist).addScaledVector(n0, Math.sin(0.88) * dist);
  camLook.copy(playerPos).addScaledVector(n0, 1.2);
  camUp.copy(n0);
  camera.position.copy(camPos);
  camera.up.copy(n0);
  camera.lookAt(camLook);
}

function updateBoatControl(dt) {
  const n = boatN.clone().normalize();
  // Straight-line helm: derive the basis from the heading itself, never add a
  // per-frame yaw offset here (that fed back into boatHeading and spiralled).
  // Drag-to-turn rotates boatHeading directly in the pointer handler.
  tmpF.copy(boatHeading).addScaledVector(n, -boatHeading.dot(n));
  if (tmpF.lengthSq() < 0.01) tmpF.copy(lastBehind);
  else tmpF.normalize();
  tmpR.crossVectors(tmpF, n).normalize();
  let ix = 0, iz = 0;
  if (keys.KeyW || keys.ArrowUp) iz += 1; if (keys.KeyS || keys.ArrowDown) iz -= 1;
  if (keys.KeyA || keys.ArrowLeft) ix -= 1; if (keys.KeyD || keys.ArrowRight) ix += 1;
  let jx = touchMove.x, jy = touchMove.y;
  if (Math.hypot(jx, jy) < 0.15) { jx = 0; jy = 0; }
  ix += jx; iz += -jy;
  if (jx || jy) moveTargetN = null;
  const trimmed = (keys.ShiftLeft || keys.ShiftRight) && meters.energy > 0;
  if (!trimmed) meters.energy = Math.min(100, meters.energy + 4.5 * dt);
  swimSink = Math.max(0, swimSink - dt * 2.5); swimWarnStage = 0; drownTickT = 0;
  const craftSpeed = craftMode === 'dock' ? (Home.boat ? 7.4 : 3.6) : 5.4;
  let speed = craftSpeed * (trimmed ? 1.4 : 1) * moraleSpeed() * (meters.hunger <= 0 ? 0.82 : 1) * (Buffs.day === Life.day && Buffs.speed ? 1.1 : 1);
  if (meters.energy <= 0) speed *= 0.55;
  let moved = false;
  if (ix || iz) {
    tmpM.set(0, 0, 0).addScaledVector(tmpF, iz).addScaledVector(tmpR, ix).normalize();
    axis.crossVectors(n, tmpM).normalize();
    const next = boatN.clone().applyAxisAngle(axis, (speed * dt) / R).normalize();
    if (heightFor(next) < 0.12) { boatN.copy(next); moved = true; }
    else moveTargetN = null; // keel scrapes the shallows: turn back to open water
    boatHeading.lerp(tmpM, 1 - Math.exp(-4.5 * dt));
    boatHeading.addScaledVector(n, -boatHeading.dot(n));
    if (boatHeading.lengthSq() > 1e-6) boatHeading.normalize();
    facing.lerp(tmpM, 1 - Math.exp(-10 * dt)).normalize();
    moveDirSmooth.lerp(boatHeading, 1 - Math.exp(-6 * dt));
    moveDirSmooth.addScaledVector(n, -moveDirSmooth.dot(n));
    if (moveDirSmooth.lengthSq() > 1e-6) moveDirSmooth.normalize();
  } else if (moveTargetN) {
    if (heightFor(moveTargetN) >= 0.12) moveTargetN = null;
    else {
      const ang = n.angleTo(moveTargetN);
      if (ang < 1.4 / R) moveTargetN = null;
      else {
        axis.crossVectors(n, moveTargetN);
        if (axis.lengthSq() < 1e-8) moveTargetN = null;
        else {
          axis.normalize();
          tmpM.crossVectors(axis, n).normalize();
          const next = boatN.clone().applyAxisAngle(axis, Math.min((speed * dt) / R, ang)).normalize();
          if (heightFor(next) < 0.12) { boatN.copy(next); moved = true; }
          else moveTargetN = null;
          boatHeading.lerp(tmpM, 1 - Math.exp(-4.5 * dt));
          boatHeading.addScaledVector(n, -boatHeading.dot(n));
          if (boatHeading.lengthSq() > 1e-6) boatHeading.normalize();
          moveDirSmooth.lerp(boatHeading, 1 - Math.exp(-6 * dt));
          moveDirSmooth.addScaledVector(n, -moveDirSmooth.dot(n));
          if (moveDirSmooth.lengthSq() > 1e-6) moveDirSmooth.normalize();
        }
      }
    }
  }
  const nn = boatN.clone();
  const bob = boatBob(clock.elapsedTime);
  playerPos.copy(nn).multiplyScalar(R + 0.64 + bob);
  player.position.copy(playerPos);
  if (trimmed && moved) meters.energy = Math.max(0, meters.energy - 1.5 * dt);
  else if (!(ix || iz)) meters.energy = Math.min(100, meters.energy + 7 * dt);
  coldTick(dt, nn);
  meterAlerts();
  renderStats();
  if (moved && clock.elapsedTime - (updateBoatControl._wakeT || 0) > 0.6) {
    updateBoatControl._wakeT = clock.elapsedTime;
    const wake = player.position.clone().addScaledVector(nn, -0.1);
    burst(wake, 0x9fdcff, 5, 1.3);
    sfxRow();
  }
  return nn;
}

function blockLavaMovement() {
  const flow = (typeof hazardProps !== 'undefined' && hazardProps && hazardProps.flow) ? hazardProps.flow : null;
  if (!flow || !flow.length) return false;
  const n = playerPos.clone().normalize();
  let lavaToastT = player.userData._lavaToast || 0;
  for (const cell of flow) {
    if (!cell.mesh) continue;
    const to = playerPos.clone().sub(cell.mesh.position);
    to.addScaledVector(n, -to.dot(n));
    const d = to.length();
    if (d > 1.7) continue;
    let dir = to;
    if (d < 1e-3) {
      dir = playerPos.clone().sub(cell.pos || cell.mesh.position);
      dir.addScaledVector(n, -dir.dot(n));
    }
    if (dir.lengthSq() < 1e-6) dir = V3(1, 0, 0);
    dir.normalize();
    let np = cell.mesh.position.clone().normalize().addScaledVector(dir, 1.9 / R).normalize();
    playerPos.copy(np).multiplyScalar(R + heightFor(np) + 0.1);
    moveTargetN = null;
    const now = performance.now();
    if (now - lavaToastT > 1500) {
      player.userData._lavaToast = now;
      toast('🌋 The lava flow blocks the way — go around.');
    }
    return true;
  }
  return false;
}
function updatePlayer(dt) {
  const n = playerPos.clone().normalize();
  if (playerDead) {
    // fallen: stay where death found you while the game-over card shows
    const nn0 = playerPos.clone().normalize();
    player.position.copy(nn0).multiplyScalar(R + heightFor(nn0) + 0.1);
    player.rotation.z += dt * 0.4; // crumple gently
    return nn0;
  }
  if (inBoat) return updateBoatControl(dt);
  // Straight-line walk: steer from the heading itself with no per-frame yaw
  // offset. The old code rotated the smoothed heading by orbitYaw every frame
  // then lerped the heading toward that rotated vector — a feedback loop, so
  // holding W with any camera offset walked you in a circle.
  // Drag-to-turn rotates the heading directly (see pointermove).
  tmpF.copy(moveDirSmooth).addScaledVector(n, -moveDirSmooth.dot(n));
  if (tmpF.lengthSq() < 0.01) tmpF.copy(lastBehind); // mid-flip: hold last good heading
  else tmpF.normalize();
  tmpR.crossVectors(tmpF, n).normalize();
  let ix = 0, iz = 0;
  if (keys.KeyW || keys.ArrowUp) iz += 1; if (keys.KeyS || keys.ArrowDown) iz -= 1;
  if (keys.KeyA || keys.ArrowLeft) ix -= 1; if (keys.KeyD || keys.ArrowRight) ix += 1;
  // touch joystick feeds the same axes (analog)
  let jx = touchMove.x, jy = touchMove.y;
  if (Math.hypot(jx, jy) < 0.15) { jx = 0; jy = 0; }
  ix += jx; iz += -jy;
  if (jx || jy) moveTargetN = null; // joystick steers, cancels click-to-move
  if (jx || jy) { if (activeTask && !taskIsCombat(activeTask.interact)) clearAutoTask(); }
  const running = (keys.ShiftLeft || keys.ShiftRight) && meters.energy > 0 ? 1.7 : 1;
  const waterH = heightFor(n);
  const waterDepth = 0.12 - waterH;
  const wading = waterDepth > 0.02 && waterDepth <= 0.38;
  const swimming = waterDepth > 0.38;
  const inWater = wading || swimming;
  player.userData.inWater = inWater;
  player.userData.wading = wading;
  player.userData.swimming = swimming;
  let speed = (swimming ? 3.8 : wading ? 3.6 : 6.2) * running * moraleSpeed() * (meters.hunger <= 0 ? 0.8 : 1) * (RPG.perkRun || 1) * Chart.speed * (Buffs.day === Life.day && Buffs.speed ? 1.1 : 1);
  if (swimming) {
    if (meters.energy <= 0) speed *= 0.30;
    else if (meters.energy <= 15) speed *= 0.55;
  } else if (meters.energy <= 0) {
    speed *= 0.5; // exhausted on land: trudge; eat (F) or stand still to recover
  }
  // dash: a short Fleetfoot tumble with i-frames, on a cooldown
  if (dashCd > 0) dashCd -= dt;
  if (dashIFrames > 0) dashIFrames -= dt;
  if (critBuff < 0) critBuff = 0;
  if (dashT > 0) {
    dashT -= dt;
    axis.crossVectors(n, dashDir).normalize();
    if (axis.lengthSq() > 1e-6) playerPos.applyAxisAngle(axis, ((speed * 2.6 + 6) * dt) / R);
    facing.lerp(dashDir, 1 - Math.exp(-14 * dt)).normalize();
    moveDirSmooth.lerp(dashDir, 1 - Math.exp(-10 * dt));
    if ((dashT * 10 | 0) % 2 === 0) burst(player.position.clone(), 0xffffff, 2, 0.8);
  }
  let autoMove = false;
  if (ix || iz) {
    tmpM.set(0, 0, 0).addScaledVector(tmpF, iz).addScaledVector(tmpR, ix).normalize();
    axis.crossVectors(n, tmpM).normalize();
    playerPos.applyAxisAngle(axis, (speed * dt) / R);
    // S reverses the walk like any other turn: the mesh swings around fast
    // (no 180° pop) and the camera trails behind exactly once, with nothing
    // steering off its mid-swing motion.
    facing.lerp(tmpM, 1 - Math.exp(-12 * dt)).normalize();
    moveDirSmooth.lerp(tmpM, 1 - Math.exp(-8 * dt));
    if (moveDirSmooth.lengthSq() < 1e-6) moveDirSmooth.copy(tmpM); // never collapse mid-flip
    else moveDirSmooth.addScaledVector(n, -moveDirSmooth.dot(n)).normalize();
  } else if (moveTargetN) {
    // click-to-move: step along the great circle toward the target, then stop
    const ang = n.angleTo(moveTargetN);
    if (ang < 1.4 / R) moveTargetN = null;
    else {
      autoMove = true;
      axis.crossVectors(n, moveTargetN).normalize();
      playerPos.applyAxisAngle(axis, Math.min((speed * dt) / R, ang));
      tmpM.crossVectors(axis, n).normalize();
      facing.lerp(tmpM, 1 - Math.exp(-12 * dt)).normalize();
      moveDirSmooth.lerp(tmpM, 1 - Math.exp(-8 * dt));
      if (moveDirSmooth.lengthSq() < 1e-6) moveDirSmooth.copy(tmpM);
      else moveDirSmooth.addScaledVector(n, -moveDirSmooth.dot(n)).normalize();
    }
  }
  // hop (disabled while swimming in deep water)
  if (keys.Space && !swimming && hopH <= 0.01 && playerVel <= 0) playerVel = 5.2;
  playerVel -= 14 * dt;
  hopH += playerVel * dt;
  if (hopH < 0) { hopH = 0; playerVel = 0; }
  // RPG auto-action: walk into range, then work/fight on cooldown
  heroBuildHold = !!(activeTask && taskIsBuild(activeTask.interact));
  try { updateAutoTask(dt); } catch { /* noop */ }
  try { if (blockLavaMovement()) { clearAutoTask(); } } catch { /* no hazard */ }
  // target ring pulse
  try {
    if (targetRing.visible) {
      const s = 1 + Math.sin(performance.now() * 0.006) * 0.12;
      targetRing.scale.set(s, 1, s);
    }
  } catch { /* noop */ }
  const nn = playerPos.clone().normalize();
  const sprinting = !!(ix || iz) && (keys.ShiftLeft || keys.ShiftRight) && meters.energy > 0;
  // Swimming fatigue, sinking & drowning in deep water
  if (swimming && !playerDead) {
    const drainRate = (sprinting ? 9.5 : (ix || iz || autoMove) ? 6.5 : 3.5) * Chart.stamina;
    meters.energy = Math.max(0, meters.energy - drainRate * dt);
    if (meters.energy <= 40 && swimWarnStage < 1) {
      swimWarnStage = 1;
      toast('🌊 Your arms grow heavy — swim to land or find a boat!');
    }
    if (meters.energy <= 15 && swimWarnStage < 2) {
      swimWarnStage = 2;
      toast('🫧 Exhausted! You’re starting to sink — reach shore or a boat NOW!');
    }
    if (meters.energy <= 15 && meters.energy > 0 && Math.random() < dt * 2.5) {
      burst(player.position.clone().addScaledVector(nn, 0.35), 0xd9f2ff, 3, 0.7);
    }
    if (meters.energy <= 0) {
      swimSink = Math.min(1, swimSink + dt * 0.28);
      drownTickT += dt;
      if (drownTickT >= 0.65) {
        drownTickT = 0;
        burst(player.position.clone().addScaledVector(nn, 0.45), 0xd9f2ff, 7, 1.1);
        lastDamageCause = 'drowning';
        lastDamageCauseAt = combatNow;
        lastDamageT = combatNow;
        meters.health = Math.max(0, meters.health - 16);
        flashDamage();
        sfxHurt();
        chime(150);
        if (meters.health <= 0) killPlayer();
      }
    } else {
      swimSink = Math.max(0, swimSink - dt * 1.5);
      drownTickT = 0;
    }
  } else {
    swimSink = Math.max(0, swimSink - dt * 2.5);
    swimWarnStage = 0;
    drownTickT = 0;
    if (sprinting) meters.energy = Math.max(0, meters.energy - 5 * dt * Chart.stamina);
    else if (!(ix || iz)) meters.energy = Math.min(100, meters.energy + (wading ? 4 : 7) * dt);
  }
  const surfH = swimming ? (0.12 - 0.56 - swimSink * 0.95) : wading ? (heightFor(nn) + 0.06 + hopH) : (heightFor(nn) + 0.1 + hopH);
  // footstep dust / wading splash: the world answers every step
  updatePlayer._dustT = (updatePlayer._dustT || 0) - dt;
  if ((ix || iz || autoMove) && updatePlayer._dustT <= 0) {
    updatePlayer._dustT = inWater ? 0.3 : 0.45;
    const feet = player.position.clone().addScaledVector(nn, inWater ? 0.1 : 0.05);
    burst(feet, inWater ? 0x9fdcff : 0xd9c9a8, inWater ? 6 : 3, inWater ? 1.2 : 0.6);
    if (swimming) sfxSwim(); else sfxFootstep(inWater ? 'water' : biomeAt(nn));
  }
  coldTick(dt, nn); // warmth buffer + seasonal cold (life-sim)
  meterAlerts();
  renderStats();
  player.position.copy(nn).multiplyScalar(R + surfH);
  // orient (+Z faces travel direction; backpack stays behind at -Z)
  const m = new THREE.Matrix4().lookAt(V3(0, 0, 0), facing.clone().negate(), nn);
  player.quaternion.setFromRotationMatrix(m);
  // bob — the GLB walk/run clips carry the stride, so the group stays planted
  // while moving (a wall-clock hop beats against the leg cycle and reads as
  // vibration). The procedural fallback keeps its livelier hop.
  const glbHero = !!player.userData.heroGlb?.loaded;
  const bobAmp = glbHero
    ? ((ix || iz || autoMove) ? 0 : 0.008)
    : ((ix || iz || autoMove) ? 0.12 : 0.03);
  player.position.addScaledVector(nn, Math.abs(Math.sin(performance.now() * 0.008)) * bobAmp);
  // lagoon splash while wading (flavor only)
  const lagoonD = player.position.distanceTo(lagoonCenter);
  if (lagoonD < 5) {
    if (!updatePlayer._t || performance.now() - updatePlayer._t > 2500) {
      updatePlayer._t = performance.now();
      burst(player.position.clone(), 0x54e0d0, 8, 1.5);
    }
  }
  return nn;
}

function updateCamera(dt, n) {
  if (photoMode) {
    // dev/QA portrait camera: orbit close to the hero without the follow rig
    const fwd = facing.clone().addScaledVector(n, -facing.dot(n));
    if (fwd.lengthSq() < 1e-6) fwd.copy(lastBehind);
    else fwd.normalize();
    const right = new THREE.Vector3().crossVectors(fwd, n).normalize();
    tmpM.copy(player.position)
      .addScaledVector(n, photoMode.height ?? 1.3)
      .addScaledVector(fwd, photoMode.dist ?? 3.4)
      .addScaledVector(right, photoMode.side ?? 0);
    camPos.lerp(tmpM, 1 - Math.exp(-14 * dt));
    camera.position.copy(camPos);
    camera.up.copy(n);
    camera.lookAt(player.position.clone().addScaledVector(n, photoMode.aim ?? 1.15));
    return;
  }
  if (globeMode) {
    // Slow idle orbit, like the reference; any drag resets the timer.
    if (!dragging && clock.elapsedTime - globeIdleAt > 14) globeTheta += dt * 0.009;
    tmpM.setFromSphericalCoords(globeDistance(), globePhi, globeTheta);
    camPos.lerp(tmpM, 1 - Math.exp(-5.2 * dt));
    camera.position.copy(camPos);
    camUp.lerp(UP, 1 - Math.exp(-5.2 * dt)).normalize();
    camera.up.copy(camUp);
    camera.lookAt(0, 0, 0);
    return;
  }
  if (thirdPerson) {
    // Tomb Raider-style chase: a high, pulled-back camera behind the shoulder.
    tmpF.copy(moveDirSmooth).addScaledVector(n, -moveDirSmooth.dot(n));
    if (tmpF.length() > 0.25) { tmpF.normalize(); lastBehind.copy(tmpF); }
    else tmpF.copy(lastBehind);
    tmpF.applyAxisAngle(n, orbitYaw);
    axis.crossVectors(tmpF, n).normalize(); // right
    const height = THREE.MathUtils.clamp(4.2 - orbitPitch * 1.4, 2.8, 6.0);
    const backDist = 9.5, shoulder = 1.1;
    tmpM.copy(player.position)
      .addScaledVector(n, height)
      .addScaledVector(tmpF, -backDist)
      .addScaledVector(axis, shoulder);
    // pull in if a building sits between the hero and the camera (ray from chest, not feet)
    tmpR.copy(tmpM).sub(player.position);
    const wantDist = tmpR.length();
    if (wantDist > 1e-4) {
      tmpR.multiplyScalar(1 / wantDist);
      camRay.set(player.position.clone().addScaledVector(n, 1.2), tmpR);
      camRay.far = wantDist;
      const hit = camRay.intersectObjects(occluders, true)[0];
      if (hit) tmpM.copy(player.position).addScaledVector(tmpR, Math.max(3.0, hit.distance - 0.45));
    }
    if (tmpM.length() < R + 0.9) tmpM.setLength(R + 0.9);
    if (pointInOccluder(tmpM)) {
      let s = wantDist;
      do {
        s -= 0.35;
        tmpM.copy(player.position).addScaledVector(tmpR, Math.max(s, 3.0));
      } while (s > 3.0 && pointInOccluder(tmpM));
    }
    // head-height look target, slightly ahead and over the shoulder
    tmpR.copy(player.position)
      .addScaledVector(n, 2.2)
      .addScaledVector(tmpF, 6.5)
      .addScaledVector(axis, shoulder * 0.35);
    axis.copy(camPos);
    camPos.lerp(tmpM, 1 - Math.exp(-11 * dt));
    if (camPos.lengthSq() < 1) camPos.copy(tmpM);
    if (pointInOccluder(camPos)) camPos.copy(axis);
    camera.position.copy(camPos);
    camLook.lerp(tmpR, 1 - Math.exp(-9 * dt));
    camUp.lerp(n, 1 - Math.exp(-9 * dt)).normalize();
    camera.up.copy(camUp);
    camera.lookAt(camLook.lengthSq() ? camLook : tmpR);
    if (camShake > 0.001) {
      camera.position.x += rand(-1, 1) * camShake;
      camera.position.y += rand(-1, 1) * camShake;
      camera.position.z += rand(-1, 1) * camShake;
    }
    return;
  }
  // Reference-style follow camera: wide and elevated, about 50° above the
  // local horizon at 0.9 planet radii behind the traveler, with no look-ahead.
  tmpF.copy(moveDirSmooth).addScaledVector(n, -moveDirSmooth.dot(n));
  // Hold the last good side while the facing vector dips (e.g. instant 180° turns).
  if (tmpF.length() > 0.25) { tmpF.normalize(); lastBehind.copy(tmpF); }
  else tmpF.copy(lastBehind);
  tmpF.applyAxisAngle(n, orbitYaw); // manual drag-orbit around the follow direction
  const tilt = THREE.MathUtils.clamp(0.88 - orbitPitch, 0.34, 1.28);
  const widthLift = camera.aspect < 0.65 ? 1.13 : 1;
  const dist = R * 0.914 * followZoom * widthLift;
  tmpR.copy(player.position).addScaledVector(n, 1.2); // chest-height target
  tmpM.copy(player.position)
    .addScaledVector(tmpF, -Math.cos(tilt) * dist)
    .addScaledVector(n, Math.sin(tilt) * dist);
  // pull in front of any tall building blocking the view (ray starts at the
  // player, min distance keeps the player between camera and look target)
  axis.copy(tmpM).sub(player.position);
  const wantDist = axis.length();
  if (wantDist > 1e-4) {
    camRay.set(player.position, axis.multiplyScalar(1 / wantDist));
    camRay.far = wantDist;
    const hit = camRay.intersectObjects(occluders, true)[0];
    if (hit) tmpM.copy(player.position).addScaledVector(axis, Math.max(7, hit.distance - 1.2));
  }
  // keep camera outside planet
  if (tmpM.length() < R + 6) tmpM.setLength(R + 6);
  // never park the camera inside a building: march the target back toward the
  // player until it exits every occluder box (no freezing — it keeps tracking)
  if (pointInOccluder(tmpM)) {
    let s = wantDist;
    do {
      s -= 0.5;
      tmpM.copy(player.position).addScaledVector(axis, Math.max(s, 7));
    } while (s > 7 && pointInOccluder(tmpM));
    if (pointInOccluder(tmpM)) tmpM.copy(player.position).addScaledVector(n, Math.sin(tilt) * dist + 7);
  }
  // rise over obstacles: trade blocked horizontal distance for height
  const lack = wantDist - tmpM.distanceTo(player.position);
  if (lack > 1) {
    axis.copy(tmpM);
    tmpM.addScaledVector(n, Math.min(lack * 0.9, 12));
    if (pointInOccluder(tmpM)) tmpM.copy(axis); // rise clipped: keep the marched spot
  }
  axis.copy(camPos); // remember last good before lerping
  camPos.lerp(tmpM, 1 - Math.exp(-5.2 * dt));
  if (camPos.lengthSq() < 1) camPos.copy(tmpM);
  if (pointInOccluder(camPos)) camPos.copy(axis); // lerp cut a corner: revert
  // safety: never let the follow camera strand itself far from the hero
  if (camPos.distanceTo(player.position) > 100) camPos.copy(tmpM);
  camera.position.copy(camPos);
  camLook.lerp(tmpR, 1 - Math.exp(-5.2 * dt)); // tmpR already holds the chest target
  // Lock the camera's up to the surface normal: with default world-Y up, lookAt
  // degenerates and rolls upside-down on the far side of the planet.
  camUp.lerp(n, 1 - Math.exp(-5.2 * dt)).normalize();
  camera.up.copy(camUp);
  camera.lookAt(camLook.lengthSq() ? camLook : tmpR);
  if (camShake > 0.001) {
    camera.position.x += rand(-1, 1) * camShake;
    camera.position.y += rand(-1, 1) * camShake;
    camera.position.z += rand(-1, 1) * camShake;
  }
}

function updateInteract() {
  // The floating E prompt is gone; interactions stay on click / E and the
  // context cursor over the world.
  if (placement) { currentTarget = null; return; }
  let best = null, bestD = Infinity;
  const p = player.position;
  for (const it of interactables) {
    const dx = p.x - it.pos.x, dy = p.y - it.pos.y, dz = p.z - it.pos.z;
    const d2 = dx * dx + dy * dy + dz * dz;
    const r = it.radius || 3.6;
    if (d2 < r * r && d2 < bestD) { best = it; bestD = d2; }
  }
  currentTarget = best;
}

function updateBiomeLabel(n) {
  const b = biomeAt(n);
  if (b === lastBiome) return;
  lastBiome = b;
  const meta = BIOME_META[b];
  biomeCode.textContent = meta.code;
  biomeName.textContent = meta.name;
  biomeDesc.textContent = meta.desc;
  biomeLabel.classList.remove('swap');
  void biomeLabel.offsetWidth;
  biomeLabel.classList.add('swap');
}

// Keep the sightline fade installed on props crafted or placed after boot.
cleanHeroShadows();
let heroShadowScanAt = -99;
tickers.push((t) => {
  if (t - heroShadowScanAt < 10) return;
  heroShadowScanAt = t;
  cleanHeroShadows();
});

// Title vista: the whole little planet from space, framed like the reference.
// Sit over the green belt (forest / farm / oasis) rather than the pole.
{
  camera.position.setFromSphericalCoords(globeDistance(), 1.31, 1.44);
  camera.up.set(0, 1, 0);
  camera.lookAt(0, 0, 0);
  camPos.copy(camera.position);
  camUp.copy(camera.up);
  camLook.set(0, 0, 0);
}
function animate() {
  requestAnimationFrame(animate);
  const rawDt = Math.min(clock.getDelta(), 0.05);
  let dt = rawDt;
  if (hitStop > 0) {
    hitStop = Math.max(0, hitStop - rawDt);
    dt *= 0.28; // brief impact slow-mo, then the world catches up
  }
  const t = clock.elapsedTime;
  if (paused) { orbitYaw += dt * 0.04; hideContextCursor(); renderSceneFrame(); return; } // menu vista: slow drift
  const simScale = (typeof Simulation !== 'undefined' && Simulation.on) ? (Simulation.speed || 1) : 1;
  if (simScale !== 1) dt = Math.min(0.12, dt * simScale);
  // Adaptive safety: if the first seconds are slow, drop to 1× pixel density
  // before the player notices the stutter.
  if (!document.hidden) {
    if (!perfStarted) { perfStarted = true; perfStart = performance.now(); perfFrames = 0; }
    perfFrames++;
    if (!perfTuned && performance.now() - perfStart > 5000) {
      const fps = (perfFrames * 1000) / (performance.now() - perfStart);
      if (fps < 48) {
        try {
          renderer.setPixelRatio(1);
          composer.setPixelRatio(1);
          composer.setSize(innerWidth, innerHeight);
          updatePaperTexel();
        } catch { /* headless */ }
      }
      perfTuned = true;
    }
  }
  if (started) playtime += dt;
  combatNow = t;
  camShake = Math.max(0, camShake - dt * 2.4);
  updateHealth(dt);
  for (const fn of tickers) fn(t, dt);
  const _bell = bellGroup?.getObjectByName('bell');
  if (_bell?.userData.ringing) _bell.rotation.z = Math.sin(t * 10) * 0.5;
  updateBursts(dt);
  // bridge repair animation (Pip's crew works faster)
  const bridgeRate = 2 * heroPerk().bridge;
  for (const b of bridges) {
    const target = b.fixed ? 0 : 0.35;
    b.left.rotation.x += (target - b.left.rotation.x) * dt * bridgeRate;
    b.right.rotation.x += (-target - b.right.rotation.x) * dt * bridgeRate;
  }
  const n = updatePlayer(dt);
  // The shadow frustum tracks the hero and refreshes every frame, so the
  // contact shadow stays glued to the feet instead of stepping at 20 Hz.
  followSunToHero();
  renderer.shadowMap.needsUpdate = true;
  updateBoatVisual(t);
  updateCamera(dt, n);
  updateInteract();
  updateBiomeLabel(n);
  // context cursor: keep it pinned and re-pick when the pointer or camera moved
  if (cursorShown) {
    if (cursorEl) cursorEl.style.transform = `translate3d(${cursorX}px, ${cursorY}px, 0)`;
    if (camera.position.distanceToSquared(_lastCursorCam) > 0.06) {
      _lastCursorCam.copy(camera.position);
      cursorDirty = true;
    }
    if (cursorDirty) { cursorDirty = false; refreshContextCursor(); }
  }
  // ocean shader clock + sun; old shimmer bob removed (waves live in the vertex shader)
  try {
    oceanUniforms.uTime.value = t;
    oceanUniforms.uSunDir.value.copy(sun.position).normalize();
  } catch { /* headless */ }
  renderSceneFrame();
}
{
  const n0 = playerPos.clone().normalize();
  moveDirSmooth.copy(latLonToVec3(faceTarget[0], faceTarget[1], 0)).sub(playerPos); // face the local moment
  moveDirSmooth.addScaledVector(n0, -moveDirSmooth.dot(n0)).normalize();
  lastBehind.copy(moveDirSmooth);
  facing.copy(moveDirSmooth); // mesh starts facing the local moment, back to camera
  camPos.copy(playerPos).addScaledVector(moveDirSmooth, -15).addScaledVector(n0, 16);
  camLook.copy(playerPos).addScaledVector(moveDirSmooth, 5);
  camUp.copy(n0);
}
// Static bounding boxes for the tall structures (camera never parks inside one).
const occluderBoxes = occluders.map((o) => new THREE.Box3().setFromObject(o).expandByScalar(0.7));
function pointInOccluder(p) {
  for (const b of occluderBoxes) if (b.containsPoint(p)) return true;
  return false;
}
updateBoatVisual(0);
// dev portrait mode: append ?avatar=1 to inspect the hero up close
try {
  if (/[?&]avatar=1\b/.test(location.search)) {
    photoMode = { dist: 5.0, height: 1.6, side: 1.2, aim: 1.15 };
  }
} catch { /* noop */ }
animate();

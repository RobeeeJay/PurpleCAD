import * as THREE from "three";
import {
  DEFAULT_MESH_COLOR,
  EMISSIVE_CUT,
  EMISSIVE_HOVERED,
  EMISSIVE_MULTI_SELECTED,
  EMISSIVE_SELECTED,
  NO_EMISSIVE,
  sketchPlaneFillColorFor,
} from "./theme.js";
import { DEFAULT_MATERIAL } from "./materialPresets.js";
import { hiddenByComponents, soloShows } from "./componentMotion.js";
import { primitiveDimensions } from "./sceneObjects/dimensions.js";
import { useStore } from "../store";

// Shader uniforms carrying a primitive's parametric dimensions (object-space; the
// analytic shaders multiply by the model scale).  Updated live by the dimensions
// dialog's preview.  cone uses a generic vec for radii + half-height.
export function primitiveUniforms(item) {
  const d = primitiveDimensions(item);
  if (item.type === "sphere") return { uRadius: { value: d.radius } };
  if (item.type === "cylinder")
    return { uRadius: { value: d.radius }, uHalfH: { value: d.height / 2 } };
  if (item.type === "torus")
    return { uMajor: { value: d.major }, uMinor: { value: d.minor } };
  if (item.type === "cone")
    return {
      uRb: { value: d.radiusBottom },
      uRt: { value: d.radiusTop },
      uHalfH: { value: d.height / 2 },
    };
  return {};
}

export const SPHERE_VERTEX_SHADER = `
  uniform float uRadius;
  varying vec3 vViewPos;
  varying vec3 vSphereCenter;
  varying float vSphereRadius;
  void main() {
    vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
    vViewPos = mvPos.xyz;
    vSphereCenter = (modelViewMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
    vSphereRadius = uRadius * length(modelViewMatrix[0].xyz);
    gl_Position = projectionMatrix * mvPos;
  }
`;

export const SPHERE_FRAGMENT_SHADER = `
  uniform mat4 projectionMatrix;
  uniform vec3 uColor;
  uniform vec3 uEmissive;
  uniform float uOpacity;
  uniform vec3 uClipNormal;
  uniform float uClipConstant;
  uniform float uClipEnabled;
  varying vec3 vViewPos;
  varying vec3 vSphereCenter;
  varying float vSphereRadius;
  bool clipped(vec3 p) {
    return uClipEnabled > 0.5 && dot(p, uClipNormal) + uClipConstant < 0.0;
  }
  // Screen-space diagonal hatch for the cross-section cut face — matches the
  // tessellated-mesh section caps (crossSectionCaps.js: fill 0x9aa0a8 / line
  // 0x2a2a2a, 9px spacing).
  vec4 sectionCap() {
    float spc = 9.0; float thk = 1.5;
    float dd = mod(gl_FragCoord.x + gl_FragCoord.y, spc);
    float ln = smoothstep(thk, 0.0, min(dd, spc - dd));
    vec3 col = mix(vec3(0.604, 0.627, 0.659), vec3(0.165, 0.165, 0.165), ln);
    return vec4(col, uOpacity);
  }
  void main() {
    vec3 sc = vSphereCenter;
    float sr = vSphereRadius;
    // Orthographic (isometric) cameras cast PARALLEL rays; a perspective ray
    // from the eye distorts the analytic shape.  Detect ortho from the
    // projection matrix (m[3][3]==1) and use a parallel ray from the fragment.
    bool ortho = projectionMatrix[3][3] > 0.5;
    vec3 ro = ortho ? vViewPos : vec3(0.0);
    vec3 rd = ortho ? vec3(0.0, 0.0, -1.0) : normalize(vViewPos);
    vec3 oc = sc - ro;
    float b = dot(rd, oc);
    float c = dot(oc, oc) - sr * sr;
    float disc = b * b - c;
    if (disc < 0.0) discard;
    float sq = sqrt(disc);
    float t = b - sq;
    if (t < 0.0) t = b + sq;
    if (t < 0.0) discard;
    vec3 hit = ro + rd * t;
    // If the near surface is on the clipped side, draw the hatched section cap
    // where the clip plane cuts the solid; else fall through to the far
    // (interior) surface so the cut reveals the inside rather than a hole.
    if (clipped(hit)) {
      float denom = dot(rd, uClipNormal);
      float tp = abs(denom) > 1e-6
        ? -(dot(ro, uClipNormal) + uClipConstant) / denom : -1.0;
      vec3 pp = ro + rd * tp;
      if (tp > 0.0 && dot(pp - sc, pp - sc) <= sr * sr) {
        gl_FragColor = sectionCap();
        vec4 cpp = projectionMatrix * vec4(pp, 1.0);
        gl_FragDepth = cpp.z / cpp.w * 0.5 + 0.5;
        return;
      }
      t = b + sq;
      hit = ro + rd * t;
      if (t < 0.0 || clipped(hit)) discard;
    }
    vec3 n = normalize(hit - sc);
    vec3 L1 = normalize(vec3(10.0, 15.0, 10.0));
    vec3 L2 = normalize(vec3(-10.0, 10.0, -10.0));
    vec3 V  = normalize(ro - hit);
    float d1 = max(dot(n, L1), 0.0);
    float d2 = max(dot(n, L2), 0.0) * 0.4;
    vec3 col = uColor * (0.25 + d1 * 0.75 + d2) + uEmissive;
    vec4 cp = projectionMatrix * vec4(hit, 1.0);
    gl_FragDepth = cp.z / cp.w * 0.5 + 0.5;
    gl_FragColor = vec4(clamp(col, 0.0, 1.0), uOpacity);
  }
`;

export const CYLINDER_VERTEX_SHADER = `
  uniform float uRadius;
  uniform float uHalfH;
  varying vec3 vViewPos;
  varying vec3 vCylCenter;
  varying vec3 vCylAxis;
  varying float vCylRadius;
  varying float vCylHalfH;
  void main() {
    vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
    vViewPos = mvPos.xyz;
    vCylCenter = (modelViewMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
    vCylAxis   = normalize(modelViewMatrix[1].xyz);
    vCylRadius = uRadius * length(modelViewMatrix[0].xyz);
    vCylHalfH  = uHalfH * length(modelViewMatrix[1].xyz);
    gl_Position = projectionMatrix * mvPos;
  }
`;

export const CYLINDER_FRAGMENT_SHADER = `
  uniform mat4 projectionMatrix;
  uniform vec3 uColor;
  uniform vec3 uEmissive;
  uniform float uOpacity;
  uniform vec3 uClipNormal;
  uniform float uClipConstant;
  uniform float uClipEnabled;
  varying vec3 vViewPos;
  varying vec3 vCylCenter;
  varying vec3 vCylAxis;
  varying float vCylRadius;
  varying float vCylHalfH;
  bool clipped(vec3 p) {
    return uClipEnabled > 0.5 && dot(p, uClipNormal) + uClipConstant < 0.0;
  }
  // Screen-space diagonal hatch for the cross-section cut face — matches the
  // tessellated-mesh section caps (crossSectionCaps.js: fill 0x9aa0a8 / line
  // 0x2a2a2a, 9px spacing).
  vec4 sectionCap() {
    float spc = 9.0; float thk = 1.5;
    float dd = mod(gl_FragCoord.x + gl_FragCoord.y, spc);
    float ln = smoothstep(thk, 0.0, min(dd, spc - dd));
    vec3 col = mix(vec3(0.604, 0.627, 0.659), vec3(0.165, 0.165, 0.165), ln);
    return vec4(col, uOpacity);
  }
  void main() {
    vec3 sc = vCylCenter;
    vec3 a  = vCylAxis;
    float r = vCylRadius;
    float h = vCylHalfH;
    // Parallel ray for an orthographic (isometric) camera; eye ray otherwise.
    // For ortho, start the ray on a plane IN FRONT of the whole cylinder (same
    // pixel column, pushed forward in +Z) so the body/cap hits land at t>0 —
    // starting it on the box hull leaves them at t≈0, which the t>0.001 guards
    // below reject (the tangent lines show as 4 vertical slits, caps vanish).
    bool ortho = projectionMatrix[3][3] > 0.5;
    vec3 rd = ortho ? vec3(0.0, 0.0, -1.0) : normalize(vViewPos);
    vec3 ro = ortho
      ? vec3(vViewPos.xy, sc.z + h + r + 1.0)
      : vec3(0.0);
    vec3 oc  = ro - sc;
    float da  = dot(rd, a);
    float oca = dot(oc, a);
    float A = 1.0 - da*da;
    float B = 2.0*(dot(rd, oc) - da*oca);
    float C = dot(oc, oc) - oca*oca - r*r;
    // Pick the NEAREST surface whose point isn't on the clipped side, so the
    // cut falls through to the interior (back wall / far cap) instead of a hole.
    float tHit = -1.0;
    vec3 nHit  = vec3(0.0);
    if (abs(A) > 1e-6) {
      float disc = B*B - 4.0*A*C;
      if (disc >= 0.0) {
        float sq = sqrt(disc);
        for (int si = 0; si < 2; si++) {
          float ts = (si == 0) ? (-B - sq)/(2.0*A) : (-B + sq)/(2.0*A);
          if (ts > 0.001 && (tHit < 0.0 || ts < tHit)) {
            vec3 ps = ro + rd*ts;
            float ys = dot(ps - sc, a);
            if (abs(ys) <= h && !clipped(ps)) {
              tHit = ts; nHit = normalize((ps - sc) - ys*a);
            }
          }
        }
      }
    }
    if (abs(da) > 1e-6) {
      for (int ci = 0; ci < 2; ci++) {
        float capSign = (ci == 0) ? 1.0 : -1.0;
        float capH = capSign * h;
        float tCap = (capH - oca) / da;
        if (tCap > 0.001 && (tHit < 0.0 || tCap < tHit)) {
          vec3 pc = ro + rd*tCap;
          vec3 radial = pc - sc - capH*a;
          if (dot(radial, radial) <= r*r && !clipped(pc)) {
            tHit = tCap; nHit = capSign * a;
          }
        }
      }
    }
    // Section cap: where the clip plane cuts the cylinder and no kept surface
    // sits in front of it, draw the hatched cap.
    if (uClipEnabled > 0.5) {
      float denom = dot(rd, uClipNormal);
      float tp = abs(denom) > 1e-6
        ? -(dot(ro, uClipNormal) + uClipConstant) / denom : -1.0;
      if (tp > 0.0 && (tHit < 0.0 || tp <= tHit)) {
        vec3 pp = ro + rd * tp;
        vec3 rel = pp - sc;
        float axl = dot(rel, a);
        float rad2 = dot(rel, rel) - axl * axl;
        if (abs(axl) <= h && rad2 <= r * r) {
          gl_FragColor = sectionCap();
          vec4 cpp = projectionMatrix * vec4(pp, 1.0);
          gl_FragDepth = cpp.z / cpp.w * 0.5 + 0.5;
          return;
        }
      }
    }
    if (tHit < 0.0) discard;
    vec3 hit = ro + rd * tHit;
    vec3 n = nHit;
    vec3 L1 = normalize(vec3(10.0, 15.0, 10.0));
    vec3 L2 = normalize(vec3(-10.0, 10.0, -10.0));
    vec3 V  = normalize(ro - hit);
    float d1 = max(dot(n, L1), 0.0);
    float d2 = max(dot(n, L2), 0.0) * 0.4;
    vec3 col = uColor * (0.25 + d1 * 0.75 + d2) + uEmissive;
    vec4 cp = projectionMatrix * vec4(hit, 1.0);
    gl_FragDepth = cp.z / cp.w * 0.5 + 0.5;
    gl_FragColor = vec4(clamp(col, 0.0, 1.0), uOpacity);
  }
`;

export const TORUS_VERTEX_SHADER = `
  uniform float uMajor;
  uniform float uMinor;
  varying vec3 vViewPos;
  varying vec3 vTorusCenter;
  varying vec3 vTorusNormal;
  varying float vTorusR;
  varying float vTorusr;
  void main() {
    vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
    vViewPos     = mvPos.xyz;
    vTorusCenter = (modelViewMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
    vTorusNormal = normalize(modelViewMatrix[1].xyz);
    float scale  = length(modelViewMatrix[0].xyz);
    vTorusR = uMajor * scale;
    vTorusr = uMinor * scale;
    gl_Position = projectionMatrix * mvPos;
  }
`;

export const TORUS_FRAGMENT_SHADER = `
  uniform mat4 projectionMatrix;
  uniform vec3 uColor;
  uniform vec3 uEmissive;
  uniform float uOpacity;
  uniform vec3 uClipNormal;
  uniform float uClipConstant;
  uniform float uClipEnabled;
  varying vec3 vViewPos;
  varying vec3 vTorusCenter;
  varying vec3 vTorusNormal;
  varying float vTorusR;
  varying float vTorusr;
  bool clipped(vec3 p) {
    return uClipEnabled > 0.5 && dot(p, uClipNormal) + uClipConstant < 0.0;
  }
  // Screen-space diagonal hatch for the cross-section cut face — matches the
  // tessellated-mesh section caps (crossSectionCaps.js: fill 0x9aa0a8 / line
  // 0x2a2a2a, 9px spacing).
  vec4 sectionCap() {
    float spc = 9.0; float thk = 1.5;
    float dd = mod(gl_FragCoord.x + gl_FragCoord.y, spc);
    float ln = smoothstep(thk, 0.0, min(dd, spc - dd));
    vec3 col = mix(vec3(0.604, 0.627, 0.659), vec3(0.165, 0.165, 0.165), ln);
    return vec4(col, uOpacity);
  }
  float sdTorus(vec3 p) {
    vec3 q = p - vTorusCenter;
    float axial  = dot(q, vTorusNormal);
    float radial = length(q - axial * vTorusNormal);
    return length(vec2(radial - vTorusR, axial)) - vTorusr;
  }
  void main() {
    // Parallel ray for an orthographic (isometric) camera; eye ray otherwise.
    bool ortho = projectionMatrix[3][3] > 0.5;
    vec3 ro = ortho ? vViewPos : vec3(0.0);
    vec3 rd = ortho ? vec3(0.0, 0.0, -1.0) : normalize(vViewPos);
    // March from the fragment (ortho) or from a bound near the torus (persp).
    float ext = vTorusR + vTorusr;
    float t  = ortho ? 0.0 : max(0.01, length(vTorusCenter) - ext - 0.2);
    // Convergence threshold scaled by the camera→torus distance (≈ t at the hit
    // for perspective), so screen-space precision holds in both projections.
    float hitEps = 0.0002 * length(vTorusCenter);
    // Max march distance, RELATIVE to the object — a fixed cap makes a far torus
    // vanish (its t starts past the cap in perspective).
    float tMax = ortho ? (2.0 * ext + 2.0) : (length(vTorusCenter) + ext + 1.0);
    bool hit = false;
    for (int i = 0; i < 160; i++) {
      vec3 p = ro + rd * t;
      float d = sdTorus(p);
      if (d < hitEps) {
        // Surface reached — accept it unless it's on the clipped side, in which
        // case step forward to the next (interior) surface past the cut.
        if (!clipped(p)) { hit = true; break; }
        t += 0.02;
        continue;
      }
      if (t > tMax) break;
      t += max(d, 0.001);
    }
    // Section cap: where the clip plane cuts the torus tube and no kept surface
    // is in front of it, draw the hatched cap.
    if (uClipEnabled > 0.5) {
      float denom = dot(rd, uClipNormal);
      float tp = abs(denom) > 1e-6
        ? -(dot(ro, uClipNormal) + uClipConstant) / denom : -1.0;
      if (tp > 0.0 && (!hit || tp <= t)) {
        vec3 pp = ro + rd * tp;
        if (sdTorus(pp) <= 0.0) {
          gl_FragColor = sectionCap();
          vec4 cpp = projectionMatrix * vec4(pp, 1.0);
          gl_FragDepth = cpp.z / cpp.w * 0.5 + 0.5;
          return;
        }
      }
    }
    if (!hit) discard;
    vec3 hitPos = ro + rd * t;
    const float eps = 0.002;
    vec3 n = normalize(vec3(
      sdTorus(hitPos + vec3(eps,0.0,0.0)) - sdTorus(hitPos - vec3(eps,0.0,0.0)),
      sdTorus(hitPos + vec3(0.0,eps,0.0)) - sdTorus(hitPos - vec3(0.0,eps,0.0)),
      sdTorus(hitPos + vec3(0.0,0.0,eps)) - sdTorus(hitPos - vec3(0.0,0.0,eps))
    ));
    vec3 L1 = normalize(vec3(10.0, 15.0, 10.0));
    vec3 L2 = normalize(vec3(-10.0, 10.0, -10.0));
    vec3 V  = normalize(ro - hitPos);
    float d1 = max(dot(n, L1), 0.0);
    float d2 = max(dot(n, L2), 0.0) * 0.4;
    vec3 col = uColor * (0.25 + d1 * 0.75 + d2) + uEmissive;
    vec4 cp = projectionMatrix * vec4(hitPos, 1.0);
    gl_FragDepth = cp.z / cp.w * 0.5 + 0.5;
    gl_FragColor = vec4(clamp(col, 0.0, 1.0), uOpacity);
  }
`;

export const CONE_VERTEX_SHADER = `
  uniform float uRb;
  uniform float uRt;
  uniform float uHalfH;
  varying vec3 vViewPos;
  varying vec3 vConeCenter;
  varying vec3 vConeAxis;
  varying float vRb;
  varying float vRt;
  varying float vHalfH;
  void main() {
    vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
    vViewPos     = mvPos.xyz;
    vConeCenter  = (modelViewMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
    vConeAxis    = normalize(modelViewMatrix[1].xyz);
    float scale  = length(modelViewMatrix[0].xyz);
    vRb = uRb * scale;
    vRt = uRt * scale;
    vHalfH = uHalfH * scale;
    gl_Position = projectionMatrix * mvPos;
  }
`;

export const CONE_FRAGMENT_SHADER = `
  uniform mat4 projectionMatrix;
  uniform vec3 uColor;
  uniform vec3 uEmissive;
  uniform float uOpacity;
  uniform vec3 uClipNormal;
  uniform float uClipConstant;
  uniform float uClipEnabled;
  varying vec3 vViewPos;
  varying vec3 vConeCenter;
  varying vec3 vConeAxis;
  varying float vRb;
  varying float vRt;
  varying float vHalfH;
  bool clipped(vec3 p) {
    return uClipEnabled > 0.5 && dot(p, uClipNormal) + uClipConstant < 0.0;
  }
  // Screen-space diagonal hatch for the cross-section cut face — matches the
  // tessellated-mesh section caps (crossSectionCaps.js: fill 0x9aa0a8 / line
  // 0x2a2a2a, 9px spacing).
  vec4 sectionCap() {
    float spc = 9.0; float thk = 1.5;
    float dd = mod(gl_FragCoord.x + gl_FragCoord.y, spc);
    float ln = smoothstep(thk, 0.0, min(dd, spc - dd));
    vec3 col = mix(vec3(0.604, 0.627, 0.659), vec3(0.165, 0.165, 0.165), ln);
    return vec4(col, uOpacity);
  }
  // IQ capped-cone SDF in (radial, axial) coords: bottom radius vRb at axial
  // -vHalfH, top radius vRt at +vHalfH.
  float sdCone(vec3 p) {
    vec3 q3 = p - vConeCenter;
    float axial  = dot(q3, vConeAxis);
    float radial = length(q3 - axial * vConeAxis);
    vec2 q = vec2(radial, axial);
    float ra = vRb, rb = vRt, h = vHalfH;
    vec2 k1 = vec2(rb, h);
    vec2 k2 = vec2(rb - ra, 2.0 * h);
    vec2 ca = vec2(q.x - min(q.x, (q.y < 0.0) ? ra : rb), abs(q.y) - h);
    vec2 cb = q - k1 + k2 * clamp(dot(k1 - q, k2) / dot(k2, k2), 0.0, 1.0);
    float s = (cb.x < 0.0 && ca.y < 0.0) ? -1.0 : 1.0;
    return s * sqrt(min(dot(ca, ca), dot(cb, cb)));
  }
  void main() {
    // Parallel ray for an orthographic (isometric) camera; eye ray otherwise.
    bool ortho = projectionMatrix[3][3] > 0.5;
    vec3 ro = ortho ? vViewPos : vec3(0.0);
    vec3 rd = ortho ? vec3(0.0, 0.0, -1.0) : normalize(vViewPos);
    float ext = max(vRb, vRt) + vHalfH;
    float t  = ortho ? 0.0 : max(0.01, length(vConeCenter) - ext - 0.2);
    // Threshold scaled by camera→cone distance so precision holds in both modes.
    float hitEps = 0.0002 * length(vConeCenter);
    // Max march distance, RELATIVE to the object — a fixed cap makes a far cone
    // vanish (its t starts past the cap in perspective).
    float tMax = ortho ? (2.0 * ext + 2.0) : (length(vConeCenter) + ext + 1.0);
    bool hit = false;
    for (int i = 0; i < 160; i++) {
      vec3 p = ro + rd * t;
      float d = sdCone(p);
      if (d < hitEps) {
        if (!clipped(p)) { hit = true; break; }
        t += 0.02;
        continue;
      }
      if (t > tMax) break;
      t += max(d, 0.001);
    }
    // Section cap: where the clip plane cuts the cone and no kept surface is in
    // front of it, draw the hatched cap.
    if (uClipEnabled > 0.5) {
      float denom = dot(rd, uClipNormal);
      float tp = abs(denom) > 1e-6
        ? -(dot(ro, uClipNormal) + uClipConstant) / denom : -1.0;
      if (tp > 0.0 && (!hit || tp <= t)) {
        vec3 pp = ro + rd * tp;
        if (sdCone(pp) <= 0.0) {
          gl_FragColor = sectionCap();
          vec4 cpp = projectionMatrix * vec4(pp, 1.0);
          gl_FragDepth = cpp.z / cpp.w * 0.5 + 0.5;
          return;
        }
      }
    }
    if (!hit) discard;
    vec3 hitPos = ro + rd * t;
    const float eps = 0.002;
    vec3 n = normalize(vec3(
      sdCone(hitPos + vec3(eps,0.0,0.0)) - sdCone(hitPos - vec3(eps,0.0,0.0)),
      sdCone(hitPos + vec3(0.0,eps,0.0)) - sdCone(hitPos - vec3(0.0,eps,0.0)),
      sdCone(hitPos + vec3(0.0,0.0,eps)) - sdCone(hitPos - vec3(0.0,0.0,eps))
    ));
    vec3 L1 = normalize(vec3(10.0, 15.0, 10.0));
    vec3 L2 = normalize(vec3(-10.0, 10.0, -10.0));
    vec3 V  = normalize(ro - hitPos);
    float d1 = max(dot(n, L1), 0.0);
    float d2 = max(dot(n, L2), 0.0) * 0.4;
    vec3 col = uColor * (0.25 + d1 * 0.75 + d2) + uEmissive;
    vec4 cp = projectionMatrix * vec4(hitPos, 1.0);
    gl_FragDepth = cp.z / cp.w * 0.5 + 0.5;
    gl_FragColor = vec4(clamp(col, 0.0, 1.0), uOpacity);
  }
`;

// The material props an item should render with.  Mirror / circular /
// rectangular pattern clones (kind:"pattern3d") track their originating object,
// so they inherit ITS material live — a later change to the source's material
// flows to every clone on the next scene build.  A duplicate (patternType
// "copy") is an object of its own: it starts with the source's material and
// keeps whatever it is given after.  Everything else uses its own
// item.material (or the default).
export function resolveItemMaterial(item, items, defaultMaterial) {
  const r = item?.regenerator;
  if (
    r?.kind === "pattern3d" &&
    r.patternType !== "copy" &&
    r.sourceId != null
  ) {
    const src = (items || []).find((i) => i.id === r.sourceId);
    if (src) return src.material ?? defaultMaterial;
  }
  return item?.material ?? defaultMaterial;
}

// `materialProps` is an item.material-shaped object (see
// materialPresets.js#DEFAULT_MATERIAL): { color, metalness, roughness,
// opacity, clearcoat, clearcoatRoughness }. `color` here is the resolved
// THREE color (DEFAULT_MESH_COLOR fallback for items with no recorded
// original), kept separate from materialProps.color for that reason.
export function createMaterial(item, color, materialProps = DEFAULT_MATERIAL) {
  const opacity = materialProps.opacity ?? 1;
  const transparent = opacity < 1;
  const uniforms = () => ({
    uColor: { value: new THREE.Color(color) },
    uEmissive: { value: new THREE.Color(0) },
    uOpacity: { value: opacity },
    // Cross-section clip plane in VIEW space (the analytic shaders compute the
    // surface point in view space, so the plane is supplied there).  Pushed
    // each frame by the animate loop while the cross-section view is active.
    uClipNormal: { value: new THREE.Vector3(0, 0, 0) },
    uClipConstant: { value: 0 },
    uClipEnabled: { value: 0 },
  });
  if (item.type === "sketch") {
    return new THREE.MeshStandardMaterial({
      color: sketchPlaneFillColorFor(useStore.getState().theme),
      transparent: true,
      opacity: 0.18,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
  }
  if (item.type === "sphere") {
    return new THREE.ShaderMaterial({
      uniforms: { ...uniforms(), ...primitiveUniforms(item) },
      vertexShader: SPHERE_VERTEX_SHADER,
      fragmentShader: SPHERE_FRAGMENT_SHADER,
      transparent,
    });
  }
  if (item.type === "cylinder") {
    return new THREE.ShaderMaterial({
      uniforms: { ...uniforms(), ...primitiveUniforms(item) },
      vertexShader: CYLINDER_VERTEX_SHADER,
      fragmentShader: CYLINDER_FRAGMENT_SHADER,
      transparent,
    });
  }
  if (item.type === "torus") {
    return new THREE.ShaderMaterial({
      uniforms: { ...uniforms(), ...primitiveUniforms(item) },
      vertexShader: TORUS_VERTEX_SHADER,
      fragmentShader: TORUS_FRAGMENT_SHADER,
      transparent,
    });
  }
  if (item.type === "cone") {
    return new THREE.ShaderMaterial({
      uniforms: { ...uniforms(), ...primitiveUniforms(item) },
      vertexShader: CONE_VERTEX_SHADER,
      fragmentShader: CONE_FRAGMENT_SHADER,
      transparent,
    });
  }
  return shadedMaterial(color, opacity);
}

// The raster views (shaded, transparent, wireframe) draw a body from its COLOUR
// and OPACITY only: plain diffuse shading, no metalness, roughness, clearcoat or
// specular highlight.  Those belong to the path-traced render, which builds its
// own materials from item.material (pathTrace.js).  Keeping them out of the
// working views means two bodies of one colour always look alike there, however
// different their finishes.
export function shadedMaterial(color, opacity = 1) {
  const transparent = opacity < 1;
  return new THREE.MeshLambertMaterial({
    color,
    opacity,
    transparent,
    depthWrite: !transparent,
  });
}

// Live-preview helper: mutate an already-built mesh's material in place to
// match `materialProps` (item.material shape, color as CSS hex string), so
// MaterialDialog can show changes instantly without rebuilding the scene.
// Sketch items are excluded — their translucency is a fixed UI affordance,
// not user-editable material.
export function applyMaterialToMesh(mesh, item, materialProps) {
  if (item.type === "sketch") return;
  // Ghosted by a tool preview — don't stomp its temporary opacity (the
  // preview's unghost restores the real material state).
  if (mesh.userData?.ghosted) return;
  const opacity = materialProps.opacity ?? 1;
  const transparent = opacity < 1;
  const mat = mesh.material;
  if (mat.uniforms?.uColor) {
    mat.uniforms.uColor.value.set(materialProps.color ?? DEFAULT_MESH_COLOR);
    mat.uniforms.uOpacity.value = opacity;
    mat.transparent = transparent;
    mat.needsUpdate = true;
    return;
  }
  mat.color.set(materialProps.color ?? DEFAULT_MESH_COLOR);
  // Only a material that HAS these takes them: the raster views' shaded
  // material doesn't, so a live preview there shows colour and opacity alone.
  if ("metalness" in mat) mat.metalness = materialProps.metalness ?? 0.3;
  if ("roughness" in mat) mat.roughness = materialProps.roughness ?? 0.5;
  if ("clearcoat" in mat) mat.clearcoat = materialProps.clearcoat ?? 0;
  if ("clearcoatRoughness" in mat)
    mat.clearcoatRoughness = materialProps.clearcoatRoughness ?? 0;
  mat.opacity = opacity;
  mat.transparent = transparent;
  mat.depthWrite = !transparent;
  mat.needsUpdate = true;
}

export function updateEmissive(
  objectsRef,
  selectedId,
  selectedIds,
  hoveredId,
  uniformSelect = false,
  cutIds = [],
) {
  Object.entries(objectsRef.current).forEach(([itemId, mesh]) => {
    const id = parseInt(itemId);
    // Boolean Cut tools tint red (checked first: a cutter can also be selectedId).
    const hex = cutIds.includes(id)
      ? EMISSIVE_CUT
      : id === selectedId
        ? EMISSIVE_SELECTED
        : selectedIds.includes(id)
          ? uniformSelect
            ? EMISSIVE_SELECTED
            : EMISSIVE_MULTI_SELECTED
          : id === hoveredId
            ? EMISSIVE_HOVERED
            : NO_EMISSIVE;
    if (mesh.material.uniforms?.uEmissive) {
      mesh.material.uniforms.uEmissive.value.setHex(hex);
    } else if (mesh.material.emissive) {
      mesh.material.emissive.setHex(hex);
      mesh.material.needsUpdate = true;
    }
  });
}

// The sketch plane is a reference surface, not part of the model: keep it hidden
// in the 3D view (the sketch's lines render separately and stay visible) and
// reveal it only while the sketch is hovered in the objects list, or while it is
// the active drawing surface in sketch mode.  Runs on hover changes so the plane
// appears/disappears without a full render-mode pass.
export function updateSketchPlaneVisibility(
  objectsRef,
  itemsRef,
  hoveredId,
  sketchMode,
  activeSketchId,
) {
  Object.values(objectsRef.current).forEach((mesh) => {
    const item = itemsRef.current.find((i) => i.id === mesh.userData.itemId);
    if (!item || item.type !== "sketch") return;
    if (item.visible === false) {
      mesh.visible = false;
      return;
    }
    const isActive = sketchMode && item.id === activeSketchId;
    mesh.visible = isActive || item.id === hoveredId;
  });
}

// While a hidden object is selected, reveal it at 25% opacity (75% transparent)
// so the user can see what they've picked in the objects list; hidden objects
// that aren't selected stay hidden.  applyRenderMode forces hidden meshes
// invisible, so this runs after it (and on selection change) to override.
export function applyHiddenSelectionVisibility(
  objectsRef,
  itemsRef,
  selectedIds,
  inHiddenComponent = new Set(),
) {
  const sel = new Set(selectedIds || []);
  Object.values(objectsRef.current).forEach((mesh) => {
    const item = itemsRef.current.find((i) => i.id === mesh.userData.itemId);
    if (!item) return;
    const byComponent = inHiddenComponent.has(item.id);
    if (item.visible !== false && !byComponent) return;
    // A hidden sketch's lines are drawn elsewhere; one in a hidden component
    // still has its own mesh to put away.
    if (item.type === "sketch") {
      if (byComponent) mesh.visible = false;
      return;
    }
    const selected = sel.has(item.id);
    mesh.visible = selected;
    if (!selected) return;
    const m = mesh.material;
    if (!m) return;
    if (m.uniforms?.uOpacity) {
      m.uniforms.uOpacity.value = 0.25;
      m.transparent = true;
      m.depthWrite = false;
    } else if ("opacity" in m) {
      m.transparent = true;
      m.opacity = 0.25;
      m.depthWrite = false;
      m.needsUpdate = true;
    }
  });
}

// Final visibility pass.  When an item or a component is soloed, show ONLY
// what the solo shows (an item even if it is marked hidden) and hide
// everything else; otherwise fall back to the normal hidden/selected reveal,
// with hidden components' items counted hidden.  Guards against a stale solo
// id (the soloed item was deleted / the timeline moved) leaving the scene
// entirely blank.
export function finalizeVisibility(
  objectsRef,
  itemsRef,
  selectedIds,
  soloId,
  folders = [],
) {
  const items = itemsRef.current;
  if (soloId != null) {
    const shows = soloShows(soloId, items, folders);
    const meshes = Object.values(objectsRef.current);
    if (meshes.some((m) => shows.has(m.userData.itemId))) {
      meshes.forEach((mesh) => {
        mesh.visible = shows.has(mesh.userData.itemId);
      });
      return;
    }
  }
  applyHiddenSelectionVisibility(
    objectsRef,
    itemsRef,
    selectedIds,
    hiddenByComponents(items, folders),
  );
}

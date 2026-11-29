import * as THREE from "three";
import { TunnelPath } from "./tunnel-path.js";

// Fills typed arrays with scalar maths: the old per-vertex Vector3 clones made
// 2.26M temporary objects for the default 2200 x 256 tunnel. The arithmetic keeps
// three's operation order (add, then add; normalize = multiply by 1/length), so
// the output is bit-identical to it (scripts/tunnel_geometry.test.mjs).
export function buildTunnel({
  rings = 2200,
  pathRings = 2400,
  segments = 16,
  radius = 2.0,
  distBetweenRings = 0.8
} = {}) {
  const path = new TunnelPath();
  const builtRings = Math.min(rings, pathRings);
  const vertsPerRing = segments + 1;
  const positions = new Float32Array(builtRings * vertsPerRing * 3);
  const normals = new Float32Array(builtRings * vertsPerRing * 3);
  const uvs = new Float32Array(builtRings * vertsPerRing * 2);
  // Same index width three's setIndex(array) picks: 16-bit while it fits.
  const IndexArray = builtRings * vertsPerRing - 1 >= 65535 ? Uint32Array : Uint16Array;
  const indices = new IndexArray(Math.max(0, builtRings - 1) * segments * 6);
  const centers = [];
  const forwards = [];
  const ups = [];
  const rights = [];

  const textureRepeatV = 3.0;
  const distMod = textureRepeatV / (2.0 * Math.PI * radius);
  const angleIncrement = (2.0 * Math.PI) / segments;
  // Per-segment offsets are the same on every ring.
  const cosR = new Float64Array(vertsPerRing);
  const sinR = new Float64Array(vertsPerRing);
  for (let seg = 0; seg <= segments; seg += 1) {
    const angle = (seg % segments) * angleIncrement;
    cosR[seg] = Math.cos(angle) * radius;
    sinR[seg] = Math.sin(angle) * radius;
  }

  const xAxis = new THREE.Vector3(1, 0, 0);
  let currentUp = new THREE.Vector3(0, 1, 0);
  let p = 0;
  let t = 0;
  let k = 0;

  for (let ring = 0; ring < pathRings; ring += 1) {
    const { position: center, direction: forward } = path.advance(distBetweenRings);
    const fwd = forward.clone().normalize();
    let up = currentUp.clone();
    if (Math.abs(up.dot(fwd)) > 0.99) {
      up = Math.abs(xAxis.dot(fwd)) < 0.9
        ? new THREE.Vector3(1, 0, 0)
        : new THREE.Vector3(0, 0, 1);
    }
    const right = fwd.clone().cross(up).normalize();
    up = right.clone().cross(fwd).normalize();
    currentUp = up.clone();

    centers.push(center);
    forwards.push(fwd);
    ups.push(up);
    rights.push(right);

    if (ring >= rings) {
      continue;
    }

    const uCoord = ring * distBetweenRings * distMod;
    const { x: cx, y: cy, z: cz } = center;
    const { x: rx, y: ry, z: rz } = right;
    const { x: ux, y: uy, z: uz } = up;

    for (let seg = 0; seg <= segments; seg += 1) {
      const lx = cosR[seg];
      const ly = sinR[seg];
      const wx = (cx + rx * lx) + ux * ly;
      const wy = (cy + ry * lx) + uy * ly;
      const wz = (cz + rz * lx) + uz * ly;
      const dx = cx - wx;
      const dy = cy - wy;
      const dz = cz - wz;
      const inv = 1 / (Math.sqrt(dx * dx + dy * dy + dz * dz) || 1);

      positions[p] = wx;
      normals[p] = dx * inv;
      p += 1;
      positions[p] = wy;
      normals[p] = dy * inv;
      p += 1;
      positions[p] = wz;
      normals[p] = dz * inv;
      p += 1;
      uvs[t] = uCoord;
      uvs[t + 1] = (seg / segments) * textureRepeatV;
      t += 2;
    }

    if (ring === 0) {
      continue;
    }

    const currRingStart = ring * vertsPerRing;
    const prevRingStart = currRingStart - vertsPerRing;

    for (let seg = 0; seg < segments; seg += 1) {
      const curr0 = currRingStart + seg;
      const prev0 = prevRingStart + seg;
      indices[k] = prev0;
      indices[k + 1] = curr0;
      indices[k + 2] = prev0 + 1;
      indices[k + 3] = prev0 + 1;
      indices[k + 4] = curr0;
      indices[k + 5] = curr0 + 1;
      k += 6;
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
  geometry.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  geometry.computeBoundingSphere();

  return {
    geometry,
    samples: {
      centers,
      forwards,
      ups,
      rights
    },
    config: {
      rings,
      pathRings,
      segments,
      radius,
      distBetweenRings
    }
  };
}

// `out` is optional. Pass { pos, forward, up, right } (four Vector3s) to write
// into it and avoid per-frame allocation; only do so when the result is
// consumed before the next call. Without it the returned vectors are fresh,
// since callers (getRingVectors) republish them and a shared buffer would alias.
export function sampleAlongPath(samples, progress, out = null) {
  const { centers, forwards, ups, rights } = samples;
  const maxIndex = centers.length - 2;
  if (maxIndex <= 1) {
    return null;
  }

  const wrapped = ((progress % maxIndex) + maxIndex) % maxIndex;
  const idx = Math.floor(wrapped);
  const alpha = wrapped - idx;

  const pos = (out ? out.pos.copy(centers[idx]) : centers[idx].clone())
    .lerp(centers[idx + 1], alpha);
  const forward = (out ? out.forward.copy(forwards[idx]) : forwards[idx].clone())
    .lerp(forwards[idx + 1], alpha).normalize();
  const up = (out ? out.up.copy(ups[idx]) : ups[idx].clone())
    .lerp(ups[idx + 1], alpha).normalize();
  const right = (out ? out.right.copy(rights[idx]) : rights[idx].clone())
    .lerp(rights[idx + 1], alpha).normalize();

  return out || { pos, forward, up, right };
}

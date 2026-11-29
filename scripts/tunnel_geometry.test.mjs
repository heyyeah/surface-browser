// The tunnel build fills typed arrays instead of cloning a Vector3 per vertex.
// It must stay bit-identical to the Vector3 version below (a frozen copy of
// src/tunnel-geometry.js before 2026-11-29), which is the tunnel Tim tuned.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";
import { TunnelPath } from "../src/tunnel-path.js";
import { buildTunnel } from "../src/tunnel-geometry.js";

function buildTunnelReference({
  rings = 2200,
  pathRings = 2400,
  segments = 16,
  radius = 2.0,
  distBetweenRings = 0.8
} = {}) {
  const path = new TunnelPath();
  const positions = [];
  const normals = [];
  const uvs = [];
  const indices = [];
  const centers = [];
  const forwards = [];
  const ups = [];
  const rights = [];

  const textureRepeatV = 3.0;
  const distMod = textureRepeatV / (2.0 * Math.PI * radius);

  let currentUp = new THREE.Vector3(0, 1, 0);

  for (let ring = 0; ring < pathRings; ring += 1) {
    const { position: center, direction: forward } = path.advance(distBetweenRings);
    const fwd = forward.clone().normalize();
    let up = currentUp.clone();
    if (Math.abs(up.dot(fwd)) > 0.99) {
      up = Math.abs(new THREE.Vector3(1, 0, 0).dot(fwd)) < 0.9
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

    const angleIncrement = (2.0 * Math.PI) / segments;
    const uCoord = ring * distBetweenRings * distMod;

    for (let seg = 0; seg <= segments; seg += 1) {
      const angle = (seg % segments) * angleIncrement;
      const localX = Math.cos(angle) * radius;
      const localY = Math.sin(angle) * radius;
      const worldPos = center.clone().add(right.clone().multiplyScalar(localX)).add(up.clone().multiplyScalar(localY));
      const normal = center.clone().sub(worldPos).normalize();

      positions.push(worldPos.x, worldPos.y, worldPos.z);
      normals.push(normal.x, normal.y, normal.z);
      const vCoord = (seg / segments) * textureRepeatV;
      uvs.push(uCoord, vCoord);
    }

    if (ring === 0) {
      continue;
    }

    const vertsPerRing = segments + 1;
    const currRingStart = ring * vertsPerRing;
    const prevRingStart = currRingStart - vertsPerRing;

    for (let seg = 0; seg < segments; seg += 1) {
      const curr0 = currRingStart + seg;
      const curr1 = currRingStart + seg + 1;
      const prev0 = prevRingStart + seg;
      const prev1 = prevRingStart + seg + 1;
      indices.push(prev0, curr0, prev1, prev1, curr0, curr1);
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
  geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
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


function assertSame(actual, expected) {
  assert.equal(actual.length, expected.length);
  for (let i = 0; i < expected.length; i += 1) {
    if (actual[i] !== expected[i]) {
      assert.fail(`index ${i}: ${actual[i]} !== ${expected[i]}`);
    }
  }
}

for (const options of [
  { rings: 60, pathRings: 90, segments: 16 },
  { rings: 30, pathRings: 40, segments: 256 },
  { rings: 50, pathRings: 50, segments: 8, radius: 3.5, distBetweenRings: 0.6 }
]) {
  test(`typed-array tunnel matches the Vector3 build (${JSON.stringify(options)})`, () => {
    const fresh = buildTunnel(options);
    const reference = buildTunnelReference(options);
    for (const name of ["position", "normal", "uv"]) {
      assertSame(fresh.geometry.getAttribute(name).array, reference.geometry.getAttribute(name).array);
    }
    assertSame(fresh.geometry.index.array, reference.geometry.index.array);
    assert.equal(fresh.geometry.index.array.constructor, reference.geometry.index.array.constructor);
    for (const key of ["centers", "forwards", "ups", "rights"]) {
      assert.equal(fresh.samples[key].length, reference.samples[key].length);
      fresh.samples[key].forEach((vector, i) => assert.ok(vector.equals(reference.samples[key][i]), `${key}[${i}]`));
    }
    assert.ok(Math.abs(fresh.geometry.boundingSphere.radius - reference.geometry.boundingSphere.radius) < 1e-9);
    assert.deepEqual(fresh.config, reference.config);
  });
}

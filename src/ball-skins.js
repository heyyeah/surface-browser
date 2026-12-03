// Ball mode's virtual ball under the images: a faint wire (the real ball shows
// through), a mirror ball, or a beach ball. Generated, not fetched, so they work
// offline and need no licence. Unit radius; the caller scales.

import * as THREE from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";

export const BALL_SKINS = ["mesh", "mirror", "beach"];
export const BALL_SKIN_NAMES = { mesh: "mesh", mirror: "mirror ball", beach: "beach ball" };

const MIRROR_ROWS = 28;
const MIRROR_COLS = 56;
const BEACH_GORES = 6;
// Red, yellow and blue panels, white between; white caps at the poles.
const BEACH_COLORS = [0xd8262e, 0xffffff, 0xf5c518, 0xffffff, 0x1f5fbf, 0xffffff];
const BEACH_CAP_RAD = 0.32;

let environment = null;
function getEnvironment(renderer) {
  if (!environment) {
    const pmrem = new THREE.PMREMGenerator(renderer);
    environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    pmrem.dispose();
  }
  return environment;
}

// Per-vertex data from the direction of each triangle's centroid, so a facet or
// panel edge falls exactly on the grid instead of blending across it.
function eachTriangle(geometry, fn) {
  const pos = geometry.attributes.position;
  const c = new THREE.Vector3();
  for (let i = 0; i < pos.count; i += 3) {
    c.set(0, 0, 0);
    for (let k = 0; k < 3; k += 1) {
      c.x += pos.getX(i + k);
      c.y += pos.getY(i + k);
      c.z += pos.getZ(i + k);
    }
    c.normalize();
    const theta = Math.acos(THREE.MathUtils.clamp(c.y, -1, 1)); // from +Y
    const phi = Math.atan2(c.z, c.x) + Math.PI; // 0..2π
    fn(i, theta, phi);
  }
}

// Flat square mirror tiles: both triangles of a grid cell share its centre normal.
function mirrorGeometry() {
  const geometry = new THREE.SphereGeometry(1, MIRROR_COLS, MIRROR_ROWS).toNonIndexed();
  const normals = geometry.attributes.normal;
  const n = new THREE.Vector3();
  eachTriangle(geometry, (i, theta, phi) => {
    const row = Math.min(Math.floor((theta / Math.PI) * MIRROR_ROWS), MIRROR_ROWS - 1);
    const col = Math.floor((phi / (2 * Math.PI)) * MIRROR_COLS) % MIRROR_COLS;
    const t = ((row + 0.5) / MIRROR_ROWS) * Math.PI;
    const p = ((col + 0.5) / MIRROR_COLS) * 2 * Math.PI - Math.PI;
    n.set(Math.sin(t) * Math.cos(p), Math.cos(t), Math.sin(t) * Math.sin(p));
    for (let k = 0; k < 3; k += 1) {
      normals.setXYZ(i + k, n.x, n.y, n.z);
    }
  });
  return geometry;
}

function beachGeometry() {
  const geometry = new THREE.SphereGeometry(1, 96, 48).toNonIndexed();
  const colors = new Float32Array(geometry.attributes.position.count * 3);
  const color = new THREE.Color();
  eachTriangle(geometry, (i, theta, phi) => {
    const cap = theta < BEACH_CAP_RAD || theta > Math.PI - BEACH_CAP_RAD;
    const gore = Math.floor((phi / (2 * Math.PI)) * BEACH_GORES) % BEACH_GORES;
    color.set(cap ? 0xffffff : BEACH_COLORS[gore]).convertSRGBToLinear();
    for (let k = 0; k < 3; k += 1) {
      colors.set([color.r, color.g, color.b], (i + k) * 3);
    }
  });
  geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  return geometry;
}

// One mesh per skin, built on first use. "mesh" returns null: the caller's own
// fit wire is that skin.
const built = {};
export function buildBallSkin(name, renderer) {
  if (name === "mesh") {
    return null;
  }
  if (!built[name]) {
    const envMap = getEnvironment(renderer);
    const mesh = name === "mirror"
      ? new THREE.Mesh(mirrorGeometry(), new THREE.MeshStandardMaterial({ color: 0xe8e8e8, metalness: 1, roughness: 0.08, envMap, fog: false }))
      : new THREE.Mesh(beachGeometry(), new THREE.MeshStandardMaterial({ vertexColors: true, metalness: 0, roughness: 0.35, envMap, envMapIntensity: 0.6, fog: false }));
    mesh.name = `ball-skin-${name}`;
    built[name] = mesh;
  }
  return built[name];
}

import * as THREE from "three";

// `rows` > 1 subdivides the height too; the depth spike displaces vertices, which
// a two-row strip cannot show.
export function buildCurvedPlaneGeometry({
  radius,
  arcLength,
  height,
  segments = 10,
  rows = 1
}) {
  const positions = [];
  const normals = [];
  const uvs = [];
  const indices = [];

  const angleSpan = arcLength / radius;
  const startAngle = -angleSpan / 2;
  const angleIncrement = angleSpan / segments;

  const topZ = height / 2;

  for (let row = 0; row <= rows; row += 1) {
    const z = topZ - (row / rows) * height;
    const v = 1 - row / rows;
    for (let col = 0; col <= segments; col += 1) {
      const angle = startAngle + col * angleIncrement;
      const x = Math.sin(angle) * radius;
      const y = Math.cos(angle) * radius;

      positions.push(x, y, z);
      normals.push(-Math.sin(angle), -Math.cos(angle), 0);
      uvs.push(col / segments, v);
    }
  }

  const stride = segments + 1;
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < segments; col += 1) {
      const top0 = row * stride + col;
      const top1 = top0 + 1;
      const bottom0 = top0 + stride;
      const bottom1 = bottom0 + 1;

      indices.push(top0, bottom0, top1, bottom0, bottom1, top1);
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
  geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  geometry.computeBoundingSphere();

  return geometry;
}

// Relative inverse depth (bigger = nearer) to 8-bit gray, clipped to the 2nd–98th
// percentile like scripts/depth-spike/compare.py. Shared by the server worker and
// the browser, so both paths draw the same relief.

const SAMPLE_MAX = 65_536;

export function normalizeDepth(values) {
  const count = values.length;
  const stride = Math.max(1, Math.floor(count / SAMPLE_MAX));
  const sample = [];
  for (let i = 0; i < count; i += stride) {
    if (Number.isFinite(values[i])) {
      sample.push(values[i]);
    }
  }
  sample.sort((a, b) => a - b);
  const lo = sample.length ? sample[Math.floor((sample.length - 1) * 0.02)] : 0;
  const hi = sample.length ? sample[Math.floor((sample.length - 1) * 0.98)] : 1;
  const range = Math.max(hi - lo, 1e-6);
  const out = new Uint8Array(count);
  for (let i = 0; i < count; i += 1) {
    const v = (values[i] - lo) / range;
    out[i] = Number.isFinite(v) ? Math.round(Math.min(Math.max(v, 0), 1) * 255) : 0;
  }
  return out;
}

// Bilinear resample of a one-channel byte image to `maxEdge` on the long side.
export function resampleGray(data, width, height, maxEdge) {
  const scale = maxEdge / Math.max(width, height);
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y += 1) {
    const sy = Math.min(Math.max(((y + 0.5) / scale) - 0.5, 0), height - 1);
    const y0 = Math.floor(sy);
    const y1 = Math.min(y0 + 1, height - 1);
    const fy = sy - y0;
    for (let x = 0; x < w; x += 1) {
      const sx = Math.min(Math.max(((x + 0.5) / scale) - 0.5, 0), width - 1);
      const x0 = Math.floor(sx);
      const x1 = Math.min(x0 + 1, width - 1);
      const fx = sx - x0;
      const top = data[(y0 * width) + x0] * (1 - fx) + data[(y0 * width) + x1] * fx;
      const bottom = data[(y1 * width) + x0] * (1 - fx) + data[(y1 * width) + x1] * fx;
      out[(y * w) + x] = Math.round(top * (1 - fy) + bottom * fy);
    }
  }
  return { data: out, width: w, height: h };
}

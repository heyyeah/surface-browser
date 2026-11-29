// ?depth=<strength> for the depth spike; separate from depth.js so Node tests can
// import it without the scene.
export const MAX_STRENGTH = 0.5;

// null when the URL has no ?depth=, so the server's DEPTH_STRENGTH applies.
export function parseStrength(search) {
  const raw = new URLSearchParams(search).get("depth");
  if (raw === null) {
    return null;
  }
  const value = raw === "" ? 0.15 : Number(raw);
  return Number.isFinite(value) ? Math.min(Math.max(value, 0), MAX_STRENGTH) : 0;
}

// ?depthpx=<n>: image pixels per mesh quad on the selected panel (default 2). The
// mesh follows the image's own size, so big GenAI images get a finer grid.
export const DEFAULT_PX_PER_QUAD = 2;
export const MAX_GRID = 512;

export function parsePxPerQuad(search) {
  const value = Number(new URLSearchParams(search).get("depthpx"));
  return Number.isFinite(value) && value >= 1 ? Math.min(value, 16) : DEFAULT_PX_PER_QUAD;
}

export function depthGrid(width, height, pxPerQuad) {
  const side = (pixels) => Math.min(Math.max(Math.round((pixels || 256) / pxPerQuad), 16), MAX_GRID);
  return { cols: side(width), rows: side(height) };
}

import * as THREE from "three";

// Texture for a flat, head-on UI quad (VR panels, exit overlay, status footer, wrist
// quads, controller callouts, FPS meter).
//
// No mip chain and no anisotropy: these read near head-on at about texel parity, where
// mips buy nothing, and regenerating the chain adds +33% to every upload.
// minFilter MUST move with generateMipmaps: the default LinearMipmapLinearFilter on a
// texture with no mip chain renders black.
function createFlatUiTexture(canvas) {
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.generateMipmaps = false;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.anisotropy = 1;
  return texture;
}

export { createFlatUiTexture };

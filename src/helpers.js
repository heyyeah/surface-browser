// Pure utility helpers shared across modules. No dependencies (each is
// self-contained; disposeMaterial recurses on itself).

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function disposeMaterial(material) {
  if (!material) {
    return;
  }
  if (Array.isArray(material)) {
    for (const entry of material) {
      disposeMaterial(entry);
    }
    return;
  }

  const disposedTextures = new Set();
  for (const value of Object.values(material)) {
    if (value && value.isTexture && !disposedTextures.has(value)) {
      value.dispose();
      disposedTextures.add(value);
    }
  }
  material.dispose();
}

// Writes a tracked hand joint's position into `out`; false when unreadable.
function readJointPosition(hand, frame, referenceSpace, jointName, out) {
  const joint = hand?.get(jointName);
  if (!joint) {
    return false;
  }
  const pose = frame.getJointPose(joint, referenceSpace);
  if (!pose) {
    return false;
  }
  out.set(pose.transform.position.x, pose.transform.position.y, pose.transform.position.z);
  return true;
}

export { clamp, disposeMaterial, readJointPosition };

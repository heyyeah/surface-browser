// What the app knows about a local (Draw Things / a1111) model from its file
// name: recommended steps and variation strength, and whether it edits from an
// instruction.

// Shown in the settings panel as written; add a model here, not in the UI.
export const RECOMMENDED_STEPS = Object.freeze([
  { name: "FLUX.2 Klein", match: /flux[._ -]?2.*klein/i, steps: 4 },
  { name: "Moss", match: /moss/i, steps: 30 },
  { name: "Krea 2 Turbo", match: /krea[._ -]?2.*turbo/i, steps: 8 }
]);

// Edit models take "make it icy" against the source image; the rest repaint it
// at a denoising strength and need the subject in the prompt to keep it.
const EDIT_MODEL = /kontext|klein|qwen[._ -]?image[._ -]?edit|[._ -]edit([._ -]|$)/i;

// Variation (img2img) denoising strength. An edit model reads the source as a
// reference, so it stays recognisable near 1; a repaint model starts from the
// source plus noise, and at 0.95 almost nothing of it survives.
export const RECOMMENDED_STRENGTHS = Object.freeze([
  { name: "FLUX.2 Klein", match: /flux[._ -]?2.*klein/i, min: 0.95, max: 0.975 },
  { name: "Moss", match: /moss/i, min: 0.75, max: 0.95 }
]);

export function recommendedStrength(model) {
  const entry = RECOMMENDED_STRENGTHS.find((item) => item.match.test(String(model || "")));
  return entry ? { min: entry.min, max: entry.max } : null;
}

export function recommendedStrengthSummary() {
  return RECOMMENDED_STRENGTHS.map((entry) => `${entry.name}: ${entry.min}–${entry.max}`).join(", ");
}

export function recommendedSteps(model) {
  return RECOMMENDED_STEPS.find((entry) => entry.match.test(String(model || "")))?.steps ?? null;
}

export function isEditModel(model) {
  return EDIT_MODEL.test(String(model || ""));
}

export function recommendedStepsSummary() {
  return RECOMMENDED_STEPS.map((entry) => `${entry.name}: ${entry.steps}`).join(", ");
}

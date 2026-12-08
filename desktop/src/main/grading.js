"use strict";

/** Satr cinematic fingerprint, applied as an FFmpeg filter chain (normalize adapts per frame, so it is not a LUT). */
const SATR_CINEMATIC =
  "normalize=blackpt=black:whitept=white:smoothing=0:independence=0," +
  "colortemperature=temperature=6500," +
  "colorbalance=rs=-0.05:gs=0.02:bs=0.06:rm=0.01:gm=0.00:bm=-0.02:rh=0.05:gh=0.02:bh=-0.03," +
  "curves=master='0/0.04 0.35/0.38 0.7/0.72 1/0.98'," +
  "eq=contrast=1.08:saturation=1.05:gamma=1.02";

/**
 * Game recipes. Every field is optional:
 * temperature  -1..1  warm (+) / cool (-)
 * tint         -1..1  magenta (+) / green (-)
 * exposure     stops
 * contrast     around mid grey, 1 = neutral
 * saturation   1 = neutral
 * gamma        >1 brightens mid tones
 * lift         raises blacks (fade)
 * shadows / highlights   [r, g, b] colour offsets weighted by luminance (split toning)
 */
const RECIPES = {
  warzone: {
    label: "Warzone / COD",
    params: { temperature: -0.05, contrast: 1.14, saturation: 0.92, gamma: 1.0, lift: 0.01, shadows: [-0.03, 0.01, 0.04], highlights: [0.04, 0.015, -0.03] },
  },
  fortnite: {
    label: "Fortnite",
    params: { temperature: 0.04, contrast: 1.06, saturation: 1.32, gamma: 1.04, highlights: [0.02, 0.01, 0.0] },
  },
  valorant: {
    label: "Valorant",
    params: { temperature: -0.02, tint: 0.03, contrast: 1.12, saturation: 1.15, gamma: 1.0, highlights: [0.035, -0.005, -0.01] },
  },
  apex: {
    label: "Apex",
    params: { temperature: 0.08, contrast: 1.1, saturation: 1.06, gamma: 1.02, shadows: [0.0, 0.005, 0.02], highlights: [0.045, 0.02, -0.02] },
  },
  eafc: {
    label: "EA FC",
    params: { temperature: 0.02, tint: -0.04, contrast: 1.06, saturation: 1.12, gamma: 1.05, exposure: 0.05 },
  },
  gta: {
    label: "GTA",
    params: { temperature: 0.12, contrast: 1.05, saturation: 1.08, gamma: 1.02, lift: 0.03, highlights: [0.04, 0.025, -0.02] },
  },
  minecraft: {
    label: "Minecraft",
    params: { temperature: 0.02, contrast: 1.04, saturation: 1.22, gamma: 1.08 },
  },
  horror: {
    label: "Horror",
    params: { temperature: -0.12, tint: -0.03, contrast: 1.22, saturation: 0.6, gamma: 0.92, exposure: -0.15, shadows: [-0.01, 0.02, 0.01] },
  },
  documentary: {
    label: "Documentary",
    params: { temperature: 0.03, contrast: 1.04, saturation: 0.95, gamma: 1.0, lift: 0.02 },
  },
  clean: {
    label: "Clean",
    params: { contrast: 1.03, saturation: 1.03 },
  },
};

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

/** Applies a recipe to one RGB triple (0..1). `strength` blends from identity (0) to the full recipe (1). */
function applyRecipe(r, g, b, params, strength = 1) {
  const p = params;
  let R = r, G = g, B = b;

  if (p.exposure) {
    const k = Math.pow(2, p.exposure);
    R *= k; G *= k; B *= k;
  }
  if (p.temperature) {
    R *= 1 + 0.12 * p.temperature;
    B *= 1 - 0.12 * p.temperature;
  }
  if (p.tint) {
    R *= 1 + 0.05 * p.tint;
    G *= 1 - 0.08 * p.tint;
    B *= 1 + 0.05 * p.tint;
  }
  if (p.contrast && p.contrast !== 1) {
    R = (R - 0.5) * p.contrast + 0.5;
    G = (G - 0.5) * p.contrast + 0.5;
    B = (B - 0.5) * p.contrast + 0.5;
  }
  if (p.gamma && p.gamma !== 1) {
    const inv = 1 / p.gamma;
    R = Math.pow(clamp01(R), inv);
    G = Math.pow(clamp01(G), inv);
    B = Math.pow(clamp01(B), inv);
  }
  const luma = 0.2126 * clamp01(R) + 0.7152 * clamp01(G) + 0.0722 * clamp01(B);
  if (p.saturation !== undefined && p.saturation !== 1) {
    R = luma + (R - luma) * p.saturation;
    G = luma + (G - luma) * p.saturation;
    B = luma + (B - luma) * p.saturation;
  }
  if (p.shadows) {
    const w = (1 - luma) * (1 - luma);
    R += p.shadows[0] * w; G += p.shadows[1] * w; B += p.shadows[2] * w;
  }
  if (p.highlights) {
    const w = luma * luma;
    R += p.highlights[0] * w; G += p.highlights[1] * w; B += p.highlights[2] * w;
  }
  if (p.lift) {
    R = p.lift + R * (1 - p.lift);
    G = p.lift + G * (1 - p.lift);
    B = p.lift + B * (1 - p.lift);
  }
  const s = clamp01(strength);
  return [clamp01(r + (R - r) * s), clamp01(g + (G - g) * s), clamp01(b + (B - b) * s)];
}

/** Adobe/Resolve .cube text (red varies fastest), as read by FFmpeg's lut3d. */
function buildCube(recipeId, { size = 33, strength = 1 } = {}) {
  const recipe = RECIPES[recipeId];
  if (!recipe) throw new Error(`unknown recipe '${recipeId}'`);
  const lines = [`TITLE "Satr ${recipe.label}"`, `LUT_3D_SIZE ${size}`, "DOMAIN_MIN 0.0 0.0 0.0", "DOMAIN_MAX 1.0 1.0 1.0"];
  const n = size - 1;
  for (let bi = 0; bi < size; bi++) {
    for (let gi = 0; gi < size; gi++) {
      for (let ri = 0; ri < size; ri++) {
        const [r, g, b] = applyRecipe(ri / n, gi / n, bi / n, recipe.params, strength);
        lines.push(`${r.toFixed(6)} ${g.toFixed(6)} ${b.toFixed(6)}`);
      }
    }
  }
  return lines.join("\n") + "\n";
}

/** FFmpeg-safe path for use inside a filter argument (Windows drive colons and backslashes escaped). */
function filterPath(p) {
  return p.replace(/\\/g, "/").replace(/:/g, "\\:").replace(/'/g, "\\'");
}

/** The grading part of a -vf chain: Satr cinematic, a recipe LUT file, or nothing. */
function gradingFilter(grading, cubePath) {
  if (!grading || grading.mode === "off") return "";
  if (grading.mode === "satr") return SATR_CINEMATIC;
  if (grading.mode === "recipe") {
    if (!cubePath) throw new Error("recipe grading needs a generated .cube file");
    return `lut3d=file='${filterPath(cubePath)}':interp=tetrahedral`;
  }
  throw new Error(`unknown grading mode '${grading.mode}'`);
}

module.exports = { SATR_CINEMATIC, RECIPES, applyRecipe, buildCube, gradingFilter, filterPath };

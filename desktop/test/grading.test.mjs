import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { clip, hasFfmpeg, require, workDir } from "./helpers.mjs";

const { RECIPES, SATR_CINEMATIC, applyRecipe, buildCube, gradingFilter, filterPath } = require("../src/main/grading.js");

describe("grading", () => {
  it("ships exactly the ten game recipes", () => {
    expect(Object.values(RECIPES).map((r) => r.label)).toEqual([
      "Warzone / COD", "Fortnite", "Valorant", "Apex", "EA FC", "GTA", "Minecraft", "Horror", "Documentary", "Clean",
    ]);
  });

  it("keeps the Satr cinematic chain verbatim", () => {
    expect(SATR_CINEMATIC).toBe(
      "normalize=blackpt=black:whitept=white:smoothing=0:independence=0,colortemperature=temperature=6500," +
        "colorbalance=rs=-0.05:gs=0.02:bs=0.06:rm=0.01:gm=0.00:bm=-0.02:rh=0.05:gh=0.02:bh=-0.03," +
        "curves=master='0/0.04 0.35/0.38 0.7/0.72 1/0.98',eq=contrast=1.08:saturation=1.05:gamma=1.02",
    );
  });

  it("strength 0 is the identity and every output stays in range", () => {
    for (const id of Object.keys(RECIPES)) {
      expect(applyRecipe(0.3, 0.5, 0.7, RECIPES[id].params, 0)).toEqual([0.3, 0.5, 0.7]);
      for (const v of [0, 0.25, 0.5, 0.75, 1]) {
        for (const c of applyRecipe(v, 1 - v, v / 2, RECIPES[id].params, 1)) {
          expect(c).toBeGreaterThanOrEqual(0);
          expect(c).toBeLessThanOrEqual(1);
        }
      }
    }
  });

  it("writes a well-formed 33^3 .cube for every recipe", () => {
    for (const id of Object.keys(RECIPES)) {
      const lines = buildCube(id).trim().split("\n");
      expect(lines[1]).toBe("LUT_3D_SIZE 33");
      const data = lines.filter((l) => /^[0-9.]+ [0-9.]+ [0-9.]+$/.test(l));
      expect(data.length).toBe(33 ** 3);
    }
    expect(() => buildCube("nope")).toThrow(/unknown recipe/);
  });

  it("escapes Windows paths for the lut3d filter", () => {
    expect(filterPath("C:\\Users\\Ali\\satr.cube")).toBe("C\\:/Users/Ali/satr.cube");
    expect(gradingFilter({ mode: "recipe" }, "/tmp/x.cube")).toBe("lut3d=file='/tmp/x.cube':interp=tetrahedral");
    expect(gradingFilter({ mode: "off" })).toBe("");
  });

  (hasFfmpeg ? it : it.skip)("FFmpeg accepts every recipe LUT and the Satr chain", () => {
    const src = clip("grade.mp4", { w: 64, h: 64, seconds: 1, audio: false });
    for (const id of Object.keys(RECIPES)) {
      const cube = join(workDir, `${id}.cube`);
      writeFileSync(cube, buildCube(id, { strength: 0.8 }));
      execFileSync("ffmpeg", ["-v", "error", "-i", src, "-frames:v", "1", "-vf", gradingFilter({ mode: "recipe" }, cube), "-f", "null", "-"]);
    }
    execFileSync("ffmpeg", ["-v", "error", "-i", src, "-frames:v", "1", "-vf", SATR_CINEMATIC, "-f", "null", "-"]);
  });
});

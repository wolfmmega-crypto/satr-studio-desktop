// Theme-aware Tailwind colours: every colour reads a CSS variable set by themes.css (dark / sand / light).
const v = (name) => `rgb(var(--c-${name}) / <alpha-value>)`;
module.exports = {
  white: v("white"),
  black: v("black"),
  transparent: "transparent",
  current: "currentColor",
  void: v("void"),
  ice: { DEFAULT: v("ice"), deep: v("ice-deep") },
  iris: v("iris"),
  abyss: v("abyss"),
  cyan: { 300: v("ice") },
  slate: { 100: v("s100"), 200: v("s200"), 300: v("s300"), 400: v("s400"), 500: v("s500"), 600: v("s600"), 950: v("s950") },
  emerald: { 100: v("em100"), 200: v("em200"), 300: v("em300") },
  amber: { 100: v("am100"), 200: v("am200"), 300: v("am300") },
  rose: { 100: v("ro100"), 200: v("ro200"), 300: v("ro300") },
};

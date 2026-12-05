/** Build: npx tailwindcss@3 -c frontend-src/tailwind.config.js -i frontend-src/input.css -o static/app.css --minify */
module.exports = {
  content: ["./static/index.html", "./static/app.js"],
  theme: {
    extend: {
      colors: {
        void: "#07080c",
        ice: { DEFAULT: "#7fe7ff", deep: "#38bdf8" },
        iris: "#a78bfa",
        abyss: "#2547d0",
      },
      fontFamily: {
        sans: ["Readex", '"Segoe UI"', "Tahoma", "system-ui", "sans-serif"],
        mono: ['ui-monospace', '"Cascadia Mono"', "Consolas", "monospace"],
      },
    },
  },
};

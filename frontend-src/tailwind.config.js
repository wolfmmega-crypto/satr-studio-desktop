/** Build: npx tailwindcss@3 -c frontend-src/tailwind.config.js -i frontend-src/input.css -o static/app.css --minify */
module.exports = {
  content: ["./static/index.html", "./static/app.js"],
  theme: {
    colors: require("./tw-colors.js"),
    extend: {
      fontFamily: {
        sans: ["Readex", '"Segoe UI"', "Tahoma", "system-ui", "sans-serif"],
        mono: ['ui-monospace', '"Cascadia Mono"', "Consolas", "monospace"],
      },
    },
  },
};

import * as esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";

const minify = !process.argv.includes("--no-minify") && process.env.NODE_ENV !== "development";
const jshSource = fs.readFileSync("payload/jsh.js", "utf8");
fs.mkdirSync("public/dist", { recursive: true });
fs.writeFileSync("public/dist/jsh.min.js", esbuild.transformSync(jshSource, { minify }).code);

const options = {
  entryPoints: ["src/app.js"],
  bundle: true,
  format: "esm",
  outdir: "public/dist",
  entryNames: "app",
  sourcemap: true,
  minify,
  loader: {
    ".css": "css",
    ".woff": "file",
    ".woff2": "file",
    ".ttf": "file",
  },
  logLevel: "info",
};

if (process.argv.includes("--watch")) {
  const ctx = await esbuild.context(options);
  await ctx.watch();
  console.log("[build] watching src/ for changes…");
} else {
  await esbuild.build(options);
  console.log("[build] wrote public/dist/app.js + app.css");
}

// Bundle the extension into dist/ (load it via chrome://extensions → 加载已解压的扩展程序).
import { build, context } from "esbuild";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
const watch = process.argv.includes("--watch");

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });
cpSync(join(root, "static"), dist, { recursive: true });
if (!existsSync(join(dist, "icons", "icon-128.png"))) {
  console.error("缺少图标：先运行 npm run icons");
  process.exit(1);
}

const options = {
  entryPoints: { app: join(root, "src/app/main.ts"), background: join(root, "src/background.ts") },
  outdir: dist,
  bundle: true,
  format: "iife",
  target: "chrome116",
  sourcemap: watch ? "inline" : false,
  minify: !watch,
  legalComments: "none",
  logLevel: "info",
};

if (watch) {
  const ctx = await context(options);
  await ctx.watch();
} else {
  await build(options);
}

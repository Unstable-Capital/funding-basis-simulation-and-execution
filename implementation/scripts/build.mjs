/**
 * Build the binaries into dist/ (git-ignored): esbuild bundles each entry point and its dependencies into one
 * CommonJS file (Node's single-executable applications run only CommonJS), then each bundle is injected into a copy
 * of the Node that runs this script (postject, as Node's SEA docs do). Run it with the Node in .node-version (24 LTS):
 * a binary embeds the Node that built it, so the build refuses any other. Nothing from the data directory (.env,
 * config/local.json, state) goes in: config/default.json and package.json are the only files the bundles import
 * besides code.
 *
 * Each artifact is written under a name of this build's own (dist/.<name>.<pid>.*) and renamed into place when done:
 * a rename replaces the file atomically, so a binary another process runs (the fork suite's swap-service while
 * another fork file rebuilds) is never written while it executes ("text file busy"), never missing, and never seen
 * half-written; two builds at once each finish, the last rename winning. dist/ itself is never removed.
 *
 *   npm run build   # dist/lfa, dist/swap-service, and their bundles dist/*.cjs
 */
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { build } from "esbuild";

const ROOT = resolve(import.meta.dirname, "..");
const DIST = join(ROOT, "dist");
const BINARIES = { lfa: "src/cli/lfa.ts", "swap-service": "src/cli/swap-service.ts" };
/** The fuse Node's SEA support looks for (docs: Single executable applications). */
const SENTINEL_FUSE = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2";
const POSTJECT = createRequire(import.meta.url).resolve("postject/dist/cli.js");

/** Run a build step quietly (postject's ELF library warns about every note section); its output only if it fails. */
function step(args) {
  const r = spawnSync(process.execPath, args, { cwd: ROOT, encoding: "utf8" });
  if (r.status !== 0) {
    process.stderr.write(r.stdout + r.stderr);
    throw new Error(`build step failed: node ${args.join(" ")}`);
  }
}

const NODE = readFileSync(join(ROOT, ".node-version"), "utf8").trim();
if (process.versions.node !== NODE) {
  console.error(`build: Node ${process.version} would be embedded in the binaries; run with Node ${NODE} (.node-version): PATH=~/.local/opt/node-v${NODE}-linux-x64/bin:$PATH`);
  process.exit(1);
}

/** The commit built, with "-dirty" when the working tree has changes: `lfa --version` reports it. */
function commit() {
  try {
    const git = (...args) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return git("rev-parse", "--short=12", "HEAD") + (git("status", "--porcelain", "--", ".") ? "-dirty" : "");
  } catch {
    return "unknown";
  }
}

mkdirSync(DIST, { recursive: true });
// What a build that died part-way left (its own names, its pid gone).
for (const f of readdirSync(DIST)) {
  const pid = Number(/^\.[^.]+(?:\.[^.]+)*?\.(\d+)\.[a-z.-]+$/.exec(f)?.[1]);
  if (!pid) continue;
  try {
    process.kill(pid, 0);
  } catch (err) {
    if (err.code === "ESRCH") rmSync(join(DIST, f), { force: true });
  }
}
const version = commit();
/** This build's own name for an artifact of `name` (renamed into place when done). */
const own = (name, ext) => join(DIST, `.${name}.${process.pid}.${ext}`);

for (const [name, entry] of Object.entries(BINARIES)) {
  const bundle = join(DIST, `${name}.cjs`);
  const exe = join(DIST, name);
  const tmp = { bundle: own(name, "cjs"), blob: own(name, "blob"), seaConfig: own(name, "sea-config.json"), exe: own(name, "exe") };
  try {
    await build({
      entryPoints: [join(ROOT, entry)],
      outfile: tmp.bundle,
      bundle: true,
      platform: "node",
      format: "cjs",
      target: "node24",
      // A binary has no source tree: config/load.ts then takes the data directory from --data-dir, LFA_DATA_DIR or the
      // default instead of the implementation directory.
      define: { "import.meta.url": "undefined", LFA_BUILD: JSON.stringify(version) },
      legalComments: "none",
      logLevel: "warning",
    });

    writeFileSync(tmp.seaConfig, JSON.stringify({ main: tmp.bundle, output: tmp.blob, disableExperimentalSEAWarning: true }));
    step(["--experimental-sea-config", tmp.seaConfig]);

    copyFileSync(process.execPath, tmp.exe);
    chmodSync(tmp.exe, 0o755);
    step([POSTJECT, tmp.exe, "NODE_SEA_BLOB", tmp.blob, "--sentinel-fuse", SENTINEL_FUSE]);
    // Into place, each in one step (a rename within dist/ is atomic): a process running the old binary keeps its file.
    renameSync(tmp.bundle, bundle);
    renameSync(tmp.exe, exe);
  } finally {
    for (const f of Object.values(tmp)) rmSync(f, { force: true });
  }
  const mb = (path) => `${(statSync(path).size / 1e6).toFixed(1)} MB`;
  console.log(`dist/${name}: ${mb(exe)} (bundle ${mb(bundle)}, Node ${process.version}, ${version})`);
}

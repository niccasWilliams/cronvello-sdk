#!/usr/bin/env node
/**
 * Checks the package as npm would ship it: packs the built repo, unpacks the tarball and
 * runs the `cronvello` binary from there through a symlink, the way npm links a `bin`.
 *
 *   node scripts/pack-check.mjs [packageDir]      (run `npm run build` first)
 *
 * This is the only home of the CLI smoke test. CI and publish call it as `npm run pack:check`,
 * and the merge gate (node-boss, ciStepCoverage) runs exactly this path as part of the CI build.
 * Shell lines inside a workflow would run in GitHub only. No network needed.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const TIMEOUT_MS = 60_000;

/** Runs a command and returns its stdout; anything but exit 0 throws with the cause. */
function run(label, command, args, options = {}) {
  const r = spawnSync(command, args, { encoding: "utf8", timeout: TIMEOUT_MS, ...options });
  if (r.error) throw new Error(`${label}: ${r.error.message}`);
  if (r.status !== 0) {
    const how = r.signal ? `signal ${r.signal}` : `exit ${r.status}`;
    throw new Error(`${label}: ${how}\n${`${r.stdout}${r.stderr}`.trim()}`);
  }
  return r.stdout.trim();
}

/** Every file path named in an `exports` value, however deeply nested. */
function exportTargets(value) {
  if (typeof value === "string") return [value];
  return value && typeof value === "object" ? Object.values(value).flatMap(exportTargets) : [];
}

function check(root, work) {
  const tarballDir = join(work, "tarball");
  mkdirSync(tarballDir);
  // --ignore-scripts: check the dist that was built, do not build another one.
  run("npm pack", "npm", ["pack", "--ignore-scripts", "--pack-destination", tarballDir], {
    cwd: root,
    env: { ...process.env, npm_config_cache: join(work, "npm-cache"), npm_config_update_notifier: "false" },
  });
  const [filename] = readdirSync(tarballDir);
  if (!filename) throw new Error("npm pack: exit 0 but no tarball");
  run("unpack", "tar", ["-xzf", join(tarballDir, filename), "-C", work]);

  const shipped = join(work, "package");
  const pkg = JSON.parse(readFileSync(join(shipped, "package.json"), "utf8"));
  const bin = pkg.bin?.cronvello;
  if (!bin) throw new Error("package.json has no bin.cronvello");
  const missing = [...new Set([bin, ...exportTargets(pkg.exports)])].filter((file) => !existsSync(join(shipped, file)));
  if (missing.length > 0) throw new Error(`missing in the tarball: ${missing.join(", ")}`);

  const cli = join(work, "cronvello");
  symlinkSync(join(shipped, bin), cli);
  const cronvello = (arg) => run(`cronvello ${arg}`, process.execPath, [cli, arg], { cwd: work });
  const version = cronvello("--version");
  if (version !== pkg.version) throw new Error(`cronvello --version: got "${version}", package.json says "${pkg.version}"`);
  for (const arg of ["--help", "secret"]) {
    if (cronvello(arg) === "") throw new Error(`cronvello ${arg}: exit 0 but no output`);
  }
  return `${filename}: exports present, cronvello --version/--help/secret ok`;
}

const work = mkdtempSync(join(tmpdir(), "cronvello-pack-check-"));
try {
  console.log(`[pack-check] ${check(resolve(process.argv[2] ?? "."), work)}`);
} catch (error) {
  console.error(`[pack-check] ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}

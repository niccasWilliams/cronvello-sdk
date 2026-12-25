import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const script = resolve(__dirname, "../../scripts/pack-check.mjs");
const manifest = {
  name: "pack-check-fixture",
  version: "1.2.3",
  type: "module",
  files: ["dist"],
  bin: { cronvello: "./dist/cli.js" } as Record<string, string>,
  exports: { ".": { import: { types: "./dist/index.d.ts", default: "./dist/index.js" } } },
};
const answers = { "--version": 'console.log("1.2.3")', "--help": 'console.log("usage")', secret: 'console.log("s3cret")' };

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "pack-check-test-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function packCheck(over: { cli?: Partial<typeof answers>; files?: string[]; pkg?: Partial<typeof manifest>; path?: string } = {}) {
  mkdirSync(join(dir, "dist"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ ...manifest, ...over.pkg }));
  for (const file of over.files ?? ["index.js", "index.d.ts", "cli.js"]) writeFileSync(join(dir, "dist", file), "");
  if (!over.files || over.files.includes("cli.js")) {
    const cases = Object.entries({ ...answers, ...over.cli }).map(([arg, body]) => `case ${JSON.stringify(arg)}: ${body}; break;`);
    writeFileSync(join(dir, "dist/cli.js"), `switch (process.argv[2]) { ${cases.join("\n")} }`);
  }
  const r = spawnSync(process.execPath, [script, dir], {
    encoding: "utf8",
    env: { ...process.env, ...(over.path === undefined ? {} : { PATH: over.path }) },
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

describe("scripts/pack-check.mjs", { timeout: 30_000 }, () => {
  it("passes for a complete package with a working binary", () => {
    const r = packCheck();
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("pack-check-fixture-1.2.3.tgz");
  });

  it.each([
    ["a version other than package.json", { cli: { "--version": 'console.log("0.0.0")' } }, 'got "0.0.0", package.json says "1.2.3"'],
    ["a crashing --help, with exit code and stderr", { cli: { "--help": 'console.error("boom"); process.exit(3)' } }, "cronvello --help: exit 3\nboom"],
    ["a binary killed by a signal", { cli: { "--help": 'process.kill(process.pid, "SIGKILL"); setTimeout(() => {}, 9999)' } }, "cronvello --help: signal SIGKILL"],
    ["an empty secret", { cli: { secret: "" } }, "cronvello secret: exit 0 but no output"],
    ["a secret command that prints but fails", { cli: { secret: 'console.log("x"); process.exitCode = 1' } }, "cronvello secret: exit 1"],
    ["an unbuilt package, naming every missing file", { files: [] }, "missing in the tarball: ./dist/cli.js, ./dist/index.d.ts, ./dist/index.js"],
    ["a single missing export target", { files: ["index.js", "cli.js"] }, "missing in the tarball: ./dist/index.d.ts"],
    ["a built file that `files` leaves out", { pkg: { files: ["dist/cli.js"] } }, "missing in the tarball: ./dist/index.d.ts, ./dist/index.js"],
    ["a package without the binary", { pkg: { bin: {} } }, "package.json has no bin.cronvello"],
    ["a package npm cannot pack", { pkg: { version: "" } }, "npm pack: exit 1"],
  ])("fails for %s", (_name, over, message) => {
    const r = packCheck(over);
    expect(r.stderr).toContain(message);
    expect(r.code).toBe(1);
  });
  it("fails when npm is not found, naming the cause", () => {
    const r = packCheck({ path: join(dir, "dist") });
    expect(r.stderr).toContain("npm pack: spawnSync npm ENOENT");
    expect(r.code).toBe(1);
  });

  it("fails when npm reports success without writing a tarball", () => {
    const fake = join(dir, "fake-bin");
    mkdirSync(fake);
    writeFileSync(join(fake, "npm"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const r = packCheck({ path: fake });
    expect(r.stderr).toContain("npm pack: exit 0 but no tarball");
    expect(r.code).toBe(1);
  });
});

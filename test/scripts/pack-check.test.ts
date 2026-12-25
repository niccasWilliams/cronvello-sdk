import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { dir, packCheck } from "../helpers/pack-check-fixture.js";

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

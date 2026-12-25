import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach } from "vitest";

/**
 * A small package on disk with a scripted `cronvello` binary, checked by scripts/pack-check.mjs.
 * The binary refuses to run under any name but `cronvello`, so a check that stops calling it
 * through the symlink npm would create turns red.
 */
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

export let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "pack-check-test-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

export function packCheck(over: { cli?: Partial<typeof answers>; files?: string[]; pkg?: Partial<typeof manifest>; path?: string } = {}) {
  mkdirSync(join(dir, "dist"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ ...manifest, ...over.pkg }));
  for (const file of over.files ?? ["index.js", "index.d.ts", "cli.js"]) writeFileSync(join(dir, "dist", file), "");
  if (!over.files || over.files.includes("cli.js")) {
    const cases = Object.entries({ ...answers, ...over.cli }).map(([arg, body]) => `case ${JSON.stringify(arg)}: ${body}; break;`);
    writeFileSync(join(dir, "dist/cli.js"), `if (!process.argv[1].endsWith("/cronvello")) throw new Error("not called through the symlink");\nswitch (process.argv[2]) { ${cases.join("\n")} }`);
  }
  const r = spawnSync(process.execPath, [script, dir], {
    encoding: "utf8",
    env: { ...process.env, ...(over.path === undefined ? {} : { PATH: over.path }) },
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

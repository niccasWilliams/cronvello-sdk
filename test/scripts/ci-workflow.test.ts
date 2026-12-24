import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(resolve(__dirname, "../..", path), "utf8");

/**
 * What the merge gate (node-boss, `ciStepCoverage` in src/lib/agent/merged-proof.ts) runs itself for
 * a CI step: command in ci.yml -> the script line it recognises. A CI step outside this list would be
 * checked by GitHub only, after the merge. Put new checks into one of these scripts.
 */
const GATED: Record<string, string | null> = {
  "npm ci --no-audit --no-fund": null, // preparation, no check
  "npm run typecheck": "tsc -p tsconfig.test.json",
  "npm run coverage": "vitest run --coverage",
  "npm run build": "tsup",
  "npm run pack:check": "node scripts/pack-check.mjs",
};

/** The value of every `run:` key; a block scalar shows up as `|` and is therefore never in GATED. */
const runSteps = (yaml: string) => [...yaml.matchAll(/^\s*(?:- )?run:[ \t]*(.*)$/gm)].map((m) => m[1]!.trim());

describe("ci.yml runs only what the merge gate runs too", () => {
  const scripts = (JSON.parse(read("package.json")) as { scripts: Record<string, string> }).scripts;

  it("has exactly the gated steps, build before the pack check", () => {
    expect(runSteps(read(".github/workflows/ci.yml"))).toEqual(Object.keys(GATED));
  });

  it("each step resolves to the command the gate recognises", () => {
    for (const [command, line] of Object.entries(GATED)) {
      if (line !== null) expect([command, scripts[command.replace("npm run ", "")]]).toEqual([command, line]);
    }
  });

  it("sees inline shell and block scalars as steps outside the list", () => {
    const steps = runSteps("      - run: node /tmp/cronvello --help\n      - name: x\n        run: |\n          test -n x\n");
    expect(steps).toEqual(["node /tmp/cronvello --help", "|"]);
    expect(steps.some((step) => step in GATED)).toBe(false);
  });

  it("publish.yml checks the package after the build and before publishing", () => {
    const steps = runSteps(read(".github/workflows/publish.yml"));
    const at = steps.indexOf("npm run pack:check");
    expect(at).toBeGreaterThan(steps.indexOf("npm run build"));
    expect(at).toBeLessThan(steps.findIndex((step) => step.startsWith("npm publish")));
  });
});

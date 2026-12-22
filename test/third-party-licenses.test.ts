import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { bundledInputs, thirdPartyLicenses } from "../scripts/third-party-licenses.mjs";

const root = mkdtempSync(path.join(os.tmpdir(), "cg-licenses-"));
after(() => rmSync(root, { recursive: true, force: true }));

function addPackage(dir: string, manifest: object, files: Record<string, string>): string {
  mkdirSync(path.join(root, dir), { recursive: true });
  writeFileSync(path.join(root, dir, "package.json"), JSON.stringify(manifest));
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(root, dir, name), text);
  return `${dir}/index.js`;
}

describe("third-party licenses", () => {
  it("lists only inputs that reach an output", () => {
    const outputs = { "dist/index.js": { inputs: { "a.js": { bytesInOutput: 3 }, "b.js": { bytesInOutput: 0 } } } };
    assert.deepEqual(bundledInputs({ outputs }), ["a.js"]);
  });

  it("writes license and notice texts once per package, in a fixed order", () => {
    const zeta = addPackage(
      "node_modules/zeta",
      { name: "zeta", version: "1.0.0", license: "MIT" },
      { LICENSE: "zeta terms\r\n" },
    );
    const alpha = addPackage(
      "node_modules/zeta/node_modules/@s/alpha",
      { name: "@s/alpha", version: "2.0.0", license: "Apache-2.0" },
      { "LICENSE.txt": "alpha terms", NOTICE: "alpha notice" },
    );
    const text = thirdPartyLicenses([zeta, "src/index.ts", alpha, zeta], root);
    assert.equal(text, thirdPartyLicenses([alpha, zeta], root));
    assert.match(text, /\(2 packages\):\n\n@s\/alpha@2\.0\.0\nzeta@1\.0\.0\n/);
    assert.match(text, /@s\/alpha@2\.0\.0 \(Apache-2\.0\)[\s\S]*alpha terms[\s\S]*alpha notice[\s\S]*zeta terms\n/);
    assert.ok(!text.includes("\r"));
  });

  it("fails without a license field or a license file", () => {
    const noField = addPackage("node_modules/no-field", { name: "no-field", version: "1.0.0" }, { LICENSE: "x" });
    const noFile = addPackage(
      "node_modules/no-file",
      { name: "no-file", version: "1.0.0", license: "MIT" },
      { NOTICE: "x" },
    );
    assert.throws(() => thirdPartyLicenses([noField], root), /no-field@1\.0\.0 has no license field/);
    assert.throws(() => thirdPartyLicenses([noFile], root), /no-file@1\.0\.0 has no license file/);
  });
});

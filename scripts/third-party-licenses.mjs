// Writes the licenses of every third-party package redistributed in dist/ (run by tsup.config.ts).
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const LICENSE_FILE = /^(licen[cs]e|copying)/i;
const NOTICE_FILE = /^(notice|third[-_ ]?party[-_ ]?notice)/i;
const PACKAGE_DIR = /^(?:.*[\\/])?node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+/;

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Files of an esbuild metafile that put at least one byte into an output. */
export function bundledInputs(metafile) {
  return Object.values(metafile.outputs).flatMap((output) =>
    Object.entries(output.inputs)
      .filter(([, input]) => input.bytesInOutput > 0)
      .map(([file]) => file),
  );
}

function describePackage(dir) {
  const { name, version, license } = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  const id = `${name}@${version}`;
  if (typeof license !== "string" || !license) throw new Error(`${id} has no license field (${dir})`);
  const files = readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && (LICENSE_FILE.test(e.name) || NOTICE_FILE.test(e.name)))
    .map((e) => e.name)
    .sort(compare);
  if (!files.some((f) => LICENSE_FILE.test(f))) throw new Error(`${id} has no license file (${dir})`);
  const texts = files.map((file) => {
    const text = readFileSync(path.join(dir, file), "utf8").replaceAll("\r\n", "\n").trimEnd();
    return `--- ${file} ---\n\n${text}\n`;
  });
  return { id, name, version, section: `${"=".repeat(80)}\n${id} (${license})\n\n${texts.join("\n")}` };
}

/** `files`: paths of the redistributed files; those outside node_modules are first-party. */
export function thirdPartyLicenses(files, root = process.cwd()) {
  const dirs = new Set();
  for (const file of files) {
    const match = PACKAGE_DIR.exec(file);
    if (match) dirs.add(path.resolve(root, match[0]));
  }
  const packages = new Map();
  for (const dir of [...dirs].sort(compare)) {
    if (!existsSync(path.join(dir, "package.json"))) throw new Error(`no package.json in ${dir}`);
    const found = describePackage(dir);
    packages.set(found.id, found);
  }
  const sorted = [...packages.values()].sort((a, b) => compare(a.name, b.name) || compare(a.version, b.version));
  const list = sorted.map((p) => p.id).join("\n");
  const header = `Third-party software redistributed in dist/ (${sorted.length} packages):\n\n${list}\n`;
  return `${[header, ...sorted.map((p) => p.section)].join("\n")}`;
}

export function writeThirdPartyLicenses(files, outFile) {
  const text = thirdPartyLicenses(files);
  mkdirSync(path.dirname(outFile), { recursive: true });
  writeFileSync(outFile, text);
}

#!/usr/bin/env node
// Repository consistency checks. Run with: node scripts/check-repo.mjs (from any directory).
//
// - lib/kinds.tsv: every kind has a known family and the functions its family needs
// - lib/catalog.tsv: 7 tab-separated columns, unique names, known kinds, and every referenced path or
//   requirement exists; descriptions are present except for pi-skill rows (read from SKILL.md)
// - every pi-extensions/extensions entry, pi-skills/skills folder, and pi-extensions/prompts file is in the
//   catalog, and every pi catalog row points at a real entry
// - each pi-roam-plugin row is a Pi Roam plugin folder (plugin.json and README.md) or a repository whose
//   package.json lists its plugin folders in chord.plugins
// - pi-package and pi-roam-source rows name an npm: spec or a git: spec pinned to a tag or commit
// - each skill's SKILL.md front matter has name = folder and a non-empty description
// - special-function rows have _installed and _install functions in lib/system-items.sh
// - README category rows list their pi items, and README has a row for every category
// - the installers that ./setup replaced are gone
// - configs/zed/settings.json parses as JSON with comments and trailing commas (JSONC)

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path) => readFileSync(join(root, path), "utf8");
const exists = (path) => existsSync(join(root, path));
const isDirectory = (path) => statSync(path).isDirectory();
const failures = [];
const fail = (message) => failures.push(message);

// ── kinds ────────────────────────────────────────────────────────────────────
// Rows of a TSV file, with "-" read as empty. An empty field is an error: bash's `read` folds runs of tabs
// together, so an empty field would shift every later column. Write "-" instead.
const tsvRows = (path) => read(path).split("\n")
  .filter((line) => line.length > 0 && !line.startsWith("#"))
  .map((line, index) => {
    const fields = line.split("\t");
    if (fields.some((field) => field === "")) fail(`${path} row ${index + 1} has an empty column; use "-" for empty`);
    return fields.map((field) => (field === "-" ? "" : field));
  });
const systemItems = read("lib/system-items.sh");
const piItems = read("lib/pi-items.sh");
const defines = (text, fn) => new RegExp(`^${fn}\\(\\)`, "m").test(text);
const KINDS = new Map();
for (const [index, row] of tsvRows("lib/kinds.tsv").entries()) {
  if (row.length !== 6) {
    fail(`lib/kinds.tsv row ${index + 1} has ${row.length} columns, expected 6`);
    continue;
  }
  const [kind, family, target, name, flags, notify] = row;
  KINDS.set(kind, { family, target, name, flags, notify });
  if (!["machine", "copy", "package", "source"].includes(family)) fail(`kind ${kind} has unknown family "${family}"`);
  if (family === "machine") {
    for (const suffix of ["installed", "install"]) {
      const fn = `kind_${kind.replace(/-/g, "_")}_${suffix}`;
      if (!defines(systemItems, fn)) fail(`machine kind ${kind} has no ${fn} in lib/system-items.sh`);
    }
  }
  if (family === "copy") {
    if (!target || !defines(piItems, target)) fail(`copy kind ${kind} has no target function "${target}" in lib/pi-items.sh`);
    if (!["source", "name"].includes(name)) fail(`copy kind ${kind} name must be "source" or "name", not "${name}"`);
  }
  for (const flag of flags.split(" ").filter(Boolean)) {
    if (!["pi-dir", "private"].includes(flag)) fail(`kind ${kind} has unknown flag "${flag}"`);
  }
  if (notify && !["pi", "roam"].includes(notify)) fail(`kind ${kind} has unknown notify "${notify}"`);
}
const familyOf = (kind) => KINDS.get(kind)?.family;

// ── catalog ──────────────────────────────────────────────────────────────────
const rows = tsvRows("lib/catalog.tsv");
const items = [];
const names = new Set();
for (const [index, row] of rows.entries()) {
  if (row.length !== 7) {
    fail(`lib/catalog.tsv row ${index + 1} has ${row.length} columns, expected 7`);
    continue;
  }
  const [name, category, kind, probe, source, requires, description] = row;
  items.push({ name, category, kind, probe, source, requires: requires.split(" ").filter(Boolean), description });
}

const readmeCategories = read("README.md");
const catalogCategories = [...new Set(items.map((item) => item.category))];
for (const item of items) {
  if (names.has(item.name)) fail(`catalog name "${item.name}" is used twice`);
  names.add(item.name);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(item.name)) fail(`catalog name "${item.name}" must be lowercase words joined by hyphens`);
  if (!KINDS.has(item.kind)) fail(`catalog item ${item.name} has unknown kind "${item.kind}"`);
  if (item.kind !== "pi-skill" && !item.description) fail(`catalog item ${item.name} has no description`);
  if (item.kind === "formula" && !item.probe) fail(`formula ${item.name} has no probe command`);
  if (["formula", "cask"].includes(item.kind) && !item.source) fail(`${item.kind} ${item.name} has no brew name`);
  if (item.kind === "config" && (!item.probe || !item.source || !exists(item.source))) {
    fail(`config ${item.name} needs a probe path and an existing source file`);
  }
  if (item.kind === "special-function") {
    const fn = item.name.replace(/-/g, "_");
    for (const suffix of ["installed", "install"]) {
      if (!new RegExp(`^special_${fn}_${suffix}\\(\\)`, "m").test(systemItems)) {
        fail(`special-function ${item.name} has no special_${fn}_${suffix} in lib/system-items.sh`);
      }
    }
    // The source is a repository file, or an npm spec for an npm global (the pi item).
    if (item.source && !item.source.startsWith("npm:") && !exists(item.source)) fail(`special-function ${item.name} points at missing ${item.source}`);
  }
  if (familyOf(item.kind) === "copy" && !exists(item.source)) {
    fail(`${item.kind} ${item.name} points at missing ${item.source}`);
  }
  // Pi packages and Pi Roam plugin sources come from npm (npm:name@version) or from a pinned git ref
  // (git:host/owner/repo@tag-or-commit).
  if (["package", "source"].includes(familyOf(item.kind)) && !item.source.startsWith("npm:")) {
    if (!item.source.startsWith("git:")) fail(`${item.kind} ${item.name} must be an npm: or git: spec`);
    // The ref must pin: a commit SHA (7 to 40 hex characters) or a version tag (v and a digit, such as v1.2.0).
    // A branch name would move under the pin.
    else if (!/^git:[A-Za-z0-9.-]+(\/[A-Za-z0-9._-]+){2,}@([0-9a-f]{7,40}|v[0-9][A-Za-z0-9._-]*)$/.test(item.source)) {
      fail(`${item.kind} ${item.name}: a git: spec is git:host/owner/repo@ref, where ref is a commit SHA or a v1.2.3 tag`);
    }
  }
  for (const required of item.requires) {
    if (!rows.some((row) => row[0] === required)) fail(`${item.name} requires ${required}, which is not in the catalog`);
  }
}
// A copied item with npm dependencies needs npm, so it must require node directly. Through pi is not enough:
// an installed pi does not select its own requirements, and a pi that did not come from npm brings no npm.
for (const item of items.filter((entry) => familyOf(entry.kind) === "copy" && exists(join(entry.source, "package.json")))) {
  const pkg = JSON.parse(read(join(item.source, "package.json")));
  if (Object.keys(pkg.dependencies ?? {}).length && !item.requires.includes("node")) {
    fail(`${item.name} has npm dependencies, so it must require node directly`);
  }
}
// A name typed on the command line is either an item or a category; the same name for both would hide one.
for (const category of catalogCategories) {
  if (names.has(category)) fail(`category "${category}" has the same name as an item; rename one of them`);
}
for (const category of catalogCategories) {
  if (!readmeCategories.split("\n").some((line) => line.startsWith(`| \`${category}\` |`))) {
    fail(`README has no \`${category}\` category row`);
  }
}

// ── pi folders against the catalog ──────────────────────────────────────────
const catalogSources = (kind) => new Set(items.filter((item) => item.kind === kind).map((item) => item.source));
function folderEntries(relative, accept) {
  return readdirSync(join(root, relative)).filter((entry) => accept(join(root, relative, entry), entry)).map((entry) => `${relative}/${entry}`);
}

const extensionFiles = folderEntries("pi-extensions/extensions", (path, entry) => entry.endsWith(".ts") || isDirectory(path));
const extensionSources = catalogSources("pi-extension");
for (const path of extensionFiles) if (!extensionSources.has(path)) fail(`${path} is not in lib/catalog.tsv`);
for (const path of extensionSources) if (!extensionFiles.includes(path)) fail(`catalog lists ${path}, which is not in pi-extensions/extensions`);
for (const item of items.filter((entry) => entry.kind === "pi-extension")) {
  if (basename(item.source).replace(/\.ts$/, "") !== item.name) fail(`extension ${item.name} source ${item.source} does not match its name`);
}

const promptFiles = folderEntries("pi-extensions/prompts", (path, entry) => entry.endsWith(".md"));
const promptSources = catalogSources("pi-prompt");
for (const path of promptFiles) if (!promptSources.has(path)) fail(`${path} is not in lib/catalog.tsv`);
for (const path of promptSources) if (!promptFiles.includes(path)) fail(`catalog lists prompt ${path}, which does not exist`);

const skillFolders = folderEntries("pi-skills/skills", (path) => isDirectory(path));
const skillSources = catalogSources("pi-skill");
for (const path of skillFolders) if (!skillSources.has(path)) fail(`${path} is not in lib/catalog.tsv`);
for (const path of skillSources) if (!skillFolders.includes(path)) fail(`catalog lists skill ${path}, which is not in pi-skills/skills`);
for (const path of skillFolders) {
  const file = join(path, "SKILL.md");
  if (!exists(file)) {
    fail(`${path}: missing SKILL.md`);
    continue;
  }
  const fields = frontMatter(read(file));
  if (!fields) {
    fail(`${file}: no front matter`);
    continue;
  }
  if (fields.name !== basename(path)) fail(`${file}: name is "${fields.name ?? ""}", expected "${basename(path)}"`);
  if (!fields.description) fail(`${file}: description is empty`);
}

// ── Pi Roam plugins ─────────────────────────────────────────────────────────
// Pi Roam loads a folder in its plugins folder as one plugin (plugin.json) or as a repository whose
// package.json names its plugin folders in "chord": { "plugins": [...] }.
for (const item of items.filter((entry) => entry.kind === "pi-roam-plugin")) {
  if (!exists(item.source) || !isDirectory(join(root, item.source))) {
    fail(`pi-roam-plugin ${item.name} source ${item.source} must be a folder`);
    continue;
  }
  let pluginDirs = [item.source];
  let repoVersion;
  if (!exists(join(item.source, "plugin.json"))) {
    let pkg = {};
    try { pkg = JSON.parse(read(join(item.source, "package.json"))); } catch { /* reported below */ }
    pluginDirs = (pkg.chord?.plugins ?? []).map((folder) => join(item.source, folder));
    repoVersion = pkg.version;
    if (!pluginDirs.length) fail(`pi-roam-plugin ${item.name}: ${item.source} has no plugin.json and no package.json chord.plugins`);
  }
  for (const dir of pluginDirs) {
    let manifest;
    try { manifest = JSON.parse(read(join(dir, "plugin.json"))); } catch {
      fail(`pi-roam-plugin ${item.name}: ${dir}/plugin.json is missing or not JSON`);
      continue;
    }
    for (const field of ["name", "version", "title", "description"]) {
      if (!manifest[field]) fail(`pi-roam-plugin ${item.name}: ${dir}/plugin.json has no ${field}`);
    }
    if (repoVersion && manifest.version !== repoVersion) fail(`pi-roam-plugin ${item.name}: ${dir}/plugin.json version ${manifest.version} differs from package.json ${repoVersion}`);
    if (!exists(join(dir, "README.md"))) fail(`pi-roam-plugin ${item.name}: ${dir}/README.md is missing (Pi Roam requires it)`);
  }
}

// ── README rows ─────────────────────────────────────────────────────────────
function readmeRow(label) {
  const line = read("README.md").split("\n").find((text) => text.startsWith(`| \`${label}\` |`));
  if (!line) return [];
  return line.split("|")[2].split(",").map((item) => item.trim()).filter(Boolean);
}
const extensionRow = readmeRow("pi-extensions");
const packageNames = items.filter((item) => ["pi-extension", "pi-package"].includes(item.kind)).map((item) => item.name);
const skillRow = readmeRow("pi-skills");
const skillNames = items.filter((item) => item.kind === "pi-skill").map((item) => item.name);
for (const name of packageNames) if (!extensionRow.includes(name)) fail(`README pi-extensions row is missing ${name}`);
for (const name of extensionRow) if (!packageNames.includes(name)) fail(`README pi-extensions row lists ${name}, which is not a pi extension or package`);
for (const name of skillNames) if (!skillRow.includes(name)) fail(`README pi-skills row is missing skill ${name}`);
for (const name of skillRow) if (!skillNames.includes(name)) fail(`README pi-skills row lists ${name}, which is not a pi skill`);
const roamRow = readmeRow("pi-roam-plugins");
const roamNames = items.filter((item) => ["pi-roam-plugin", "pi-roam-source"].includes(item.kind)).map((item) => item.name);
for (const name of roamNames) if (!roamRow.includes(name)) fail(`README pi-roam-plugins row is missing ${name}`);
for (const name of roamRow) if (!roamNames.includes(name)) fail(`README pi-roam-plugins row lists ${name}, which is not a pi-roam-plugin or pi-roam-source`);

// ── replaced installers must be gone ────────────────────────────────────────
for (const gone of ["init_macos.sh", "pi-extensions/setup.sh", "pi-skills/setup.sh", "pi-extensions/manifest.tsv"]) {
  if (exists(gone)) fail(`${gone} should have been replaced by ./setup and lib/catalog.tsv`);
}
if (!exists("setup")) fail("setup entry point is missing");

// ── Zed settings are JSONC ──────────────────────────────────────────────────
// Strips // and /* */ comments and trailing commas outside strings, then parses the result.
function parseJsonc(text) {
  let withoutComments = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    const next = text[i + 1];
    if (inString) {
      withoutComments += char;
      if (char === "\\") { withoutComments += next ?? ""; i++; }
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
      withoutComments += char;
    } else if (char === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      withoutComments += "\n";
    } else if (char === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
    } else {
      withoutComments += char;
    }
  }
  let json = "";
  inString = false;
  for (let i = 0; i < withoutComments.length; i++) {
    const char = withoutComments[i];
    if (inString) {
      json += char;
      if (char === "\\") { json += withoutComments[i + 1] ?? ""; i++; }
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    if (char === ",") {
      const rest = withoutComments.slice(i + 1).trimStart();
      if (rest.startsWith("}") || rest.startsWith("]")) continue;
    }
    json += char;
  }
  return JSON.parse(json);
}

try {
  parseJsonc(read("configs/zed/settings.json"));
} catch (error) {
  fail(`configs/zed/settings.json does not parse as JSONC: ${error.message}`);
}

// Reads the `key: value` pairs of a SKILL.md front matter block. Folded or literal values continue on indented lines.
function frontMatter(text) {
  const lines = text.split("\n").map((line) => line.replace(/\r$/, ""));
  if (lines[0] !== "---") return undefined;
  const end = lines.indexOf("---", 1);
  if (end < 0) return undefined;
  const body = lines.slice(1, end);
  const fields = {};
  body.forEach((line, index) => {
    const match = /^([A-Za-z_-]+):\s*(.*)$/.exec(line);
    if (!match) return;
    let value = match[2].trim().replace(/^(["'])(.*)\1$/, "$2");
    if (value === "" || /^[>|][-+]?$/.test(value)) {
      const continued = [];
      for (let next = index + 1; next < body.length && /^\s+\S/.test(body[next]); next++) continued.push(body[next].trim());
      value = continued.join(" ");
    }
    fields[match[1]] = value;
  });
  return fields;
}

if (failures.length) {
  console.error(failures.map((message) => `FAIL: ${message}`).join("\n"));
  process.exit(1);
}
console.log(`ok: ${items.length} catalog items, ${skillFolders.length} skills, ${extensionFiles.length} extensions, README rows, and Zed JSONC`);

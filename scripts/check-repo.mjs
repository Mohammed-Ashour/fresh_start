#!/usr/bin/env node
// Repository consistency checks. Run with: node scripts/check-repo.mjs (from any directory).
//
// - every pi-skills/skills/<name>/SKILL.md has front matter with name = folder and a non-empty description
// - the README `pi-skills` row lists every skill folder, and no skill that does not exist
// - every pi-extensions/extensions entry is in pi-extensions/manifest.tsv and the README `pi-extensions` row,
//   and neither points at a missing extension (npm packages in PACKAGES are the only exception)
// - configs/zed/settings.json parses as JSON with comments and trailing commas (JSONC)

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path) => readFileSync(join(root, path), "utf8");
const failures = [];
const fail = (message) => failures.push(message);
const isDirectory = (path) => statSync(path).isDirectory();

// Extensions the README lists that are npm packages, not folders in extensions/.
const PACKAGES = new Set(["pi-web-access"]);

function readmeRow(label) {
  const line = read("README.md").split("\n").find((text) => text.startsWith(`| \`${label}\` |`));
  if (!line) {
    fail(`README.md has no \`${label}\` row`);
    return [];
  }
  return line.split("|")[2].split(",").map((item) => item.trim()).filter(Boolean);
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

// Skills
const skillsDir = join(root, "pi-skills/skills");
const skills = readdirSync(skillsDir).filter((name) => isDirectory(join(skillsDir, name))).sort();
for (const name of skills) {
  const file = join(skillsDir, name, "SKILL.md");
  if (!existsSync(file)) {
    fail(`pi-skills/skills/${name}: missing SKILL.md`);
    continue;
  }
  const fields = frontMatter(readFileSync(file, "utf8"));
  if (!fields) {
    fail(`pi-skills/skills/${name}/SKILL.md: no front matter`);
    continue;
  }
  if (fields.name !== name) fail(`pi-skills/skills/${name}/SKILL.md: name is "${fields.name ?? ""}", expected "${name}"`);
  if (!fields.description) fail(`pi-skills/skills/${name}/SKILL.md: description is empty`);
}
const skillRow = readmeRow("pi-skills");
for (const name of skills) if (!skillRow.includes(name)) fail(`README pi-skills row is missing skill ${name}`);
for (const item of skillRow) if (!skills.includes(item)) fail(`README pi-skills row lists ${item}, which is not in pi-skills/skills`);

// Extensions
const extensionsDir = join(root, "pi-extensions/extensions");
const extensions = readdirSync(extensionsDir)
  .filter((name) => name.endsWith(".ts") || isDirectory(join(extensionsDir, name)))
  .map((name) => name.replace(/\.ts$/, ""))
  .sort();
const manifest = read("pi-extensions/manifest.tsv").split("\n").slice(1).filter(Boolean)
  .map((line) => line.split("\t")[0].replace(/\.ts$/, ""));
for (const name of extensions) if (!manifest.includes(name)) fail(`pi-extensions/manifest.tsv is missing ${name}`);
for (const name of manifest) if (!extensions.includes(name)) fail(`pi-extensions/manifest.tsv lists ${name}, which is not in pi-extensions/extensions`);
const extensionRow = readmeRow("pi-extensions");
for (const name of extensions) if (!extensionRow.includes(name)) fail(`README pi-extensions row is missing ${name}`);
for (const item of extensionRow) {
  if (!extensions.includes(item) && !PACKAGES.has(item)) fail(`README pi-extensions row lists ${item}, which is not in pi-extensions/extensions`);
}

// Zed settings are JSONC
try {
  parseJsonc(read("configs/zed/settings.json"));
} catch (error) {
  fail(`configs/zed/settings.json does not parse as JSONC: ${error.message}`);
}

if (failures.length) {
  console.error(failures.map((message) => `FAIL: ${message}`).join("\n"));
  process.exit(1);
}
console.log(`ok: ${skills.length} skills, ${extensions.length} extensions, README rows, manifest, and Zed JSONC`);

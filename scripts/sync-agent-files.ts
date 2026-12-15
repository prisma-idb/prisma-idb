/**
 * Keeps the agent instruction files that other tools read in sync with their canonical sources, and validates the sources.
 *
 * Canonical sources:
 *   AGENTS.md                          project instructions, at the repository root
 *   <dir>/AGENTS.md                    nested, path-scoped rules (some are symlinks to another package's file)
 *   .claude/skills/<name>/SKILL.md     skills
 *
 * Generated:
 *   CLAUDE.md                                        -> AGENTS.md, beside every AGENTS.md file
 *   .github/copilot-instructions.md                  -> ../AGENTS.md
 *   .agents/skills                                   -> ../.claude/skills
 *   .cursor/rules/<name>.mdc                         generated copy of a nested rule, with globs: frontmatter
 *   .github/instructions/<name>.instructions.md      generated copy of a nested rule, with applyTo: frontmatter
 *
 * Usage: `tsx scripts/sync-agent-files.ts` writes the files; `--check` only reports.
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { basename, dirname, join, relative, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const check = process.argv.includes("--check");
const problems: string[] = [];

// Each nested rule: the canonical AGENTS.md file, the name its Cursor and Copilot files use, and the globs that
// scope it. The globs are the ones the rule's old frontmatter carried.
const nestedRules = [
  {
    file: "packages/prisma-orm/AGENTS.md",
    name: "prisma-orm",
    globs: "packages/prisma-orm/**, apps/prisma-orm-*/**, tests/prisma-idb-cli/**",
  },
  {
    file: "packages/prisma-orm/family-idb/AGENTS.md",
    name: "authoring",
    globs: "packages/prisma-orm/family-idb/src/**, packages/prisma-orm/target-idb/src/**",
  },
  {
    file: "packages/prisma-orm/runtime-idb/AGENTS.md",
    name: "idb-runtime",
    globs:
      "packages/prisma-orm/driver-idb/src/**, packages/prisma-orm/runtime-idb/src/**, " +
      "packages/prisma-orm/client-idb/src/**, packages/prisma-orm/adapter-idb/src/**, " +
      "packages/prisma-orm/sync-extension-idb/src/**",
  },
  {
    file: "packages/prisma-orm/docs/adrs/AGENTS.md",
    name: "adrs",
    globs: "packages/prisma-orm/docs/adrs/**",
  },
  {
    file: "packages/generator/AGENTS.md",
    name: "legacy-generator",
    globs: "packages/generator/**, tests/schema-gen/**, tests/schemas/**",
  },
];

// The generated copies carry the scoping frontmatter each tool reads; the canonical files carry none.
const generatedRuleDirs = [
  {
    dir: ".cursor/rules",
    name: (rule: string) => `${rule}.mdc`,
    frontmatter: (globs: string) => `globs: "${globs}"\nalwaysApply: false`,
  },
  {
    dir: ".github/instructions",
    name: (rule: string) => `${rule}.instructions.md`,
    frontmatter: (globs: string) => `applyTo: "${globs.replaceAll(", ", ",")}"`,
  },
];

const skillsDir = join(root, ".claude/skills");

if (!existsSync(join(root, "AGENTS.md"))) problems.push("AGENTS.md is missing at the repository root");

// Folders that never hold agent files, so the walk stays fast and never links inside generated or vendored code.
const skipDirs = new Set([
  "node_modules",
  ".git",
  ".pnpm-store",
  "dist",
  "build",
  "out",
  ".turbo",
  ".next",
  ".svelte-kit",
  ".source",
  ".cache",
  "vendor",
  "scratchpad",
]);

function findAgentsFiles(dir: string, found: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory() && !skipDirs.has(entry.name)) {
      findAgentsFiles(join(dir, entry.name), found);
    } else if ((entry.isFile() || entry.isSymbolicLink()) && entry.name === "AGENTS.md") {
      found.push(relative(root, join(dir, entry.name)));
    }
  }
  return found;
}

// Each entry maps a link path to its target, both relative to the repository root.
const links = new Map<string, string>([
  [".github/copilot-instructions.md", "AGENTS.md"],
  [".agents/skills", ".claude/skills"],
]);
for (const agentsFile of findAgentsFiles(root)) {
  // The CLAUDE.md beside an AGENTS.md points at that file, so each directory keeps its own instructions.
  links.set(join(dirname(agentsFile), "CLAUDE.md"), agentsFile);
}

/**
 * With `core.symlinks=false` (the default on Windows without Developer Mode), Git checks each link out as a plain
 * file holding its target path. The links can't be checked or created there, so only the sources are validated.
 */
function checkoutSupportsSymlinks(): boolean {
  try {
    return (
      execFileSync("git", ["config", "--get", "core.symlinks"], { cwd: root, encoding: "utf8" }).trim() !== "false"
    );
  } catch {
    // Unset means Git's default, which is true everywhere except where Git detects no symlink support.
    return true;
  }
}
const syncLinks = checkoutSupportsSymlinks();
if (!syncLinks) {
  console.warn(
    "Skipping agent file links: this checkout has core.symlinks=false. Enable symlinks to use CLAUDE.md, AGENTS.md, Cursor and Copilot rules."
  );
}

function symlinkTarget(path: string): string | undefined {
  try {
    return lstatSync(path).isSymbolicLink() ? readlinkSync(path) : undefined;
  } catch {
    return undefined;
  }
}

for (const [link, target] of syncLinks ? links : []) {
  const linkPath = join(root, link);
  const expected = relative(dirname(linkPath), join(root, target));
  const actual = symlinkTarget(linkPath);
  if (actual === expected) {
    if (!existsSync(join(root, target))) problems.push(`${link} points to ${target}, which does not exist`);
    continue;
  }

  // A real file or folder here may hold someone's work, so never replace it; only wrong links are repaired.
  if (actual === undefined && existsSync(linkPath)) {
    problems.push(`${link} is a regular file or folder, not a link to ${expected}. Move its contents, then rerun.`);
    continue;
  }
  if (check) {
    problems.push(`${link} should be a symlink to ${expected}${actual ? ` (points to ${actual})` : ""}`);
    continue;
  }
  if (actual !== undefined) rmSync(linkPath);
  mkdirSync(dirname(linkPath), { recursive: true });
  symlinkSync(expected, linkPath);
  console.log(`linked ${link} -> ${expected}`);
}

// The generated Cursor and Copilot files: frontmatter the tool reads, then the canonical rule body.
const generatedFiles = new Map<string, string>();
for (const rule of nestedRules) {
  const canonical = join(root, rule.file);
  if (!existsSync(canonical)) {
    problems.push(`${rule.file} is missing`);
    continue;
  }
  const body = readFileSync(canonical, "utf8");
  for (const { dir, name, frontmatter } of generatedRuleDirs) {
    const path = join(dir, name(rule.name));
    generatedFiles.set(path, `---\n${frontmatter(rule.globs)}\n---\n\n${body}`);
  }
}

for (const [path, expected] of generatedFiles) {
  const actual = existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : undefined;
  if (actual === expected) continue;
  if (check) {
    problems.push(`${path} is stale${actual === undefined ? " (missing)" : ""}; run \`pnpm agents:sync\``);
    continue;
  }
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), expected);
  console.log(`wrote ${path}`);
}

// Remove generated files left behind by deleted or renamed rules.
for (const { dir } of generatedRuleDirs) {
  const dirPath = join(root, dir);
  if (!existsSync(dirPath)) continue;
  const known = new Set(
    [...generatedFiles.keys()].filter((path) => dirname(path) === dir).map((path) => basename(path))
  );
  for (const entry of readdirSync(dirPath)) {
    if (known.has(entry)) continue;
    const path = join(dir, entry);
    const stat = lstatSync(join(root, path));
    const looksGenerated =
      stat.isSymbolicLink() || (stat.isFile() && readFileSync(join(root, path), "utf8").startsWith("---\n"));
    if (!looksGenerated) {
      problems.push(`${path} is not a generated agent file`);
      continue;
    }
    if (check) {
      problems.push(`${path} is stale; run \`pnpm agents:sync\``);
    } else {
      rmSync(join(root, path));
      console.log(`removed stale ${path}`);
    }
  }
}

function frontmatter(file: string): Map<string, string> | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(readFileSync(file, "utf8"));
  if (!match) return undefined;
  const fields = new Map<string, string>();
  for (const line of match[1].split(/\r?\n/)) {
    const field = /^([\w-]+):\s*(.*)$/.exec(line);
    if (field) fields.set(field[1], field[2].replace(/^"(.*)"$/, "$1"));
  }
  return fields;
}

for (const skill of readdirSync(skillsDir)) {
  const file = `.claude/skills/${skill}/SKILL.md`;
  if (!existsSync(join(root, file))) {
    problems.push(`${file} is missing`);
    continue;
  }
  const fields = frontmatter(join(root, file));
  if (fields?.get("name") !== skill) problems.push(`${file}: \`name\` must be "${skill}"`);
  if (!fields?.get("description")) problems.push(`${file} needs a \`description\``);
}

if (problems.length > 0) {
  console.error(problems.map((problem) => `- ${problem}`).join("\n"));
  console.error(check ? "\nRun `pnpm agents:sync` to fix the files." : "");
  process.exit(1);
}
if (check) console.log("Agent files are in sync.");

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
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import type { Dirent, Stats } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const check = process.argv.includes("--check");
const problems: string[] = [];

// Each nested rule: the canonical AGENTS.md file, the name its Cursor and Copilot files use, and the globs that
// scope it. The globs are the ones the rule's old frontmatter carried.
const nestedRules = [
  {
    file: "packages/prisma-orm/AGENTS.md",
    name: "prisma-orm",
    description: "Prisma 8 packages: architecture, package boundaries, upstream parity and build order.",
    globs: "packages/prisma-orm/**, apps/prisma-orm-*/**, tests/prisma-idb-cli/**",
  },
  {
    file: "packages/prisma-orm/family-idb/AGENTS.md",
    name: "authoring",
    description:
      "Schema authoring, contract validation and migration planning in family-idb and target-idb: keep PSL and TypeScript paths in step, validate before lowering.",
    globs: "packages/prisma-orm/family-idb/src/**, packages/prisma-orm/target-idb/src/**",
  },
  {
    file: "packages/prisma-orm/runtime-idb/AGENTS.md",
    name: "idb-runtime",
    description:
      "IndexedDB runtime code: transaction lifetime, no stray await, what every write path must check, browser-safe APIs.",
    globs:
      "packages/prisma-orm/driver-idb/src/**, packages/prisma-orm/runtime-idb/src/**, " +
      "packages/prisma-orm/client-idb/src/**, packages/prisma-orm/adapter-idb/src/**, " +
      "packages/prisma-orm/sync-extension-idb/src/**",
  },
  {
    file: "packages/prisma-orm/docs/adrs/AGENTS.md",
    name: "adrs",
    description: "Architecture decision records in packages/prisma-orm/docs/adrs: format, index and style.",
    globs: "packages/prisma-orm/docs/adrs/**",
  },
  {
    file: "packages/generator/AGENTS.md",
    name: "legacy-generator",
    description: "Legacy generator (packages/generator): code-block-writer patterns, regeneration, generator config.",
    globs: "packages/generator/**, tests/schema-gen/**, tests/schemas/**",
  },
];

const ruleNames = new Set<string>();
const ruleFiles = new Set<string>();
let registryInvalid = false;
for (const rule of nestedRules) {
  if (ruleNames.has(rule.name)) {
    problems.push(`nestedRules has two entries named "${rule.name}"`);
    registryInvalid = true;
  }
  ruleNames.add(rule.name);
  if (ruleFiles.has(rule.file)) {
    problems.push(`nestedRules lists ${rule.file} twice`);
    registryInvalid = true;
  }
  ruleFiles.add(rule.file);
  // Smoke check that the glob's first segment still exists. Deeper segments are not checked: the globs are kept
  // verbatim from the rules' old frontmatter, and a moved package is caught by the AGENTS.md consistency check.
  const patterns = rule.globs
    .split(",")
    .map((glob) => glob.trim())
    .filter(Boolean);
  if (patterns.length === 0) {
    problems.push(`nested rule "${rule.name}": its globs are empty`);
    continue;
  }
  const firstSegment = patterns[0].split("/")[0];
  if (!existsSync(join(root, firstSegment))) {
    problems.push(`nested rule "${rule.name}": its globs start at ${firstSegment}/, which does not exist`);
  }
}
// A duplicate entry would overwrite the other rule's generated files; stop before touching any file.
if (registryInvalid) {
  console.error(problems.map((problem) => `- ${problem}`).join("\n"));
  process.exit(1);
}

// The generated copies carry the frontmatter each tool reads — scoping globs, and for Cursor a description of
// the rule; the canonical files carry none.
const generatedRuleDirs = [
  {
    dir: ".cursor/rules",
    name: (rule: string) => `${rule}.mdc`,
    buildFrontmatter: (globs: string, description: string) =>
      `description: ${yamlScalar(description)}\nglobs: ${yamlScalar(globs)}\nalwaysApply: false`,
  },
  {
    dir: ".github/instructions",
    name: (rule: string) => `${rule}.instructions.md`,
    buildFrontmatter: (globs: string, _description: string) => `applyTo: ${yamlScalar(globs.replaceAll(", ", ","))}`,
  },
];

const skillsDir = join(root, ".claude/skills");

// Ownership evidence for the cleanup below: only a regular file carrying this marker is the script's to remove.
const generatedMarker =
  "<!-- Generated by scripts/sync-agent-files.ts. Do not edit; change the canonical AGENTS.md file and run pnpm agents:sync. -->";

// A Windows checkout can hand the script CRLF files; generated content is compared and written as LF.
const normalizeEol = (text: string): string => text.replace(/\r\n/g, "\n");

// YAML double-quoted scalar: escape backslashes and quotes.
const yamlScalar = (value: string): string => `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/**
 * Rewrites relative Markdown links so they resolve from the generated file's directory instead of the canonical
 * file's. Absolute URLs, anchors and root paths stay as they are. Links inside fenced code blocks and inline-code
 * spans are examples, not navigation, and stay untouched; indented code blocks are not tracked, and no canonical
 * file shows links inside them. The pattern cannot tell hrefs containing spaces or parentheses from surrounding
 * prose, so it skips them; reference-style link definitions and angle-bracket destinations are not rewritten
 * either.
 */
function rebaseLinks(body: string, fromDir: string, toDir: string): string {
  const rebaseHref = (match: string, href: string): string => {
    if (/^([a-z][a-z0-9+.-]*:|#|\/)/i.test(href)) return match;
    const hashIndex = href.indexOf("#");
    const hash = hashIndex === -1 ? "" : href.slice(hashIndex);
    const target = posix.normalize(posix.join(fromDir, href.slice(0, hashIndex === -1 ? href.length : hashIndex)));
    const rebased = posix.relative(toDir, target);
    // An empty relative path means the target is the generated file's own directory.
    return `](${rebased || "."}${hash})`;
  };
  // A fence opens with three or more of one delimiter character and closes with a run of at least that
  // length of the same character, per CommonMark.
  let openFence: string | null = null;
  return body
    .split("\n")
    .map((line) => {
      const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (fenceMatch) {
        const run = fenceMatch[1];
        // A closing fence carries no info string, per CommonMark.
        if (openFence === null) openFence = run;
        else if (run[0] === openFence[0] && run.length >= openFence.length && fenceMatch[2].trim() === "") {
          openFence = null;
        }
        return line;
      }
      if (openFence !== null) return line;
      // Rewrite links outside inline-code spans only.
      return line.replace(/(`+[^`]*`+)|\]\(([^()\s]+)\)/g, (match, code: string | undefined, href: string) =>
        code !== undefined ? match : rebaseHref(match, href)
      );
    })
    .join("\n");
}

// Without the root file there is nothing to link or generate; stop before any file is touched.
if (!existsSync(join(root, "AGENTS.md"))) {
  console.error("- AGENTS.md is missing at the repository root");
  process.exit(1);
}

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

function parseFrontmatter(text: string): Map<string, string> | undefined {
  // The closing delimiter may sit at end of input, without a trailing newline.
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) return undefined;
  const fields = new Map<string, string>();
  for (const line of match[1].split(/\r?\n/)) {
    const field = /^([\w-]+):\s*(.*)$/.exec(line);
    if (field) fields.set(field[1], field[2].replace(/^"(.*)"$/, "$1"));
  }
  return fields;
}

function frontmatter(file: string): Map<string, string> | undefined {
  return parseFrontmatter(readFileSync(file, "utf8"));
}

function findAgentFiles(dir: string, found: { agents: string[]; claude: string[] }, stack: string[]): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    problems.push(`could not list ${relative(root, dir)}: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  for (const entry of entries) {
    if (skipDirs.has(entry.name)) continue;
    const path = join(dir, entry.name);
    const isAgentFile = entry.name === "AGENTS.md" || entry.name === "CLAUDE.md";
    if (entry.isDirectory()) {
      findAgentFiles(path, found, stack);
    } else if (entry.isSymbolicLink()) {
      if (isAgentFile) {
        found[entry.name === "AGENTS.md" ? "agents" : "claude"].push(relative(root, path));
      } else {
        // A symlinked folder can hold agent files; walk through it, guarding against cycles.
        let stat: Stats;
        try {
          stat = statSync(path);
        } catch {
          continue; // a dangling link holds nothing
        }
        if (stat.isDirectory()) {
          const real = realpathSync(path);
          // A link outside the repository must not pull external files into the walk.
          const fromRoot = relative(root, real);
          // `relative` yields an absolute path when the target is on another Windows drive.
          const outside = fromRoot.startsWith("..") || isAbsolute(fromRoot);
          // A symlinked directory inside itself would loop; siblings pointing at one directory are fine.
          if (!outside && !stack.includes(real)) {
            stack.push(real);
            findAgentFiles(path, found, stack);
            stack.pop();
          }
        }
      }
    } else if (entry.isFile() && isAgentFile) {
      found[entry.name === "AGENTS.md" ? "agents" : "claude"].push(relative(root, path));
    }
  }
}

// Each entry maps a link path to its target, both relative to the repository root.
const links = new Map<string, string>([
  [".github/copilot-instructions.md", "AGENTS.md"],
  [".agents/skills", ".claude/skills"],
]);
const walked = { agents: [] as string[], claude: [] as string[] };
findAgentFiles(root, walked, [realpathSync(root)]);
const agentsFiles = walked.agents;
for (const agentsFile of agentsFiles) {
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
    "Skipping agent file links: this checkout has core.symlinks=false. Enable symlinks to create them; the generated Cursor and Copilot rule files are still synced."
  );
}

// Every nested AGENTS.md must be one of the nestedRules entries. A new or renamed one would otherwise get only a
// CLAUDE.md link and no Cursor/Copilot copy, and --check would stay green about the missing scoping. Without
// symlink support the symlink exposures are checked out as plain text files, so the walk can't tell them apart.
if (syncLinks) {
  const nestedRealpaths = new Set(
    nestedRules
      .map((rule) => join(root, rule.file))
      .filter((file) => existsSync(file))
      .map((file) => realpathSync(file))
  );
  for (const agentsFile of agentsFiles) {
    if (agentsFile === "AGENTS.md") continue;
    let realPath: string;
    try {
      realPath = realpathSync(join(root, agentsFile));
    } catch {
      problems.push(`${agentsFile} is a broken symlink`);
      continue;
    }
    if (!nestedRealpaths.has(realPath)) {
      problems.push(
        `${agentsFile} is not a nestedRules entry; add it to nestedRules in scripts/sync-agent-files.ts with its globs, or remove it`
      );
    }
  }
}

function symlinkTarget(path: string): string | undefined {
  try {
    return lstatSync(path).isSymbolicLink() ? readlinkSync(path) : undefined;
  } catch {
    return undefined;
  }
}

// Reports in --check mode and removes otherwise; only for paths the script owns.
function removeStale(path: string, reason: string): void {
  if (check) {
    problems.push(`${path} ${reason}; run \`pnpm agents:sync\``);
  } else {
    rmSync(join(root, path), { force: true });
    console.log(`removed stale ${path}`);
  }
}

// Before generated copies existed, Cursor and Copilot rule files were symlinks into .claude/rules; a link
// resolving into that directory is leftover debris, anything else may be hand-authored.
function isOldLayoutLink(linkPath: string, posixPath: string): boolean {
  try {
    // A Windows-authored target can use backslashes; the comparison is POSIX-shaped.
    const link = readlinkSync(linkPath).replaceAll("\\", "/");
    const resolved = posix.normalize(posix.join(posix.dirname(posixPath), link));
    return posix.dirname(resolved) === ".claude/rules";
  } catch {
    return false;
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

// A CLAUDE.md whose AGENTS.md was renamed or removed would stay behind as a dangling link. The script only
// creates links beside an AGENTS.md, so a leftover dangles and points at an AGENTS.md; a link that still
// resolves, or points elsewhere, may be hand-authored.
const expectedClaude = new Set([...links.keys()].filter((key) => key.endsWith("CLAUDE.md")));
for (const claude of walked.claude) {
  if (expectedClaude.has(claude)) continue;
  const target = symlinkTarget(join(root, claude));
  if (target === undefined) continue; // a real file holds someone's work
  const dangling = !existsSync(resolve(dirname(join(root, claude)), target));
  if (target.split(/[\\/]/).pop() !== "AGENTS.md" || !dangling) {
    console.warn(`${claude} is not a generated agent file; leaving it alone`);
    continue;
  }
  removeStale(claude, "is a leftover link; its AGENTS.md is gone");
}

// The generated Cursor and Copilot files: frontmatter the tool reads, then the canonical rule body.
const generatedFiles = new Map<string, string>();
// Rule names whose copies must survive the cleanup below: the canonical file is missing or invalid.
const keptRules = new Set<string>();
for (const rule of nestedRules) {
  const canonical = join(root, rule.file);
  if (!existsSync(canonical)) {
    problems.push(`${rule.file} is missing`);
    keptRules.add(rule.name);
    continue;
  }
  const body = readFileSync(canonical, "utf8");
  // The generated copies prepend their own frontmatter; a second block in the body would confuse the tools.
  // An empty field set means the "frontmatter" was only thematic breaks.
  if ((parseFrontmatter(body)?.size ?? 0) > 0) {
    problems.push(`${rule.file} must not carry frontmatter; the generated copies add their own`);
    keptRules.add(rule.name);
    continue;
  }
  for (const { dir, name, buildFrontmatter } of generatedRuleDirs) {
    // POSIX-shaped keys: the cleanup below compares them against forward-slash directory literals.
    const path = posix.join(dir, name(rule.name));
    const rebased = rebaseLinks(normalizeEol(body), posix.dirname(rule.file), dir);
    generatedFiles.set(
      path,
      `---\n${buildFrontmatter(rule.globs, rule.description)}\n---\n\n${generatedMarker}\n\n${rebased}`
    );
  }
}

for (const [path, expected] of generatedFiles) {
  const linkPath = join(root, path);
  let stat: Stats | undefined;
  try {
    stat = lstatSync(linkPath);
  } catch {
    stat = undefined;
  }
  // existsSync follows symlinks and writeFileSync writes through them, so only a regular file counts as content.
  let actual: string | undefined;
  if (stat?.isFile()) {
    try {
      actual = normalizeEol(readFileSync(linkPath, "utf8"));
    } catch (error) {
      problems.push(`${path} could not be read: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
  }
  if (actual === expected) continue;
  // A folder here holds more than the generated file, and the script never removes one.
  if (stat?.isDirectory()) {
    problems.push(`${path} is a folder, not a generated file`);
    continue;
  }
  // An unmarked regular file may hold hand-authored work; only the marker gives the script the right to replace it.
  if (actual !== undefined && !actual.includes(generatedMarker)) {
    problems.push(`${path} is a hand-authored file; move its contents into the canonical rule, or remove it`);
    continue;
  }
  // A symlink at a managed path that is not old-layout debris may be hand-authored.
  if (stat?.isSymbolicLink() && !isOldLayoutLink(linkPath, path)) {
    problems.push(`${path} is a hand-authored link; remove it, then rerun`);
    continue;
  }
  if (check) {
    let state = "";
    if (stat === undefined) state = " (missing)";
    else if (stat.isSymbolicLink()) state = " (a leftover link)";
    problems.push(`${path} is stale${state}; run \`pnpm agents:sync\``);
    continue;
  }
  // The path is managed, so replace a leftover link instead of writing through it. A failed write is
  // reported as a problem rather than left as a stack trace.
  try {
    // writeFileSync overwrites a regular file in place; only a leftover symlink must be removed first,
    // otherwise the write would land in the link's target.
    if (stat?.isSymbolicLink()) rmSync(linkPath);
    mkdirSync(dirname(linkPath), { recursive: true });
    writeFileSync(linkPath, expected);
  } catch (error) {
    problems.push(`${path} could not be written: ${error instanceof Error ? error.message : String(error)}`);
    continue;
  }
  console.log(`wrote ${path}`);
}

// Remove generated files left behind by deleted or renamed rules. Anything else in these directories may be
// hand-authored, so the script warns about it and leaves it alone.
for (const { dir, name } of generatedRuleDirs) {
  const dirPath = join(root, dir);
  let dirStat: Stats;
  try {
    dirStat = statSync(dirPath);
  } catch {
    continue; // the directory does not exist; there is nothing to clean up
  }
  if (!dirStat.isDirectory()) {
    problems.push(`${dir} is not a directory; generated rule files cannot be synced there`);
    continue;
  }
  const known = new Set(
    [...generatedFiles.keys()].filter((key) => posix.dirname(key) === dir).map((key) => posix.basename(key))
  );
  // A kept rule's copies stay on disk: its canonical file is missing or invalid, already reported as a problem.
  const preserved = new Set(nestedRules.filter((rule) => keptRules.has(rule.name)).map((rule) => name(rule.name)));
  for (const entry of readdirSync(dirPath)) {
    if (known.has(entry) || preserved.has(entry)) continue;
    const path = join(dir, entry);
    try {
      const stat = lstatSync(join(root, path));
      if (stat.isSymbolicLink()) {
        if (isOldLayoutLink(join(root, path), `${dir}/${entry}`)) {
          removeStale(path, "is a leftover link from the old rules layout");
        } else {
          console.warn(`${path} is not a generated agent file; leaving it alone`);
        }
        continue;
      }
      if (!(stat.isFile() && readFileSync(join(root, path), "utf8").includes(generatedMarker))) {
        console.warn(`${path} is not a generated agent file; leaving it alone`);
        continue;
      }
      removeStale(path, "is stale");
    } catch (error) {
      problems.push(`${path} could not be inspected: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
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

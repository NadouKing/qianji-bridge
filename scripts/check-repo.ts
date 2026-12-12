/**
 * 仓库确定性护栏检查：校验 Markdown 相对链接与锚点、项目 Skills frontmatter、
 * 禁止入库敏感文件以及类型检查（可由 `bun run check` 与 CI 共同执行）。
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "..");
const errors: string[] = [];

function walkFiles(dir: string, predicate: (path: string) => boolean): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      if (["node_modules", ".git", "dist", "coverage", "__pycache__"].includes(entry.name)) continue;
      results.push(...walkFiles(full, predicate));
    } else if (predicate(full)) {
      results.push(full);
    }
  }
  return results;
}

function headingSlug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[`*_~]/g, "")
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-");
}

function extractAnchors(markdown: string): Set<string> {
  const anchors = new Set<string>();
  const counts = new Map<string, number>();
  for (const line of markdown.split(/\r?\n/)) {
    const match = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (!match) continue;
    const base = headingSlug(match[1]!);
    if (!base) continue;
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    anchors.add(seen === 0 ? base : `${base}-${seen}`);
  }
  return anchors;
}

function checkMarkdownLinks(): void {
  const mdFiles = [
    resolve(repoRoot, "README.md"),
    resolve(repoRoot, "AGENTS.md"),
    ...walkFiles(resolve(repoRoot, "docs"), (p) => p.endsWith(".md")),
    ...walkFiles(resolve(repoRoot, ".agents/skills"), (p) => p.endsWith(".md")),
    resolve(repoRoot, "src/server-instructions.md"),
  ].filter((p) => existsSync(p));

  const anchorCache = new Map<string, Set<string>>();
  for (const file of mdFiles) {
    const text = readFileSync(file, "utf8");
    // Strip fenced code blocks before scanning links.
    const withoutFences = text.replace(/```[\s\S]*?```/g, "");
    const linkPattern = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
    for (const match of withoutFences.matchAll(linkPattern)) {
      const href = match[1]!;
      if (/^(https?:|mailto:|#)/i.test(href)) continue;
      const [relPath, rawAnchor] = href.split("#");
      if (!relPath) continue;
      const target = resolve(dirname(file), relPath);
      if (!existsSync(target)) {
        errors.push(`断链: ${relative(repoRoot, file)} -> ${href}`);
        continue;
      }
      if (rawAnchor && statSync(target).isFile() && target.endsWith(".md")) {
        let anchors = anchorCache.get(target);
        if (!anchors) {
          anchors = extractAnchors(readFileSync(target, "utf8"));
          anchorCache.set(target, anchors);
        }
        const decoded = decodeURIComponent(rawAnchor).toLowerCase();
        if (!anchors.has(decoded)) {
          errors.push(`锚点缺失: ${relative(repoRoot, file)} -> ${href}`);
        }
      }
    }
  }
}

function checkSkills(): void {
  const skillsRoot = resolve(repoRoot, ".agents/skills");
  if (!existsSync(skillsRoot)) return;
  for (const entry of readdirSync(skillsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const skillPath = resolve(skillsRoot, entry.name, "SKILL.md");
    if (!existsSync(skillPath)) {
      errors.push(`Skill 缺少 SKILL.md: .agents/skills/${entry.name}`);
      continue;
    }
    const content = readFileSync(skillPath, "utf8");
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
    if (!fm) {
      errors.push(`Skill 缺少 YAML frontmatter: ${relative(repoRoot, skillPath)}`);
      continue;
    }
    const nameMatch = /^name:\s*(.+)$/m.exec(fm[1]!);
    const descMatch = /^description:\s*(.+)$/m.exec(fm[1]!);
    if (!nameMatch || nameMatch[1]!.trim() !== entry.name) {
      errors.push(`Skill name 与目录名不匹配: ${relative(repoRoot, skillPath)}`);
    }
    if (!descMatch || descMatch[1]!.trim().length < 10) {
      errors.push(`Skill description 缺失或过短: ${relative(repoRoot, skillPath)}`);
    }
  }
}

function checkTrackedPrivacy(): void {
  const proc = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: repoRoot });
  if (proc.exitCode !== 0) return;
  const files = proc.stdout.toString("utf8").split("\0").filter(Boolean);
  const forbiddenExt = /\.(db|db-shm|db-wal|log|jsonl)$/i;
  const forbiddenEnv = /(^|\/)\.env(\..+)?$/i;
  for (const file of files) {
    if (forbiddenExt.test(file) || forbiddenEnv.test(file)) {
      errors.push(`禁止跟踪的私人/运行文件: ${file}`);
    }
  }
}

function runCommand(cmd: string[], label: string): void {
  const proc = Bun.spawnSync(cmd, { cwd: repoRoot, stdout: "inherit", stderr: "inherit" });
  if (proc.exitCode !== 0) {
    errors.push(`${label} 失败（exit ${proc.exitCode}）`);
  }
}

checkMarkdownLinks();
checkSkills();
checkTrackedPrivacy();
runCommand(["bun", "run", "typecheck"], "bun run typecheck");

if (errors.length > 0) {
  console.error("仓库护栏检查未通过:");
  for (const err of errors) console.error(`- ${err}`);
  process.exit(1);
}

console.log("仓库护栏检查全部通过 (links, skills, privacy, typecheck)");

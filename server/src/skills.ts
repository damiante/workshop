import fs from 'node:fs';
import path from 'node:path';
import type { SkillInfo } from './api-types.ts';
import { config } from './config.ts';

const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

let cache: SkillInfo[] | undefined;

export const resetSkillsCache = () => {
  cache = undefined;
};

const unquote = (v: string) => v.trim().replace(/^(["'])(.*)\1$/, '$2');

/** The `name` and `description` lines of a SKILL.md's frontmatter. One line each: no YAML package needed. */
function frontmatter(text: string): Record<string, string> {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const out: Record<string, string> = {};
  if (lines[0]?.trim() !== '---') return out;
  for (const line of lines.slice(1)) {
    if (line.trim() === '---') break;
    const m = /^(name|description):(.*)$/.exec(line);
    if (m) out[m[1]] = unquote(m[2]);
  }
  return out;
}

/** The skills Workshop ships: every folder in the skills directory whose SKILL.md names it after the folder. */
export function listSkills(): SkillInfo[] {
  if (cache) return cache;
  const found: SkillInfo[] = [];
  const dirs = fs.existsSync(config.skillsDir) ? fs.readdirSync(config.skillsDir, { withFileTypes: true }) : [];
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    let text: string;
    try {
      text = fs.readFileSync(path.join(config.skillsDir, d.name, 'SKILL.md'), 'utf8');
    } catch {
      continue;
    }
    const { name, description } = frontmatter(text);
    if (name && name === d.name && NAME.test(name)) found.push({ name, description: description ?? '' });
  }
  return (cache = found.sort((a, b) => a.name.localeCompare(b.name)));
}

/**
 * The tar entries that put one skill under `.claude/skills/<name>/` in a run's /work. Every directory gets its own
 * entry so Docker doesn't create parents owned by root inside /work/.claude, which the agent must be able to write.
 * Symlinks and other special files are skipped.
 */
export function skillFiles(name: string): Record<string, Buffer> {
  const files: Record<string, Buffer> = { '.claude/': Buffer.alloc(0), '.claude/skills/': Buffer.alloc(0) };
  const walk = (dir: string, prefix: string) => {
    files[prefix] = Buffer.alloc(0);
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(dir, e.name), `${prefix}${e.name}/`);
      else if (e.isFile()) files[`${prefix}${e.name}`] = fs.readFileSync(path.join(dir, e.name));
    }
  };
  walk(path.join(config.skillsDir, name), `.claude/skills/${name}/`);
  return files;
}

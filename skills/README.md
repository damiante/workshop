# Skills

Claude Code skills that Workshop ships. A task can load any of them, and every run on the task gets them under `.claude/skills/<name>/` in its `/work`.

One folder per skill, containing a `SKILL.md` and any files it refers to:

```
skills/<name>/SKILL.md
skills/<name>/scripts/…
```

- `SKILL.md` starts with frontmatter holding a one-line `name` and `description`. `name` must equal the folder name (lowercase letters, digits and hyphens), or Workshop doesn't list the skill.
- Files are copied without an exec bit, and symlinks are skipped. Run scripts as `node scripts/x.mjs`, not `./x`.
- Tasks choose skills by name when they're created (`skills` on `POST /api/tasks`, or the New task form).

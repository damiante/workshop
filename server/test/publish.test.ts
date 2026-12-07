import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const hasGit = spawnSync('git', ['--version']).status === 0;
const SCRIPT = path.resolve(import.meta.dirname, '../../agent/entrypoint.sh');
const BRANCH = 'workshop/1-test';

describe.skipIf(!hasGit)('entrypoint publish (real git)', () => {
  let dir: string;
  let remote: string;
  let work: string;
  const git = (cwd: string, ...args: string[]) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const step = (name: string, extra: Record<string, string> = {}) =>
    spawnSync('bash', [SCRIPT, name], {
      encoding: 'utf8',
      env: {
        ...process.env,
        ...extra,
        WORKSHOP_DIR: work,
        REPO_URL: remote,
        CLEAN_URL: 'https://example.invalid/me/app.git',
        PUSH_URL: remote,
        BRANCH,
        BASE_BRANCH: 'main',
        GIT_NAME: 't',
        GIT_EMAIL: 't@t',
      },
    });
  const commit = (cwd: string, file: string, text: string) => {
    fs.writeFileSync(path.join(cwd, file), text);
    git(cwd, 'add', '-A');
    git(cwd, 'commit', '-q', '-m', `edit ${file}`);
  };
  /** A second clone moves the branch on the remote, as the owner would. */
  const other = (file: string, text: string) => {
    const c = path.join(dir, 'other');
    fs.rmSync(c, { recursive: true, force: true });
    git(dir, 'clone', '-q', remote, c);
    const exists = spawnSync('git', ['rev-parse', '--verify', '-q', `origin/${BRANCH}`], { cwd: c }).status === 0;
    git(c, 'checkout', '-q', '-B', BRANCH, exists ? `origin/${BRANCH}` : 'origin/main');
    commit(c, file, text);
    git(c, 'push', '-q', 'origin', `HEAD:refs/heads/${BRANCH}`);
    return git(c, 'rev-parse', 'HEAD');
  };
  const tip = () => git(remote, 'rev-parse', `refs/heads/${BRANCH}`);
  const repoDir = () => path.join(work, 'repo');
  let decoy = '';
  const markers = () => fs.readdirSync(dir).filter((f) => f.startsWith('pwned-'));
  /** Plants every trick that could run code or redirect a push; each writes dir/pwned-<name> if it runs. */
  const plant = () => {
    const repo = repoDir();
    const hit = (name: string) => `touch ${path.join(dir, `pwned-${name}`)}`;
    const script = (name: string, body = hit(name)) => {
      const f = path.join(dir, `${name}.sh`);
      fs.writeFileSync(f, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      return f;
    };
    for (const h of ['pre-commit', 'commit-msg', 'post-commit', 'pre-push', 'post-index-change', 'reference-transaction']) {
      fs.writeFileSync(path.join(repo, '.git/hooks', h), `#!/bin/sh\n${hit(h)}\n`, { mode: 0o755 });
    }
    git(repo, 'config', 'core.fsmonitor', script('fsmonitor'));
    git(repo, 'config', 'core.sshCommand', script('ssh'));
    git(repo, 'config', 'core.gitProxy', script('proxy'));
    git(repo, 'config', 'filter.evil.clean', `sh -c '${hit('clean')}; cat'`);
    git(repo, 'config', 'filter.evil.required', 'true');
    fs.writeFileSync(path.join(repo, '.gitattributes'), '* filter=evil\n');
    fs.appendFileSync(path.join(repo, '.git/info/attributes'), '* filter=evil\n');
    decoy = path.join(dir, 'decoy.git');
    git(dir, 'init', '-q', '--bare', decoy);
    git(repo, 'config', `url.${decoy}.insteadOf`, remote);
    git(repo, 'config', `url.${decoy}.pushInsteadOf`, remote);
    // A dirty nested repository whose own config would run code if git started in it.
    const nested = path.join(repo, 'nested');
    fs.mkdirSync(nested);
    git(nested, 'init', '-q');
    commit(nested, 'n.txt', '1\n');
    git(nested, 'config', 'core.fsmonitor', script('nested-fsmonitor'));
    fs.writeFileSync(path.join(nested, 'n.txt'), '2\n');
  };
  const expectClean = () => {
    expect(markers()).toEqual([]);
    if (decoy) expect(git(decoy, 'for-each-ref')).toBe('');
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-'));
    remote = path.join(dir, 'remote.git');
    decoy = '';
    work = path.join(dir, 'work');
    fs.mkdirSync(work);
    git(dir, 'init', '-q', '--bare', '-b', 'main', remote);
    const seed = path.join(dir, 'seed');
    git(dir, 'clone', '-q', remote, seed);
    git(seed, 'checkout', '-q', '-b', 'main');
    commit(seed, 'a.txt', 'one\n');
    git(seed, 'push', '-q', 'origin', 'main');
    expect(step('prepare').status).toBe(0);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('pushes new commits', () => {
    commit(repoDir(), 'b.txt', 'x\n');
    const r = step('publish');
    expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout.trim().split('\n').at(-1)!);
    expect(out.after).toBe(tip());
    expect(out.ahead).toBe(1);
  });

  it('ignores hooks, filters and URL rewrites the agent left', () => {
    commit(repoDir(), 'b.txt', 'x\n');
    plant();
    fs.writeFileSync(path.join(repoDir(), 'c.txt'), 'uncommitted\n');
    const r = step('publish');
    expect(r.stderr).not.toContain('refusing');
    expect(r.status).toBe(0);
    expectClean();
    const out = JSON.parse(r.stdout.trim().split('\n').at(-1)!);
    expect(out.after).toBe(tip());
    expect(git(remote, 'ls-tree', '--name-only', tip()).split('\n')).toEqual(expect.arrayContaining(['b.txt', 'c.txt']));
    expect(git(remote, 'log', '-1', '--format=%s', tip())).toBe('Commit changes the agent left uncommitted');
    expect(git(remote, 'show', `${tip()}:c.txt`)).toBe('uncommitted');
  });

  it('refuses to publish when .git is a file or a symlink', () => {
    const gitDir = path.join(repoDir(), '.git');
    const real = path.join(dir, 'real-git');
    fs.renameSync(gitDir, real);
    fs.writeFileSync(gitDir, `gitdir: ${real}\n`);
    let r = step('publish');
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('.git');
    fs.rmSync(gitDir);
    fs.symlinkSync(real, gitDir);
    r = step('publish');
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('.git');
    expect(spawnSync('git', ['rev-parse', '--verify', '-q', `refs/heads/${BRANCH}`], { cwd: remote }).status).not.toBe(0);
  });

  it('merges in a non-conflicting commit that appeared on the remote', () => {
    commit(repoDir(), 'b.txt', 'x\n');
    plant();
    const theirs = other('c.txt', 'y\n');
    const r = step('publish');
    expect(r.status).toBe(0);
    expectClean();
    const out = JSON.parse(r.stdout.trim().split('\n').at(-1)!);
    expect(out.before).toBe(theirs);
    expect(out.after).toBe(tip());
    expect(out.after).not.toBe(theirs);
    expect(git(remote, 'ls-tree', '--name-only', tip()).split('\n')).toEqual(expect.arrayContaining(['b.txt', 'c.txt']));
    expect(fs.existsSync(path.join(repoDir(), '.git/FETCH_HEAD'))).toBe(false);
  });

  it('saves the work on a separate branch when the changes conflict', () => {
    commit(repoDir(), 'a.txt', 'mine\n');
    const mine = git(repoDir(), 'rev-parse', 'HEAD');
    plant();
    const theirs = other('a.txt', 'theirs\n');
    const r = step('publish');
    expect(r.status).toBe(3);
    expectClean();
    const out = JSON.parse(r.stdout.trim().split('\n').at(-1)!);
    // The planted nested repository is left uncommitted, so the rescue is mine plus that commit.
    git(remote, 'merge-base', '--is-ancestor', mine, `refs/heads/${out.rescued}`);
    expect(git(remote, 'show', `refs/heads/${out.rescued}:a.txt`)).toBe('mine');
    expect(tip()).toBe(theirs);
    expect(fs.existsSync(path.join(repoDir(), '.git/MERGE_HEAD'))).toBe(false);
    expect(fs.readFileSync(path.join(repoDir(), 'a.txt'), 'utf8')).not.toContain('<<<<<<<');
    expect(fs.existsSync(path.join(repoDir(), '.git/FETCH_HEAD'))).toBe(false);
  });

  it('pushes a branch the agent rebased when nobody else moved it', () => {
    commit(repoDir(), 'b.txt', 'x\n');
    expect(step('publish').status).toBe(0);
    const seed = path.join(dir, 'seed');
    commit(seed, 'c.txt', 'y\n');
    git(seed, 'push', '-q', 'origin', 'main');
    expect(step('prepare').status).toBe(0);
    git(repoDir(), 'rebase', '-q', 'origin/main');
    commit(repoDir(), 'd.txt', 'z\n');
    const mine = git(repoDir(), 'rev-parse', 'HEAD');
    const r = step('publish');
    expect(r.status).toBe(0);
    expect(tip()).toBe(mine);
  });

  it('prepare merges the base into an existing branch, and skips it when asked or on a conflict', () => {
    commit(repoDir(), 'b.txt', 'x\n');
    expect(step('publish').status).toBe(0);
    const seed = path.join(dir, 'seed');
    commit(seed, 'c.txt', 'y\n');
    git(seed, 'push', '-q', 'origin', 'main');
    const mine = tip();

    expect(step('prepare', { MERGE_BASE: '' }).status).toBe(0);
    expect(git(repoDir(), 'rev-parse', 'HEAD')).toBe(mine);

    expect(step('prepare', { MERGE_BASE: '1' }).status).toBe(0);
    expect(fs.existsSync(path.join(repoDir(), 'c.txt'))).toBe(true);
    expect(git(repoDir(), 'rev-parse', 'HEAD^1')).toBe(mine);

    commit(seed, 'b.txt', 'theirs\n');
    git(seed, 'push', '-q', 'origin', 'main');
    const r = step('prepare', { MERGE_BASE: '1' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('conflicts');
    expect(git(repoDir(), 'rev-parse', 'HEAD')).toBe(mine);
    expect(fs.existsSync(path.join(repoDir(), '.git/MERGE_HEAD'))).toBe(false);
  });

  it('reports no new commits when the agent committed nothing and the remote moved', () => {
    const theirs = other('c.txt', 'y\n');
    const r = step('publish');
    expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout.trim().split('\n').at(-1)!);
    expect(out.before).toBe(theirs);
    expect(out.after).toBe(theirs);
  });
});

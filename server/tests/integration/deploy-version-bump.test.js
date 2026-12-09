import { describe, it, beforeEach, afterEach } from 'mocha';
import { expect } from 'chai';
import { execFileSync, spawnSync } from 'child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import { fileURLToPath } from 'url';
import path from 'path';

/**
 * .github/scripts/version-bump.sh, the two version steps of deploy-prod.yml,
 * run against a throwaway remote.
 *
 * Why it exists: on 2026-12-09 a pull request was merged while the deploy of
 * the one before it ran. That deploy succeeded, but its last step pushed the
 * version bump from its own checkout, master had moved, the push was rejected
 * and the run ended as failed. The next deploy then gave its commit the same
 * version number.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(__dirname, '../../../.github/scripts/version-bump.sh');

describe('## deploy version bump (.github/scripts/version-bump.sh)', function () {
  this.timeout(60000);

  let dir;
  let remote;

  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  // A checkout of master as it is now, the way actions/checkout leaves it.
  const checkout = (name) => {
    const cwd = path.join(dir, name);
    git(dir, 'clone', '--quiet', remote, name);
    git(cwd, 'config', 'user.name', 'deploy-test');
    git(cwd, 'config', 'user.email', 'deploy-test@example.com');
    return cwd;
  };

  // Someone merges a pull request: a new commit on the remote's master.
  const merge = (file) => {
    const cwd = checkout(`merge-${file}`);
    writeFileSync(path.join(cwd, file), 'merged\n');
    git(cwd, 'add', file);
    git(cwd, 'commit', '--quiet', '-m', `merge ${file}`);
    git(cwd, 'push', '--quiet', 'origin', 'HEAD:master');
    return git(cwd, 'rev-parse', 'HEAD');
  };

  const bump = (cwd, command, env = {}) => {
    const result = spawnSync('bash', [SCRIPT, command], {
      cwd, encoding: 'utf8', env: { ...process.env, VERSION_BUMP_RETRY_SECONDS: '0', ...env }
    });
    return { status: result.status, output: `${result.stdout}${result.stderr}` };
  };

  const versions = (cwd) => {
    const lock = JSON.parse(readFileSync(path.join(cwd, 'package-lock.json'), 'utf8'));
    return [JSON.parse(readFileSync(path.join(cwd, 'package.json'), 'utf8')).version, lock.version, lock.packages[''].version];
  };

  const onMaster = (file) => git(remote, 'show', `master:${file}`);
  const masterVersion = () => JSON.parse(onMaster('package.json')).version;
  const masterHead = () => git(remote, 'rev-parse', 'master');

  // The remote refuses pushes: `times` of them, or all of them.
  const rejectPushes = (times) => {
    const hook = path.join(remote, 'hooks', 'pre-receive');
    writeFileSync(hook, [
      '#!/bin/sh',
      'count=$(cat push-count 2>/dev/null || echo 0)',
      'count=$((count + 1))',
      'echo "$count" > push-count',
      times === Infinity ? 'exit 1' : `[ "$count" -le ${times} ] && exit 1`,
      'exit 0',
      ''
    ].join('\n'));
    chmodSync(hook, 0o755);
  };

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'version-bump-'));
    remote = path.join(dir, 'remote.git');
    git(dir, 'init', '--quiet', '--bare', '-b', 'master', remote);
    const seed = checkout('seed');
    writeFileSync(path.join(seed, 'package.json'), `${JSON.stringify({ name: 'bump-test', version: '1.0.5' }, null, 2)}\n`);
    writeFileSync(path.join(seed, 'package-lock.json'), `${JSON.stringify({
      name: 'bump-test', version: '1.0.5', lockfileVersion: 3, requires: true, packages: { '': { name: 'bump-test', version: '1.0.5' } }
    }, null, 2)}\n`);
    git(seed, 'add', '.');
    git(seed, 'commit', '--quiet', '-m', 'seed');
    git(seed, 'push', '--quiet', 'origin', 'HEAD:master');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  describe('# next', () => {
    it('sets the next patch version in package.json and package-lock.json', () => {
      const deploy = checkout('deploy');
      const { status, output } = bump(deploy, 'next');
      expect(status, output).to.equal(0);
      expect(versions(deploy)).to.deep.equal(['1.0.6', '1.0.6', '1.0.6']);
      expect(output).to.include('Bumped to 1.0.6');
    });

    it('counts on from master when an earlier deploy pushed its bump after this checkout was made', () => {
      const later = checkout('later');
      const earlier = checkout('earlier');
      expect(bump(earlier, 'next').status).to.equal(0);
      expect(bump(earlier, 'push').status).to.equal(0);
      expect(masterVersion()).to.equal('1.0.6');

      // The later deploy's checkout still says 1.0.5.
      const { status, output } = bump(later, 'next');
      expect(status, output).to.equal(0);
      expect(versions(later)).to.deep.equal(['1.0.7', '1.0.7', '1.0.7']);
    });

    it('still bumps, with a warning, when the remote cannot be read', () => {
      const deploy = checkout('deploy');
      const { status, output } = bump(deploy, 'next', { VERSION_BUMP_REMOTE: 'no-such-remote' });
      expect(status, output).to.equal(0);
      expect(versions(deploy)).to.deep.equal(['1.0.6', '1.0.6', '1.0.6']);
      expect(output).to.include('::warning::');
    });
  });

  describe('# push', () => {
    it('pushes the bump when nothing was merged meanwhile', () => {
      const deploy = checkout('deploy');
      const before = masterHead();
      bump(deploy, 'next');
      const { status, output } = bump(deploy, 'push');
      expect(status, output).to.equal(0);
      expect(masterVersion()).to.equal('1.0.6');
      expect(JSON.parse(onMaster('package-lock.json')).packages[''].version).to.equal('1.0.6');
      expect(git(remote, 'log', '-1', '--format=%s', 'master')).to.equal('chore: bump version to 1.0.6 [skip ci]');
      expect(git(remote, 'rev-parse', 'master^')).to.equal(before);
    });

    it('puts the bump on top of a merge that landed during the deploy (the 2026-12-09 failure)', () => {
      const deploy = checkout('deploy');
      const deployed = git(deploy, 'rev-parse', 'HEAD');
      bump(deploy, 'next');
      const merged = merge('other.txt');

      const { status, output } = bump(deploy, 'push');
      expect(status, output).to.equal(0);
      expect(masterVersion()).to.equal('1.0.6');
      expect(onMaster('other.txt')).to.equal('merged');
      expect(git(remote, 'rev-parse', 'master^')).to.equal(merged);
      expect(git(remote, 'show', '--format=', '--name-only', 'master').split('\n').sort()).to.deep.equal(['package-lock.json', 'package.json']);

      // The deploy's own checkout is left as it was: same commit, bumped files, no extra worktree.
      expect(git(deploy, 'rev-parse', 'HEAD')).to.equal(deployed);
      expect(versions(deploy)).to.deep.equal(['1.0.6', '1.0.6', '1.0.6']);
      expect(git(deploy, 'worktree', 'list').split('\n')).to.have.length(1);
    });

    it('gives two deploys that overlap their own version numbers, both on master', () => {
      const first = checkout('first');
      bump(first, 'next');
      merge('second.txt');
      const second = checkout('second');
      expect(bump(first, 'push').status).to.equal(0);

      expect(bump(second, 'next').status).to.equal(0);
      expect(versions(second)[0]).to.equal('1.0.7');
      const { status, output } = bump(second, 'push');
      expect(status, output).to.equal(0);
      expect(masterVersion()).to.equal('1.0.7');
      expect(git(remote, 'log', '--format=%s', 'master').split('\n')).to.deep.equal([
        'chore: bump version to 1.0.7 [skip ci]', 'chore: bump version to 1.0.6 [skip ci]', 'merge second.txt', 'seed'
      ]);
    });

    it('pushes nothing when master already has that version or a higher one', () => {
      const earlier = checkout('earlier');
      const same = checkout('same');
      bump(earlier, 'next');
      bump(earlier, 'push');
      const head = masterHead();

      // Bumped the old way, from its own checkout: also 1.0.6.
      git(same, 'fetch', '--quiet', 'origin');
      execFileSync('npm', ['version', '1.0.6', '--no-git-tag-version'], { cwd: same, stdio: 'ignore' });
      const { status, output } = bump(same, 'push');
      expect(status, output).to.equal(0);
      expect(output).to.include('already at 1.0.6');
      expect(masterHead()).to.equal(head);
    });

    it('tries again when the push is rejected', () => {
      const deploy = checkout('deploy');
      bump(deploy, 'next');
      rejectPushes(2);
      const { status, output } = bump(deploy, 'push');
      expect(status, output).to.equal(0);
      expect(output).to.include('attempt 3');
      expect(masterVersion()).to.equal('1.0.6');
      expect(git(remote, 'rev-list', '--count', 'master')).to.equal('2');
    });

    it('fails with an error line when every attempt is rejected, and leaves master alone', () => {
      const deploy = checkout('deploy');
      bump(deploy, 'next');
      const head = masterHead();
      rejectPushes(Infinity);
      const { status, output } = bump(deploy, 'push', { VERSION_BUMP_ATTEMPTS: '2' });
      expect(status, output).to.equal(1);
      expect(output).to.include('::error::Could not push the bump to 1.0.6');
      expect(masterHead()).to.equal(head);
      expect(git(deploy, 'worktree', 'list').split('\n')).to.have.length(1);
    });
  });
});

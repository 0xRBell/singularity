import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildSeatbeltProfile,
  checkPathAccess,
  createExecutionIsolator,
  detectSeatbeltDenial,
  MacOsSeatbeltIsolator,
  NoopIsolator,
  resolveRealPathSafe,
  SymlinkLoopError,
  type IsolationPolicy,
} from '../isolator.js';

describe('ExecutionIsolator & Path ACL', () => {
  const tempDirs: string[] = [];

  function makeTempWorkspace(): { root: string; policy: IsolationPolicy } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'singularity-iso-test-'));
    tempDirs.push(root);

    const appInternalRoot = path.join(root, '.singularity');
    const workspaceRoot = path.join(root, 'workspace');
    const sharedDir = path.join(workspaceRoot, 'shared');
    const botHomeDir = path.join(workspaceRoot, 'bots', 'alpha');
    const botPrivateDir = path.join(botHomeDir, 'private');
    const betaHome = path.join(workspaceRoot, 'bots', 'beta');
    const betaPrivate = path.join(betaHome, 'private');
    const extraDir = path.join(root, 'extra-repo');

    fs.mkdirSync(appInternalRoot, { recursive: true });
    fs.mkdirSync(sharedDir, { recursive: true });
    fs.mkdirSync(botPrivateDir, { recursive: true });
    fs.mkdirSync(betaPrivate, { recursive: true });
    fs.mkdirSync(extraDir, { recursive: true });

    return {
      root,
      policy: {
        workspaceRoot,
        appInternalRoot,
        botHomeDir,
        botPrivateDir,
        otherBotHomes: [betaHome],
        otherBotPrivateDirs: [betaPrivate],
        sharedDir,
        extraReadWritePaths: [extraDir],
      },
    };
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('NoopIsolator returns command and args unchanged', () => {
    const isolator = new NoopIsolator();
    expect(isolator.kind).toBe('noop');
    const wrapped = isolator.wrapSpawn('agy', ['acp', '--stdio']);
    expect(wrapped).toEqual({ command: 'agy', args: ['acp', '--stdio'] });
  });

  it('createExecutionIsolator respects enabled flag', () => {
    expect(createExecutionIsolator(false).kind).toBe('noop');
    const enabled = createExecutionIsolator(true);
    if (process.platform === 'darwin') {
      expect(enabled.kind).toBe('macos-seatbelt');
    } else {
      expect(enabled.kind).toBe('noop');
    }
  });

  it('MacOsSeatbeltIsolator canonicalizes paths, writes profile, wraps command, and cleans up', () => {
    const { policy } = makeTempWorkspace();
    const realInternal = fs.realpathSync(policy.appInternalRoot);
    const realBetaPrivate = fs.realpathSync(policy.otherBotPrivateDirs[0]!);
    const realBetaHome = fs.realpathSync(policy.otherBotHomes[0]!);

    const profileText = buildSeatbeltProfile(policy);
    expect(profileText).toContain('(version 1)');
    expect(profileText).toContain('(allow default)');
    expect(profileText).toContain(
      `(deny file-read* file-write* (subpath "${realInternal}"))`,
    );
    expect(profileText).toContain(
      `(deny file-read* file-write* (subpath "${realBetaPrivate}"))`,
    );
    expect(profileText).toContain(`(deny file-write* (subpath "${realBetaHome}"))`);

    const isolator = new MacOsSeatbeltIsolator();
    const wrapped = isolator.wrapSpawn('echo', ['hello'], policy);
    expect(wrapped.command).toBe('sandbox-exec');
    expect(wrapped.args[0]).toBe('-f');
    const profilePath = wrapped.args[1]!;
    expect(fs.existsSync(profilePath)).toBe(true);
    expect(wrapped.args.slice(2)).toEqual(['echo', 'hello']);

    wrapped.cleanup?.();
    expect(fs.existsSync(profilePath)).toBe(false);
  });

  it('checkPathAccess enforces Cross-Bot Access Matrix and blocks symlink escapes', () => {
    const { root, policy } = makeTempWorkspace();

    // Own home & shared: RW allowed
    expect(
      checkPathAccess(path.join(policy.botHomeDir, 'notes.md'), 'write', policy).allowed,
    ).toBe(true);
    expect(
      checkPathAccess(path.join(policy.sharedDir, 'plan.md'), 'write', policy).allowed,
    ).toBe(true);
    expect(
      checkPathAccess(path.join(policy.extraReadWritePaths[0]!, 'code.ts'), 'write', policy)
        .allowed,
    ).toBe(true);

    // Peer bot home: read allowed, write denied
    expect(
      checkPathAccess(path.join(policy.otherBotHomes[0]!, 'artifacts', 'out.md'), 'read', policy)
        .allowed,
    ).toBe(true);
    expect(
      checkPathAccess(path.join(policy.otherBotHomes[0]!, 'artifacts', 'out.md'), 'write', policy)
        .allowed,
    ).toBe(false);

    // Peer bot private & appInternalRoot: read and write denied
    expect(
      checkPathAccess(path.join(policy.otherBotPrivateDirs[0]!, 'secret.txt'), 'read', policy)
        .allowed,
    ).toBe(false);
    expect(
      checkPathAccess(path.join(policy.appInternalRoot, 'daemon.token'), 'read', policy)
        .allowed,
    ).toBe(false);

    // Outside allowed RW roots: write denied
    expect(checkPathAccess(path.join(root, 'outside.txt'), 'write', policy).allowed).toBe(
      false,
    );

    // Symlink escape from botHomeDir into appInternalRoot: denied
    const linkPath = path.join(policy.botHomeDir, 'escape-link');
    fs.symlinkSync(path.join(policy.appInternalRoot, 'daemon.token'), linkPath);
    expect(checkPathAccess(linkPath, 'read', policy).allowed).toBe(false);
  });

  it('handles symlink loops and NUL byte paths safely without crashing', () => {
    const { policy } = makeTempWorkspace();

    // NUL byte rejected
    const nulCheck = checkPathAccess('notes\0.md', 'read', policy);
    expect(nulCheck.allowed).toBe(false);
    expect(nulCheck.reason).toContain('NUL');

    // Cyclic symlink: a -> b, b -> a
    const linkA = path.join(policy.botHomeDir, 'loop-a');
    const linkB = path.join(policy.botHomeDir, 'loop-b');
    fs.symlinkSync(linkB, linkA);
    fs.symlinkSync(linkA, linkB);

    expect(() => resolveRealPathSafe(linkA)).toThrow(SymlinkLoopError);
    const loopCheck = checkPathAccess(linkA, 'read', policy);
    expect(loopCheck.allowed).toBe(false);
    expect(loopCheck.reason).toContain('Symlink loop');
  });

  it('detectSeatbeltDenial identifies sandbox denial hints in stderr', () => {
    expect(detectSeatbeltDenial(['normal log line'])).toBeUndefined();
    const hint = detectSeatbeltDenial([
      'starting',
      'sandbox-exec: execvp() of /usr/bin/foo failed: Operation not permitted',
    ]);
    expect(hint).toContain('Sandbox restriction detected');
    expect(hint).toContain('extraReadWritePath');
  });
});

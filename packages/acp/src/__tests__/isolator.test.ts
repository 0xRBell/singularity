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
  PathAccessDeniedError,
  readGuardedTextFile,
  resolveRealPathSafe,
  sliceTextFileLines,
  SymlinkLoopError,
  writeGuardedTextFile,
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
    fs.mkdirSync(path.join(workspaceRoot, 'services'), { recursive: true });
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
    expect(profileText).toContain('(deny file-write*)');
    expect(profileText).toContain(
      `(allow file-write* (subpath "${fs.realpathSync(policy.sharedDir)}"))`,
    );
    expect(profileText).toContain(
      `(allow file-write* (subpath "${fs.realpathSync(path.join(policy.workspaceRoot, 'services'))}"))`,
    );
    expect(profileText).toContain(
      `(allow file-write* (subpath "${fs.realpathSync(policy.extraReadWritePaths[0]!)}"))`,
    );
    expect(profileText).toContain(
      `(deny file-read* file-write* (subpath "${realInternal}"))`,
    );
    expect(profileText).toContain(
      `(deny file-read* file-write* (subpath "${realBetaPrivate}"))`,
    );
    expect(profileText).toContain(`(deny file-write* (subpath "${realBetaHome}"))`);
    expect(profileText).not.toContain(
      `(deny file-read* (subpath "${fs.realpathSync(os.homedir())}"))`,
    );
    expect(profileText).toContain(
      `(deny file-read* (subpath "${path.resolve(os.homedir(), '.ssh')}"))`,
    );
    expect(profileText).toContain(
      `(allow file-read* (subpath "${fs.realpathSync(policy.workspaceRoot)}"))`,
    );
    expect(profileText).toContain('(deny file-read* (literal "/etc/passwd"))');

    // Control characters in paths must be rejected to prevent SBPL injection
    expect(() =>
      buildSeatbeltProfile({
        ...policy,
        extraReadWritePaths: ['/tmp/safe")\n(allow file-write*'],
      }),
    ).toThrow(/control character/i);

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
      checkPathAccess(
        path.join(policy.workspaceRoot, 'services', 'workspace-pulse', 'service.json'),
        'write',
        policy,
      ).allowed,
    ).toBe(true);
    expect(
      checkPathAccess(path.join(policy.workspaceRoot, 'AGENTS.md'), 'write', policy).allowed,
    ).toBe(false);
    expect(
      checkPathAccess(path.join(policy.workspaceRoot, 'services-extra', 'x.txt'), 'write', policy)
        .allowed,
    ).toBe(false);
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

    // Outside Workspace and granted paths: both read and write denied
    expect(checkPathAccess(path.join(root, 'outside.txt'), 'write', policy).allowed).toBe(
      false,
    );
    expect(checkPathAccess(path.join(root, 'outside.txt'), 'read', policy).allowed).toBe(
      false,
    );
    expect(checkPathAccess('/etc/passwd', 'read', policy).allowed).toBe(false);

    // Case-insensitive PRIVATE segment on macOS/Windows cannot bypass peer private deny
    if (process.platform === 'darwin' || process.platform === 'win32') {
      expect(
        checkPathAccess(
          path.join(policy.otherBotHomes[0]!, 'PRIVATE', 'new-secret.txt'),
          'read',
          policy,
        ).allowed,
      ).toBe(false);
    }

    // Symlink escape from botHomeDir into appInternalRoot: denied
    const linkPath = path.join(policy.botHomeDir, 'escape-link');
    fs.symlinkSync(path.join(policy.appInternalRoot, 'daemon.token'), linkPath);
    expect(checkPathAccess(linkPath, 'read', policy).allowed).toBe(false);

    // Dangling symlink pointing into peer bot private dir: read & write denied
    const danglingPrivLink = path.join(policy.botHomeDir, 'dangling-priv');
    fs.symlinkSync(
      path.join(policy.otherBotPrivateDirs[0]!, 'new-secret.txt'),
      danglingPrivLink,
    );
    expect(checkPathAccess(danglingPrivLink, 'write', policy).allowed).toBe(false);
    expect(checkPathAccess(danglingPrivLink, 'read', policy).allowed).toBe(false);

    // Symlink directory pointing into peer bot home: write inside it denied, read allowed
    const peerDirLink = path.join(policy.botHomeDir, 'peer-home-link');
    fs.symlinkSync(policy.otherBotHomes[0]!, peerDirLink);
    expect(
      checkPathAccess(path.join(peerDirLink, 'artifacts', 'out.md'), 'read', policy).allowed,
    ).toBe(true);
    expect(
      checkPathAccess(path.join(peerDirLink, 'artifacts', 'out.md'), 'write', policy).allowed,
    ).toBe(false);
    expect(
      checkPathAccess(path.join(peerDirLink, 'private', 'secret.txt'), 'read', policy).allowed,
    ).toBe(false);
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
    expect(
      detectSeatbeltDenial([
        "sandbox-exec: execvp() of 'agy' failed: No such file or directory",
      ]),
    ).toBeUndefined();
    const hint = detectSeatbeltDenial([
      'starting',
      'sandbox-exec: execvp() of /usr/bin/foo failed: Operation not permitted',
    ]);
    expect(hint).toContain('Sandbox restriction detected');
    expect(hint).toContain('extraReadWritePath');
  });

  it('includes sandboxRuntimeWritePaths in Seatbelt profile without widening checkPathAccess ACL', () => {
    const { root, policy } = makeTempWorkspace();
    const runtimeDir = path.join(root, '.grok');
    fs.mkdirSync(runtimeDir, { recursive: true });
    const policyWithRuntime: IsolationPolicy = {
      ...policy,
      sandboxRuntimeWritePaths: [runtimeDir],
    };

    const profileText = buildSeatbeltProfile(policyWithRuntime);
    expect(profileText).toContain(
      `(allow file-write* (subpath "${fs.realpathSync(runtimeDir)}"))`,
    );

    // Workspace ACL enforced on ACP fs/read & fs/write must still deny driver runtime dirs
    expect(checkPathAccess(path.join(runtimeDir, 'auth.json'), 'write', policyWithRuntime).allowed).toBe(
      false,
    );
    expect(checkPathAccess(path.join(runtimeDir, 'auth.json'), 'read', policyWithRuntime).allowed).toBe(
      false,
    );
  });

  it('readGuardedTextFile / writeGuardedTextFile enforce IsolationPolicy and slice lines', async () => {
    const { policy } = makeTempWorkspace();
    const notes = path.join(policy.botHomeDir, 'notes.md');
    fs.writeFileSync(notes, 'a\nb\nc\nd\n', 'utf8');

    const sliced = await readGuardedTextFile({
      targetPath: notes,
      baseDir: policy.botHomeDir,
      policy,
      line: 2,
      limit: 2,
    });
    expect(sliced.content).toBe('b\nc');
    expect(sliceTextFileLines('a\nb\nc', 1, 2)).toBe('a\nb');

    await writeGuardedTextFile({
      targetPath: path.join(policy.sharedDir, 'out.md'),
      baseDir: policy.botHomeDir,
      content: 'hello',
      policy,
    });
    expect(fs.readFileSync(path.join(policy.sharedDir, 'out.md'), 'utf8')).toBe('hello');

    await expect(
      readGuardedTextFile({
        targetPath: '/etc/passwd',
        baseDir: policy.botHomeDir,
        policy,
      }),
    ).rejects.toBeInstanceOf(PathAccessDeniedError);

    await expect(
      writeGuardedTextFile({
        targetPath: path.join(policy.otherBotHomes[0]!, 'stolen.md'),
        baseDir: policy.botHomeDir,
        content: 'nope',
        policy,
      }),
    ).rejects.toBeInstanceOf(PathAccessDeniedError);
  });
});

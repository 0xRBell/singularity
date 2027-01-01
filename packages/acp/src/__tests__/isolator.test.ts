import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildCodeSessionIsolationPolicy,
  buildSeatbeltProfile,
  checkPathAccess,
  checkSandboxRootSafety,
  createExecutionIsolator,
  detectSeatbeltDenial,
  getHardDeniedHostRoots,
  HARD_DENIED_SYSTEM_LITERALS,
  isDangerousSandboxRoot,
  isGrokCompactionPath,
  isHardDeniedPath,
  isProviderReadWritePath,
  MacOsSeatbeltIsolator,
  NoopIsolator,
  PathAccessDeniedError,
  readGuardedTextFile,
  resolveRealPathSafe,
  sliceTextFileLines,
  SymlinkLoopError,
  validateProviderDirPath,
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
    expect(profileText).toContain(`(deny file-read* file-write* (subpath "${realInternal}"))`);
    expect(profileText).toContain(`(deny file-read* file-write* (subpath "${realBetaPrivate}"))`);
    expect(profileText).toContain(`(deny file-write* (subpath "${realBetaHome}"))`);
    expect(profileText).not.toContain(
      `(deny file-read* (subpath "${fs.realpathSync(os.homedir())}"))`,
    );
    expect(profileText).toContain(
      `(deny file-read* (subpath "${path.resolve(os.homedir(), '.ssh')}"))`,
    );
    expect(profileText).not.toContain(
      `(deny file-read* (subpath "${path.resolve(os.homedir(), 'Library', 'Keychains')}"))`,
    );
    expect(profileText).toContain(
      `(allow file-read* file-write* (subpath "${path.resolve(os.homedir(), 'Library', 'Keychains')}"))`,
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
    expect(checkPathAccess(path.join(policy.botHomeDir, 'notes.md'), 'write', policy).allowed).toBe(
      true,
    );
    expect(checkPathAccess(path.join(policy.sharedDir, 'plan.md'), 'write', policy).allowed).toBe(
      true,
    );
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
      checkPathAccess(path.join(policy.appInternalRoot, 'daemon.token'), 'read', policy).allowed,
    ).toBe(false);

    // Outside Workspace and granted paths: both read and write denied
    expect(checkPathAccess(path.join(root, 'outside.txt'), 'write', policy).allowed).toBe(false);
    expect(checkPathAccess(path.join(root, 'outside.txt'), 'read', policy).allowed).toBe(false);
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
    fs.symlinkSync(path.join(policy.otherBotPrivateDirs[0]!, 'new-secret.txt'), danglingPrivLink);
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
      detectSeatbeltDenial(["sandbox-exec: execvp() of 'agy' failed: No such file or directory"]),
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
    expect(profileText).toContain(`(allow file-write* (subpath "${fs.realpathSync(runtimeDir)}"))`);

    // Workspace ACL enforced on ACP fs/read & fs/write must still deny driver runtime dirs
    expect(
      checkPathAccess(path.join(runtimeDir, 'auth.json'), 'write', policyWithRuntime).allowed,
    ).toBe(false);
    expect(
      checkPathAccess(path.join(runtimeDir, 'auth.json'), 'read', policyWithRuntime).allowed,
    ).toBe(false);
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

    const rangedCases: Array<{ raw: string; line?: number; limit?: number }> = [
      { raw: 'a\nb\nc\nd\n', line: 2, limit: 2 },
      { raw: 'a\nb\nc', line: 3, limit: 5 },
      { raw: 'only-one', limit: 1 },
      { raw: '', line: 1, limit: 1 },
      { raw: 'keep\nall\nlines\n', line: 2 },
    ];
    for (const testCase of rangedCases) {
      fs.writeFileSync(notes, testCase.raw, 'utf8');
      const ranged = await readGuardedTextFile({
        targetPath: notes,
        baseDir: policy.botHomeDir,
        policy,
        line: testCase.line,
        limit: testCase.limit,
      });
      expect(ranged.content).toBe(sliceTextFileLines(testCase.raw, testCase.line, testCase.limit));
    }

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

  it('readGuardedTextFile / writeGuardedTextFile succeed for nested Worktree paths', async () => {
    const { policy: botPolicy } = makeTempWorkspace();
    const managedWorktree = path.join(
      botPolicy.appInternalRoot,
      'worktrees',
      'proj_1',
      'nested-io',
    );
    fs.mkdirSync(managedWorktree, { recursive: true });
    const codePolicy = buildCodeSessionIsolationPolicy({
      workspaceRoot: botPolicy.workspaceRoot,
      appInternalRoot: botPolicy.appInternalRoot,
      writableWorktreePaths: [managedWorktree],
      readOnlyWorktreePaths: [],
    });

    const nestedFile = path.join(managedWorktree, 'src', 'lib', 'notes.md');
    await writeGuardedTextFile({
      targetPath: nestedFile,
      baseDir: managedWorktree,
      content: 'nested-ok\nline-2\n',
      policy: codePolicy,
    });
    expect(fs.readFileSync(nestedFile, 'utf8')).toBe('nested-ok\nline-2\n');

    const readBack = await readGuardedTextFile({
      targetPath: nestedFile,
      baseDir: managedWorktree,
      policy: codePolicy,
      line: 2,
      limit: 1,
    });
    expect(readBack.content).toBe('line-2');
  });

  function installPostCheckSwap(swap: () => void): () => void {
    const originalOpen = fs.promises.open.bind(fs.promises);
    const originalReadFile = fs.promises.readFile.bind(fs.promises);
    const originalWriteFile = fs.promises.writeFile.bind(fs.promises);
    let swapped = false;
    const runSwap = () => {
      if (swapped) return;
      swapped = true;
      swap();
    };

    fs.promises.open = (async (...args: Parameters<typeof fs.promises.open>) => {
      runSwap();
      return originalOpen(...args);
    }) as typeof fs.promises.open;
    fs.promises.readFile = (async (...args: Parameters<typeof fs.promises.readFile>) => {
      runSwap();
      return originalReadFile(...args);
    }) as typeof fs.promises.readFile;
    fs.promises.writeFile = (async (...args: Parameters<typeof fs.promises.writeFile>) => {
      runSwap();
      return originalWriteFile(...args);
    }) as typeof fs.promises.writeFile;

    return () => {
      fs.promises.open = originalOpen;
      fs.promises.readFile = originalReadFile;
      fs.promises.writeFile = originalWriteFile;
    };
  }

  it('readGuardedTextFile refuses a post-check symlink swap outside allowed roots', async () => {
    const { root, policy } = makeTempWorkspace();
    const target = path.join(policy.botHomeDir, 'race-read.txt');
    const secret = path.join(root, 'outside-secret.txt');
    fs.writeFileSync(target, 'safe-read\n', 'utf8');
    fs.writeFileSync(secret, 'SECRET_READ\n', 'utf8');

    const restore = installPostCheckSwap(() => {
      fs.unlinkSync(target);
      fs.symlinkSync(secret, target);
    });

    try {
      await expect(
        readGuardedTextFile({
          targetPath: target,
          baseDir: policy.botHomeDir,
          policy,
        }),
      ).rejects.toThrow();
    } finally {
      restore();
    }

    expect(fs.readFileSync(secret, 'utf8')).toBe('SECRET_READ\n');
    expect(fs.lstatSync(target).isSymbolicLink()).toBe(true);
  });

  it('writeGuardedTextFile refuses a post-check symlink swap outside allowed roots', async () => {
    const { root, policy } = makeTempWorkspace();
    const target = path.join(policy.botHomeDir, 'race-write.txt');
    const secret = path.join(root, 'outside-secret.txt');
    fs.writeFileSync(target, 'safe-write\n', 'utf8');
    fs.writeFileSync(secret, 'SECRET_WRITE\n', 'utf8');

    const restore = installPostCheckSwap(() => {
      fs.unlinkSync(target);
      fs.symlinkSync(secret, target);
    });

    try {
      await expect(
        writeGuardedTextFile({
          targetPath: target,
          baseDir: policy.botHomeDir,
          content: 'pwned\n',
          policy,
        }),
      ).rejects.toThrow();
    } finally {
      restore();
    }

    expect(fs.readFileSync(secret, 'utf8')).toBe('SECRET_WRITE\n');
    expect(fs.lstatSync(target).isSymbolicLink()).toBe(true);
  });

  it('guarded file I/O refuses a post-check parent directory symlink swap', async () => {
    const { root, policy } = makeTempWorkspace();
    const nestedDir = path.join(policy.botHomeDir, 'nested-race');
    const target = path.join(nestedDir, 'file.txt');
    const outsideDir = path.join(root, 'outside-dir');
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(target, 'safe-nested\n', 'utf8');
    fs.writeFileSync(path.join(outsideDir, 'file.txt'), 'SECRET_NESTED\n', 'utf8');

    const restoreRead = installPostCheckSwap(() => {
      fs.rmSync(nestedDir, { recursive: true, force: true });
      fs.symlinkSync(outsideDir, nestedDir);
    });

    try {
      await expect(
        readGuardedTextFile({
          targetPath: target,
          baseDir: policy.botHomeDir,
          policy,
        }),
      ).rejects.toThrow();
    } finally {
      restoreRead();
    }

    expect(fs.readFileSync(path.join(outsideDir, 'file.txt'), 'utf8')).toBe('SECRET_NESTED\n');

    fs.unlinkSync(nestedDir);
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.writeFileSync(target, 'safe-nested\n', 'utf8');

    const restoreWrite = installPostCheckSwap(() => {
      fs.rmSync(nestedDir, { recursive: true, force: true });
      fs.symlinkSync(outsideDir, nestedDir);
    });

    try {
      await expect(
        writeGuardedTextFile({
          targetPath: target,
          baseDir: policy.botHomeDir,
          content: 'pwned-nested\n',
          policy,
        }),
      ).rejects.toThrow();
    } finally {
      restoreWrite();
    }

    expect(fs.readFileSync(path.join(outsideDir, 'file.txt'), 'utf8')).toBe('SECRET_NESTED\n');
  });

  it('buildCodeSessionIsolationPolicy emits last-match-wins Seatbelt rules allowing managed worktrees after appInternalRoot deny', () => {
    const { root, policy: botPolicy } = makeTempWorkspace();
    const managedWritable = path.join(botPolicy.appInternalRoot, 'worktrees', 'proj_1', 'fix-bug');
    const mountedReadOnly = path.join(root, 'readonly-repo');
    fs.mkdirSync(managedWritable, { recursive: true });
    fs.mkdirSync(mountedReadOnly, { recursive: true });

    const codePolicy = buildCodeSessionIsolationPolicy({
      workspaceRoot: botPolicy.workspaceRoot,
      appInternalRoot: botPolicy.appInternalRoot,
      writableWorktreePaths: [managedWritable],
      readOnlyWorktreePaths: [mountedReadOnly],
    });

    const profileText = buildSeatbeltProfile(codePolicy);
    const realInternal = fs.realpathSync(botPolicy.appInternalRoot);
    const realBots = fs.realpathSync(path.join(botPolicy.workspaceRoot, 'bots'));
    const realShared = fs.realpathSync(path.join(botPolicy.workspaceRoot, 'shared'));
    const realServices = fs.realpathSync(path.join(botPolicy.workspaceRoot, 'services'));
    const realWritable = fs.realpathSync(managedWritable);
    const realReadOnly = fs.realpathSync(mountedReadOnly);

    expect(profileText).toContain('(version 1)');
    expect(profileText).toContain('(allow default)');
    expect(profileText).toContain('(deny file-write*)');

    // Must deny workspace bots, shared, services and NOT allow workspaceRoot
    expect(profileText).toContain(`(deny file-read* file-write* (subpath "${realBots}"))`);
    expect(profileText).toContain(`(deny file-read* file-write* (subpath "${realShared}"))`);
    expect(profileText).toContain(`(deny file-read* file-write* (subpath "${realServices}"))`);
    expect(profileText).not.toContain(
      `(allow file-read* (subpath "${fs.realpathSync(botPolicy.workspaceRoot)}"))`,
    );

    // Must deny sensitive host paths and appInternalRoot
    expect(profileText).toContain(
      `(deny file-read* (subpath "${path.resolve(os.homedir(), '.ssh')}"))`,
    );
    expect(profileText).toContain(
      `(deny file-read* (subpath "${path.resolve(os.homedir(), '.aws')}"))`,
    );
    expect(profileText).not.toContain(
      `(deny file-read* (subpath "${path.resolve(os.homedir(), 'Library', 'Keychains')}"))`,
    );
    expect(profileText).toContain(
      `(allow file-read* file-write* (subpath "${path.resolve(os.homedir(), 'Library', 'Keychains')}"))`,
    );
    expect(profileText).toContain('(deny file-read* (literal "/etc/passwd"))');

    const internalDenyRule = `(deny file-read* file-write* (subpath "${realInternal}"))`;
    const roWriteDenyRule = `(deny file-write* (subpath "${realReadOnly}"))`;
    const roReadAllowRule = `(allow file-read* (subpath "${realReadOnly}"))`;
    const rwAllowRule = `(allow file-read* file-write* (subpath "${realWritable}"))`;

    const internalDenyIdx = profileText.indexOf(internalDenyRule);
    const roDenyIdx = profileText.indexOf(roWriteDenyRule);
    const roAllowIdx = profileText.indexOf(roReadAllowRule);
    const rwAllowIdx = profileText.indexOf(rwAllowRule);

    expect(internalDenyIdx).toBeGreaterThan(-1);
    expect(roDenyIdx).toBeGreaterThan(internalDenyIdx);
    expect(roAllowIdx).toBeGreaterThan(internalDenyIdx);
    expect(rwAllowIdx).toBeGreaterThan(internalDenyIdx);
  });

  it('keeps sensitive trees denied after every allow, including poisoned runtime, git, and compaction paths', () => {
    const { policy: botPolicy } = makeTempWorkspace();
    const managedWritable = path.join(botPolicy.appInternalRoot, 'worktrees', 'proj_1', 'poison');
    fs.mkdirSync(managedWritable, { recursive: true });
    const sshDir = path.resolve(os.homedir(), '.ssh');
    const previousGrokHome = process.env.GROK_HOME;
    process.env.GROK_HOME = sshDir;

    try {
      const codePolicy = buildCodeSessionIsolationPolicy({
        workspaceRoot: botPolicy.workspaceRoot,
        appInternalRoot: botPolicy.appInternalRoot,
        writableWorktreePaths: [managedWritable],
        readOnlyWorktreePaths: [],
        sandboxRuntimeWritePaths: [sshDir],
        gitMetadataWritePaths: [sshDir],
      });
      const botPoisoned: IsolationPolicy = {
        ...botPolicy,
        sandboxRuntimeWritePaths: [sshDir],
      };

      for (const profile of [buildSeatbeltProfile(codePolicy), buildSeatbeltProfile(botPoisoned)]) {
        const sshDeny = `(deny file-read* file-write* (subpath "${sshDir}"))`;
        const lastDenyIdx = profile.lastIndexOf(sshDeny);
        const lastWriteAllowIdx = profile.lastIndexOf(`(allow file-write* (subpath "${sshDir}"))`);
        const lastRwAllowIdx = profile.lastIndexOf(
          `(allow file-read* file-write* (subpath "${sshDir}"))`,
        );
        const lastCompactionAllowIdx = profile.lastIndexOf('compaction');
        expect(lastDenyIdx).toBeGreaterThan(-1);
        expect(lastDenyIdx).toBeGreaterThan(lastWriteAllowIdx);
        expect(lastDenyIdx).toBeGreaterThan(lastRwAllowIdx);
        if (lastCompactionAllowIdx >= 0) {
          expect(lastDenyIdx).toBeGreaterThan(lastCompactionAllowIdx);
        }
      }
    } finally {
      if (previousGrokHome === undefined) {
        delete process.env.GROK_HOME;
      } else {
        process.env.GROK_HOME = previousGrokHome;
      }
    }
  });

  it('checkPathAccess enforces Code Session worktree boundaries including managed worktrees under appInternalRoot', () => {
    const { root, policy: botPolicy } = makeTempWorkspace();
    const managedWritable = path.join(botPolicy.appInternalRoot, 'worktrees', 'proj_1', 'feat-x');
    const mountedReadOnly = path.join(root, 'docs-repo');
    fs.mkdirSync(managedWritable, { recursive: true });
    fs.mkdirSync(mountedReadOnly, { recursive: true });

    const codePolicy = buildCodeSessionIsolationPolicy({
      workspaceRoot: botPolicy.workspaceRoot,
      appInternalRoot: botPolicy.appInternalRoot,
      writableWorktreePaths: [managedWritable],
      readOnlyWorktreePaths: [mountedReadOnly],
    });

    // Managed writable worktree under appInternalRoot/worktrees/...: RW allowed
    expect(
      checkPathAccess(path.join(managedWritable, 'src', 'index.ts'), 'read', codePolicy).allowed,
    ).toBe(true);
    expect(
      checkPathAccess(path.join(managedWritable, 'src', 'index.ts'), 'write', codePolicy).allowed,
    ).toBe(true);
    // Relative paths resolve against first writable worktree
    expect(checkPathAccess('package.json', 'write', codePolicy).allowed).toBe(true);

    // Read-only mounted worktree: read allowed, write denied
    expect(
      checkPathAccess(path.join(mountedReadOnly, 'README.md'), 'read', codePolicy).allowed,
    ).toBe(true);
    expect(
      checkPathAccess(path.join(mountedReadOnly, 'README.md'), 'write', codePolicy).allowed,
    ).toBe(false);

    // Rest of appInternalRoot (DB, tokens, parent worktrees dir): denied
    expect(
      checkPathAccess(path.join(botPolicy.appInternalRoot, 'singularity.db'), 'read', codePolicy)
        .allowed,
    ).toBe(false);
    expect(
      checkPathAccess(path.join(botPolicy.appInternalRoot, 'singularity.db'), 'write', codePolicy)
        .allowed,
    ).toBe(false);
    expect(
      checkPathAccess(path.join(botPolicy.appInternalRoot, 'worktrees'), 'read', codePolicy)
        .allowed,
    ).toBe(false);

    // Workspace bots, shared, services: denied for both read and write
    expect(
      checkPathAccess(path.join(botPolicy.botHomeDir, 'notes.md'), 'read', codePolicy).allowed,
    ).toBe(false);
    expect(
      checkPathAccess(path.join(botPolicy.sharedDir, 'plan.md'), 'read', codePolicy).allowed,
    ).toBe(false);
    expect(
      checkPathAccess(
        path.join(botPolicy.workspaceRoot, 'services', 'svc', 'service.json'),
        'read',
        codePolicy,
      ).allowed,
    ).toBe(false);

    // Symlink escape from writable worktree into appInternalRoot DB: denied
    const escapeLink = path.join(managedWritable, 'db-link');
    fs.symlinkSync(path.join(botPolicy.appInternalRoot, 'singularity.db'), escapeLink);
    expect(checkPathAccess(escapeLink, 'read', codePolicy).allowed).toBe(false);
    expect(checkPathAccess(escapeLink, 'write', codePolicy).allowed).toBe(false);

    // Outside paths: denied
    expect(checkPathAccess('/etc/passwd', 'read', codePolicy).allowed).toBe(false);
    expect(checkPathAccess(path.join(root, 'unrelated.txt'), 'read', codePolicy).allowed).toBe(
      false,
    );
  });

  it('Bot mode readOnlyWorktreePaths grants read-only access (including managed worktrees under appInternalRoot) while denying writes and appInternalRoot DB', () => {
    const { root, policy: baseBotPolicy } = makeTempWorkspace();
    const managedWorktree = path.join(
      baseBotPolicy.appInternalRoot,
      'worktrees',
      'proj_1',
      'ux-review',
    );
    const projectRepo = path.join(root, 'singularity-repo');
    fs.mkdirSync(managedWorktree, { recursive: true });
    fs.mkdirSync(projectRepo, { recursive: true });

    const consultPolicy = {
      ...baseBotPolicy,
      readOnlyWorktreePaths: [managedWorktree, projectRepo],
    };

    // Reading inside managed Worktree and Project repo is allowed
    expect(
      checkPathAccess(path.join(managedWorktree, 'package.json'), 'read', consultPolicy).allowed,
    ).toBe(true);
    expect(
      checkPathAccess(path.join(projectRepo, 'README.md'), 'read', consultPolicy).allowed,
    ).toBe(true);

    // Writing inside managed Worktree or Project repo is strictly denied
    expect(
      checkPathAccess(path.join(managedWorktree, 'package.json'), 'write', consultPolicy).allowed,
    ).toBe(false);
    expect(
      checkPathAccess(path.join(projectRepo, 'README.md'), 'write', consultPolicy).allowed,
    ).toBe(false);

    // Rest of appInternalRoot (SQLite DB, secrets, tokens) remains strictly denied
    expect(
      checkPathAccess(
        path.join(baseBotPolicy.appInternalRoot, 'singularity.db'),
        'read',
        consultPolicy,
      ).allowed,
    ).toBe(false);

    // Seatbelt profile emits read-only allow AFTER appInternalRoot deny
    const profileText = buildSeatbeltProfile(consultPolicy);
    const realInternal = fs.realpathSync(baseBotPolicy.appInternalRoot);
    const realManaged = fs.realpathSync(managedWorktree);
    const internalDenyIdx = profileText.indexOf(
      `(deny file-read* file-write* (subpath "${realInternal}"))`,
    );
    const managedWriteDenyIdx = profileText.indexOf(
      `(deny file-write* (subpath "${realManaged}"))`,
    );
    const managedReadAllowIdx = profileText.indexOf(
      `(allow file-read* (subpath "${realManaged}"))`,
    );
    expect(internalDenyIdx).toBeGreaterThan(-1);
    expect(managedWriteDenyIdx).toBeGreaterThan(internalDenyIdx);
    expect(managedReadAllowIdx).toBeGreaterThan(internalDenyIdx);
    expect(profileText).toContain('(allow file-write* (literal "/dev/ptmx"))');
    expect(profileText).toContain('(allow file-write* (regex #"^/dev/ttys[0-9]+$"))');

    // Bot mode writableWorktreePaths grants read+write on the mounted Worktree while
    // keeping appInternalRoot DB strictly denied
    const writableBotPolicy = {
      ...baseBotPolicy,
      writableWorktreePaths: [managedWorktree],
      readOnlyWorktreePaths: [projectRepo],
    };
    expect(
      checkPathAccess(path.join(managedWorktree, 'src', 'app.svelte'), 'write', writableBotPolicy)
        .allowed,
    ).toBe(true);
    expect(
      checkPathAccess(path.join(projectRepo, 'README.md'), 'write', writableBotPolicy).allowed,
    ).toBe(false);
    expect(
      checkPathAccess(
        path.join(baseBotPolicy.appInternalRoot, 'singularity.db'),
        'read',
        writableBotPolicy,
      ).allowed,
    ).toBe(false);
    const writableProfileText = buildSeatbeltProfile(writableBotPolicy);
    const writableAllowIdx = writableProfileText.indexOf(
      `(allow file-read* file-write* (subpath "${realManaged}"))`,
    );
    expect(writableAllowIdx).toBeGreaterThan(
      writableProfileText.indexOf(`(deny file-read* file-write* (subpath "${realInternal}"))`),
    );
  });

  it('gitMetadataWritePaths allows scoped linked worktree .git writes while denying hooks/ and config without widening checkPathAccess', () => {
    const { root, policy: botPolicy } = makeTempWorkspace();
    const repoDir = path.join(root, 'repo');
    const managedWt = path.join(botPolicy.appInternalRoot, 'worktrees', 'proj_1', 'feat-git');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(path.dirname(managedWt), { recursive: true });

    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'README.md'), 'init\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
    execFileSync('git', ['worktree', 'add', '-b', 'feat-git', managedWt, 'main'], { cwd: repoDir });

    const realRepo = fs.realpathSync(repoDir);
    const realWt = fs.realpathSync(managedWt);
    const realGitDir = fs.realpathSync(
      execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-dir'], {
        cwd: realWt,
        encoding: 'utf8',
      }).trim(),
    );
    const realCommonDir = fs.realpathSync(
      execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
        cwd: realWt,
        encoding: 'utf8',
      }).trim(),
    );

    const codePolicy = buildCodeSessionIsolationPolicy({
      workspaceRoot: botPolicy.workspaceRoot,
      appInternalRoot: botPolicy.appInternalRoot,
      writableWorktreePaths: [realWt],
      readOnlyWorktreePaths: [realRepo],
      gitMetadataWritePaths: [realGitDir, realCommonDir],
    });

    const profileText = buildSeatbeltProfile(codePolicy);
    const allowCommonIdx = profileText.indexOf(
      `(allow file-read* file-write* (subpath "${realCommonDir}"))`,
    );
    const denyHooksIdx = profileText.indexOf(
      `(deny file-write* (subpath "${path.join(realCommonDir, 'hooks')}"))`,
    );
    const denyConfigIdx = profileText.indexOf(
      `(deny file-write* (literal "${path.join(realCommonDir, 'config')}"))`,
    );
    expect(allowCommonIdx).toBeGreaterThan(-1);
    expect(denyHooksIdx).toBeGreaterThan(allowCommonIdx);
    expect(denyConfigIdx).toBeGreaterThan(allowCommonIdx);

    // ACP fs/write_text_file ACL must NOT widen to .git or repo working tree
    expect(checkPathAccess(path.join(realCommonDir, 'config'), 'write', codePolicy).allowed).toBe(
      false,
    );
    expect(checkPathAccess(path.join(realRepo, 'README.md'), 'write', codePolicy).allowed).toBe(
      false,
    );

    if (process.platform === 'darwin') {
      const isolator = new MacOsSeatbeltIsolator();
      fs.writeFileSync(path.join(realWt, 'feature.txt'), 'hello git\n', 'utf8');
      const commitScript = [
        'set -e',
        `cd "${realWt}"`,
        'git add feature.txt',
        'git commit -m "feat: sandboxed commit"',
      ].join('\n');
      const wrapped = isolator.wrapSpawn('/bin/sh', ['-c', commitScript], codePolicy);
      try {
        execFileSync(wrapped.command, wrapped.args, { cwd: realWt, encoding: 'utf8' });
      } finally {
        wrapped.cleanup?.();
      }

      const logOut = execFileSync('git', ['log', '-n', '1', '--pretty=%s'], {
        cwd: realWt,
        encoding: 'utf8',
      }).trim();
      expect(logOut).toBe('feat: sandboxed commit');

      // Writing to main repo working tree, .git/hooks, or .git/config must fail under Seatbelt
      const blockedTargets = [
        path.join(realRepo, 'escaped.txt'),
        path.join(realCommonDir, 'hooks', 'pre-commit'),
        path.join(realCommonDir, 'config'),
      ];
      for (const target of blockedTargets) {
        const probe = isolator.wrapSpawn(
          '/bin/sh',
          ['-c', `printf 'evil' >> "${target}"`],
          codePolicy,
        );
        try {
          expect(
            () => execFileSync(probe.command, probe.args, { stdio: 'pipe' }),
            target,
          ).toThrow();
        } finally {
          probe.cleanup?.();
        }
      }
    }
  });

  it('isHardDeniedPath rejects sensitive host trees, system literals, internal root, peer privates, workspace trees in code_session, and symlinks into denied paths', () => {
    const { root, policy } = makeTempWorkspace();
    const home = os.homedir();

    expect(HARD_DENIED_SYSTEM_LITERALS).toEqual([
      '/etc/passwd',
      '/etc/master.passwd',
      '/etc/shadow',
      '/etc/sudoers',
    ]);

    // Credential & personal host trees
    expect(isHardDeniedPath(path.join(home, '.ssh', 'id_rsa'), policy)).toBe(true);
    expect(isHardDeniedPath(path.join(home, '.gnupg', 'secring.gpg'), policy)).toBe(true);
    expect(isHardDeniedPath(path.join(home, '.aws', 'credentials'), policy)).toBe(true);
    expect(isHardDeniedPath(path.join(home, '.kube', 'config'), policy)).toBe(true);
    expect(
      isHardDeniedPath(path.join(home, 'Library', 'Keychains', 'login.keychain-db'), policy),
    ).toBe(true);
    expect(
      isHardDeniedPath(path.join(home, 'Library', 'Cookies', 'Cookies.binarycookies'), policy),
    ).toBe(true);
    expect(isHardDeniedPath(path.join(home, 'Documents', 'tax.pdf'), policy)).toBe(true);
    expect(isHardDeniedPath(path.join(home, 'Desktop', 'note.txt'), policy)).toBe(true);
    expect(isHardDeniedPath(path.join(home, 'Downloads', 'archive.zip'), policy)).toBe(true);
    expect(isHardDeniedPath(path.join(home, '.netrc'), policy)).toBe(true);

    // System literals (including canonical /private/etc/... on macOS)
    for (const lit of HARD_DENIED_SYSTEM_LITERALS) {
      expect(isHardDeniedPath(lit, policy)).toBe(true);
    }

    // appInternalRoot (~/.singularity/) and peer Bot private/
    expect(isHardDeniedPath(path.join(policy.appInternalRoot, 'daemon.token'), policy)).toBe(true);
    expect(
      isHardDeniedPath(path.join(home, '.singularity', 'singularity.db'), {
        ...policy,
        appInternalRoot: path.join(home, '.singularity'),
      }),
    ).toBe(true);
    expect(isHardDeniedPath(path.join(policy.otherBotPrivateDirs[0]!, 'secret.txt'), policy)).toBe(
      true,
    );
    // Own Bot private/ is NOT hard-denied in bot mode
    expect(isHardDeniedPath(path.join(policy.botPrivateDir, 'own.txt'), policy)).toBe(false);
    // With denyAllBotPrivateDirs, any Bot private/ under workspaceRoot is denied
    expect(
      isHardDeniedPath(path.join(policy.botPrivateDir, 'own.txt'), {
        workspaceRoot: policy.workspaceRoot,
        denyAllBotPrivateDirs: true,
      }),
    ).toBe(true);
    expect(
      isHardDeniedPath(path.join(policy.botHomeDir, 'private-notes.md'), {
        workspaceRoot: policy.workspaceRoot,
        denyAllBotPrivateDirs: true,
      }),
    ).toBe(false);

    // code_session mode denies bots, shared, services under workspaceRoot
    const codePolicy = buildCodeSessionIsolationPolicy({
      workspaceRoot: policy.workspaceRoot,
      appInternalRoot: policy.appInternalRoot,
      writableWorktreePaths: [],
      readOnlyWorktreePaths: [],
    });
    expect(isHardDeniedPath(path.join(policy.botHomeDir, 'notes.md'), codePolicy)).toBe(true);
    expect(isHardDeniedPath(path.join(policy.sharedDir, 'plan.md'), codePolicy)).toBe(true);
    expect(isHardDeniedPath(path.join(policy.workspaceRoot, 'services', 'svc'), codePolicy)).toBe(
      true,
    );

    // ~/.agents/skills/foo is allowed
    expect(isHardDeniedPath(path.join(home, '.agents', 'skills', 'foo'), policy)).toBe(false);
    expect(isHardDeniedPath(path.join(home, '.agents', 'skills', 'foo'), codePolicy)).toBe(false);

    // Symlinks pointing into ~/.ssh or appInternalRoot are denied
    const sshLink = path.join(root, 'link-to-ssh');
    fs.symlinkSync(path.join(home, '.ssh', 'config'), sshLink);
    expect(isHardDeniedPath(sshLink, policy)).toBe(true);

    const internalLink = path.join(root, 'link-to-internal');
    fs.symlinkSync(path.join(policy.appInternalRoot, 'daemon.token'), internalLink);
    expect(isHardDeniedPath(internalLink, policy)).toBe(true);

    // Symlink loop and NUL byte fail closed
    const loopA = path.join(root, 'hd-loop-a');
    const loopB = path.join(root, 'hd-loop-b');
    fs.symlinkSync(loopB, loopA);
    fs.symlinkSync(loopA, loopB);
    expect(isHardDeniedPath(loopA, policy)).toBe(true);
    expect(isHardDeniedPath('foo\0bar', policy)).toBe(true);
  });

  it('readOnlyExtraPaths grants read-only access in bot and code_session modes while hard denies always win', () => {
    const { root, policy: baseBotPolicy } = makeTempWorkspace();
    const home = os.homedir();
    const userSkillsDir = path.join(root, 'user-agents', 'skills');
    const managedWorktree = path.join(
      baseBotPolicy.appInternalRoot,
      'worktrees',
      'proj_1',
      'feat-ul',
    );
    fs.mkdirSync(userSkillsDir, { recursive: true });
    fs.mkdirSync(managedWorktree, { recursive: true });
    fs.writeFileSync(path.join(userSkillsDir, 'SKILL.md'), '# Skill\n', 'utf8');

    const sshDir = path.join(home, '.ssh');
    const keychainsDir = path.join(home, 'Library', 'Keychains');
    const documentsDir = path.join(home, 'Documents');

    // Intentionally include hard-denied paths in readOnlyExtraPaths to prove they never win
    const poisonedExtra = [
      userSkillsDir,
      sshDir,
      keychainsDir,
      documentsDir,
      baseBotPolicy.appInternalRoot,
      baseBotPolicy.otherBotPrivateDirs[0]!,
      '/etc/passwd',
    ];

    const botPolicy: IsolationPolicy = {
      ...baseBotPolicy,
      readOnlyExtraPaths: poisonedExtra,
    };

    // Bot mode: valid readOnlyExtraPaths is readable, NEVER writable
    expect(checkPathAccess(path.join(userSkillsDir, 'SKILL.md'), 'read', botPolicy).allowed).toBe(
      true,
    );
    expect(checkPathAccess(path.join(userSkillsDir, 'SKILL.md'), 'write', botPolicy).allowed).toBe(
      false,
    );

    // Bot mode: hard-denied entries remain denied even inside readOnlyExtraPaths
    expect(checkPathAccess(path.join(sshDir, 'id_rsa'), 'read', botPolicy).allowed).toBe(false);
    expect(
      checkPathAccess(path.join(keychainsDir, 'login.keychain-db'), 'read', botPolicy).allowed,
    ).toBe(false);
    expect(
      checkPathAccess(path.join(keychainsDir, 'login.keychain-db'), 'write', botPolicy).allowed,
    ).toBe(false);
    expect(checkPathAccess(path.join(documentsDir, 'secret.txt'), 'read', botPolicy).allowed).toBe(
      false,
    );
    expect(
      checkPathAccess(path.join(baseBotPolicy.appInternalRoot, 'daemon.token'), 'read', botPolicy)
        .allowed,
    ).toBe(false);
    expect(
      checkPathAccess(
        path.join(baseBotPolicy.otherBotPrivateDirs[0]!, 'secret.txt'),
        'read',
        botPolicy,
      ).allowed,
    ).toBe(false);
    expect(checkPathAccess('/etc/passwd', 'read', botPolicy).allowed).toBe(false);

    // Bot mode Seatbelt profile: readOnlyExtraPaths allow-read + deny-write emitted BEFORE hard denies
    const botProfile = buildSeatbeltProfile(botPolicy);
    const realSkills = fs.realpathSync(userSkillsDir);
    const realInternal = fs.realpathSync(baseBotPolicy.appInternalRoot);
    const realBetaPrivate = fs.realpathSync(baseBotPolicy.otherBotPrivateDirs[0]!);

    const botSkillsWriteDeny = botProfile.indexOf(`(deny file-write* (subpath "${realSkills}"))`);
    const botSkillsReadAllow = botProfile.indexOf(`(allow file-read* (subpath "${realSkills}"))`);
    const botInternalDeny = botProfile.indexOf(
      `(deny file-read* file-write* (subpath "${realInternal}"))`,
    );
    const botPeerPrivDeny = botProfile.indexOf(
      `(deny file-read* file-write* (subpath "${realBetaPrivate}"))`,
    );
    const botSshDeny = botProfile.indexOf(`(deny file-read* (subpath "${path.resolve(sshDir)}"))`);
    const botKeychainsAllow = botProfile.indexOf(
      `(allow file-read* file-write* (subpath "${path.resolve(keychainsDir)}"))`,
    );
    const botDocsDeny = botProfile.indexOf(
      `(deny file-read* (subpath "${path.resolve(documentsDir)}"))`,
    );
    const botPasswdDeny = botProfile.indexOf('(deny file-read* (literal "/etc/passwd"))');

    expect(botSkillsWriteDeny).toBeGreaterThan(-1);
    expect(botSkillsReadAllow).toBeGreaterThan(-1);
    expect(botSkillsReadAllow).toBeLessThan(botInternalDeny);
    expect(botSkillsReadAllow).toBeLessThan(botPeerPrivDeny);
    expect(botSkillsReadAllow).toBeLessThan(botSshDeny);
    expect(botKeychainsAllow).toBeGreaterThan(-1);
    expect(botProfile).not.toContain(`(deny file-read* (subpath "${path.resolve(keychainsDir)}"))`);
    expect(botSkillsReadAllow).toBeLessThan(botDocsDeny);
    expect(botSkillsReadAllow).toBeLessThan(botPasswdDeny);
    // Ensure userSkillsDir was NOT added to reallowReadSubpaths after sensitiveHostReadDenyPaths
    expect(botProfile.lastIndexOf(`(allow file-read* (subpath "${realSkills}"))`)).toBe(
      botSkillsReadAllow,
    );
    expect(
      botProfile.lastIndexOf(`(allow file-read* (subpath "${path.resolve(sshDir)}"))`),
    ).toBeLessThan(botSshDeny);

    // Code Session mode: buildCodeSessionIsolationPolicy propagates readOnlyExtraPaths
    const codePolicy = buildCodeSessionIsolationPolicy({
      workspaceRoot: baseBotPolicy.workspaceRoot,
      appInternalRoot: baseBotPolicy.appInternalRoot,
      writableWorktreePaths: [managedWorktree],
      readOnlyWorktreePaths: [],
      readOnlyExtraPaths: [...poisonedExtra, baseBotPolicy.botHomeDir],
    });
    expect(codePolicy.readOnlyExtraPaths).toEqual([...poisonedExtra, baseBotPolicy.botHomeDir]);

    // Empty readOnlyExtraPaths omitted
    const emptyCodePolicy = buildCodeSessionIsolationPolicy({
      workspaceRoot: baseBotPolicy.workspaceRoot,
      appInternalRoot: baseBotPolicy.appInternalRoot,
      writableWorktreePaths: [managedWorktree],
      readOnlyWorktreePaths: [],
      readOnlyExtraPaths: [],
    });
    expect(emptyCodePolicy.readOnlyExtraPaths).toBeUndefined();

    // Code Session mode: valid readOnlyExtraPaths readable, NEVER writable
    expect(checkPathAccess(path.join(userSkillsDir, 'SKILL.md'), 'read', codePolicy).allowed).toBe(
      true,
    );
    expect(checkPathAccess(path.join(userSkillsDir, 'SKILL.md'), 'write', codePolicy).allowed).toBe(
      false,
    );

    // Code Session mode: hard denies (including workspace bots/) win over readOnlyExtraPaths
    expect(checkPathAccess(path.join(sshDir, 'id_rsa'), 'read', codePolicy).allowed).toBe(false);
    expect(
      checkPathAccess(path.join(keychainsDir, 'login.keychain-db'), 'read', codePolicy).allowed,
    ).toBe(false);
    expect(
      checkPathAccess(path.join(keychainsDir, 'login.keychain-db'), 'write', codePolicy).allowed,
    ).toBe(false);
    expect(checkPathAccess(path.join(documentsDir, 'secret.txt'), 'read', codePolicy).allowed).toBe(
      false,
    );
    expect(
      checkPathAccess(path.join(baseBotPolicy.appInternalRoot, 'daemon.token'), 'read', codePolicy)
        .allowed,
    ).toBe(false);
    expect(
      checkPathAccess(path.join(baseBotPolicy.botHomeDir, 'notes.md'), 'read', codePolicy).allowed,
    ).toBe(false);
    expect(checkPathAccess('/etc/passwd', 'read', codePolicy).allowed).toBe(false);

    // Code Session Seatbelt profile ordering
    const codeProfile = buildSeatbeltProfile(codePolicy);
    const codeSkillsWriteDeny = codeProfile.indexOf(`(deny file-write* (subpath "${realSkills}"))`);
    const codeSkillsReadAllow = codeProfile.indexOf(`(allow file-read* (subpath "${realSkills}"))`);
    const codeBotsDeny = codeProfile.indexOf(
      `(deny file-read* file-write* (subpath "${fs.realpathSync(path.join(baseBotPolicy.workspaceRoot, 'bots'))}"))`,
    );
    const codeInternalDeny = codeProfile.indexOf(
      `(deny file-read* file-write* (subpath "${realInternal}"))`,
    );
    const codeSshDeny = codeProfile.indexOf(
      `(deny file-read* (subpath "${path.resolve(sshDir)}"))`,
    );
    const codePasswdDeny = codeProfile.indexOf('(deny file-read* (literal "/etc/passwd"))');

    expect(codeSkillsWriteDeny).toBeGreaterThan(-1);
    expect(codeSkillsReadAllow).toBeGreaterThan(-1);
    expect(codeSkillsReadAllow).toBeLessThan(codeBotsDeny);
    expect(codeSkillsReadAllow).toBeLessThan(codeInternalDeny);
    expect(codeSkillsReadAllow).toBeLessThan(codeSshDeny);
    expect(codeSkillsReadAllow).toBeLessThan(codePasswdDeny);
    expect(codeProfile).not.toContain(
      `(deny file-read* (subpath "${path.resolve(keychainsDir)}"))`,
    );
    expect(codeProfile).toContain(
      `(allow file-read* file-write* (subpath "${path.resolve(keychainsDir)}"))`,
    );
    expect(
      codeProfile.lastIndexOf(`(allow file-read* (subpath "${path.resolve(sshDir)}"))`),
    ).toBeLessThan(codeSshDeny);
    // In Seatbelt, readOnlyExtraPaths write-deny must appear AFTER /tmp and /var/folders allow-write
    const codeTmpAllow = codeProfile.indexOf('(allow file-write* (subpath "/var/folders"))');
    expect(codeSkillsWriteDeny).toBeGreaterThan(codeTmpAllow);

    // Live macOS Seatbelt enforcement: readable and non-writable inside readOnlyExtraPaths
    if (process.platform === 'darwin') {
      const isolator = new MacOsSeatbeltIsolator();
      const targetFile = path.join(userSkillsDir, 'SKILL.md');

      const readProbe = isolator.wrapSpawn('/bin/cat', [targetFile], codePolicy);
      try {
        const out = execFileSync(readProbe.command, readProbe.args, { encoding: 'utf8' });
        expect(out).toBe('# Skill\n');
      } finally {
        readProbe.cleanup?.();
      }

      const writeProbe = isolator.wrapSpawn(
        '/bin/sh',
        ['-c', `printf 'evil' >> "${targetFile}"`],
        codePolicy,
      );
      try {
        expect(() =>
          execFileSync(writeProbe.command, writeProbe.args, { stdio: 'pipe' }),
        ).toThrow();
      } finally {
        writeProbe.cleanup?.();
      }
    }
  });

  it('lets sandboxed processes use the login Keychain while ACP path checks still deny keychain files', () => {
    const { policy: botPolicy } = makeTempWorkspace();
    const home = os.homedir();
    const keychainsDir = path.join(home, 'Library', 'Keychains');
    const loginDb = path.join(keychainsDir, 'login.keychain-db');
    const sshDir = path.join(home, '.ssh');
    const codePolicy = buildCodeSessionIsolationPolicy({
      workspaceRoot: botPolicy.workspaceRoot,
      appInternalRoot: botPolicy.appInternalRoot,
      writableWorktreePaths: [botPolicy.extraReadWritePaths[0]!],
      readOnlyWorktreePaths: [],
    });

    expect(checkPathAccess(loginDb, 'read', botPolicy).allowed).toBe(false);
    expect(checkPathAccess(loginDb, 'write', botPolicy).allowed).toBe(false);
    expect(checkPathAccess(loginDb, 'read', codePolicy).allowed).toBe(false);
    expect(checkPathAccess(loginDb, 'write', codePolicy).allowed).toBe(false);

    for (const policy of [botPolicy, codePolicy]) {
      const profile = buildSeatbeltProfile(policy);
      expect(profile).not.toContain(`(deny file-read* (subpath "${path.resolve(keychainsDir)}"))`);
      expect(profile).toContain(
        `(allow file-read* file-write* (subpath "${path.resolve(keychainsDir)}"))`,
      );
      expect(profile).toContain(`(deny file-read* (subpath "${path.resolve(sshDir)}"))`);
    }

    if (process.platform !== 'darwin') return;

    const isolator = new MacOsSeatbeltIsolator();
    const service = `singularity-kc-test-${process.pid}-${Date.now()}`;
    const account = 'probe';

    const runSecurity = (policy: IsolationPolicy, args: string[]) => {
      const wrapped = isolator.wrapSpawn('/usr/bin/security', args, policy);
      try {
        return execFileSync(wrapped.command, wrapped.args, {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } finally {
        wrapped.cleanup?.();
      }
    };

    try {
      for (const policy of [botPolicy, codePolicy]) {
        const defaultKeychain = runSecurity(policy, ['default-keychain']);
        expect(defaultKeychain).toContain('login.keychain-db');

        runSecurity(policy, [
          'add-generic-password',
          '-a',
          account,
          '-s',
          service,
          '-w',
          'probe-secret-not-real',
        ]);
        const found = runSecurity(policy, ['find-generic-password', '-a', account, '-s', service]);
        expect(found).toContain(service);
        runSecurity(policy, ['delete-generic-password', '-a', account, '-s', service]);
      }

      const sshProbe = isolator.wrapSpawn('/bin/ls', [sshDir], botPolicy);
      try {
        expect(() => execFileSync(sshProbe.command, sshProbe.args, { stdio: 'pipe' })).toThrow();
      } finally {
        sshProbe.cleanup?.();
      }
    } finally {
      try {
        execFileSync(
          '/usr/bin/security',
          ['delete-generic-password', '-a', account, '-s', service],
          {
            stdio: 'pipe',
          },
        );
      } catch {
        // The sandboxed delete should already have removed the throwaway item.
      }
    }
  });

  it('allows Code Sessions read-only access to enabled Workspace Skill dirs under shared/skills/ while keeping rest of shared/, bots/, and services/ denied', () => {
    const { root, policy: baseBotPolicy } = makeTempWorkspace();
    const managedWorktree = path.join(
      baseBotPolicy.appInternalRoot,
      'worktrees',
      'proj_1',
      'feat-ws-skills',
    );
    const enabledSkillDir = path.join(baseBotPolicy.sharedDir, 'skills', 'create-task');
    const enabledSkillRefDir = path.join(enabledSkillDir, 'references');
    const enabledSkillMd = path.join(enabledSkillDir, 'SKILL.md');
    const enabledSkillRef = path.join(enabledSkillRefDir, 'guide.md');
    const disabledSkillDir = path.join(baseBotPolicy.sharedDir, 'skills', 'disabled-skill');
    const disabledSkillMd = path.join(disabledSkillDir, 'SKILL.md');
    const sharedSibling = path.join(baseBotPolicy.sharedDir, 'plan.md');
    const servicesDir = path.join(baseBotPolicy.workspaceRoot, 'services', 'yoto');
    const serviceFile = path.join(servicesDir, 'service.json');

    fs.mkdirSync(managedWorktree, { recursive: true });
    fs.mkdirSync(enabledSkillRefDir, { recursive: true });
    fs.mkdirSync(disabledSkillDir, { recursive: true });
    fs.mkdirSync(servicesDir, { recursive: true });
    fs.writeFileSync(enabledSkillMd, '# Create Task Skill\n', 'utf8');
    fs.writeFileSync(enabledSkillRef, 'Reference details\n', 'utf8');
    fs.writeFileSync(disabledSkillMd, '# Disabled Skill\n', 'utf8');
    fs.writeFileSync(sharedSibling, 'SECRET_SHARED_PLAN\n', 'utf8');
    fs.writeFileSync(serviceFile, '{"secret":true}\n', 'utf8');

    // Escaping symlink inside enabled skill dir pointing to shared/plan.md & bots/
    const symlinkToSharedPlan = path.join(enabledSkillDir, 'escape-shared.md');
    fs.symlinkSync(sharedSibling, symlinkToSharedPlan);
    const symlinkToBot = path.join(enabledSkillDir, 'escape-bot.md');
    fs.symlinkSync(path.join(baseBotPolicy.botHomeDir, 'notes.md'), symlinkToBot);
    fs.writeFileSync(path.join(baseBotPolicy.botHomeDir, 'notes.md'), 'BOT_NOTES\n', 'utf8');

    // Symlinked skill directory inside shared/skills/ pointing to an external safe skill dir
    const externalSkillTarget = path.join(root, 'external-skills', 'linked-skill');
    fs.mkdirSync(externalSkillTarget, { recursive: true });
    fs.writeFileSync(path.join(externalSkillTarget, 'SKILL.md'), '# Linked Skill\n', 'utf8');
    const linkedSkillDir = path.join(baseBotPolicy.sharedDir, 'skills', 'linked-skill');
    fs.symlinkSync(externalSkillTarget, linkedSkillDir);

    const codePolicy = buildCodeSessionIsolationPolicy({
      workspaceRoot: baseBotPolicy.workspaceRoot,
      appInternalRoot: baseBotPolicy.appInternalRoot,
      writableWorktreePaths: [managedWorktree],
      readOnlyWorktreePaths: [],
      // Include enabled skill dirs plus poisoned shared/ and bots/ to verify only valid skill dirs work
      readOnlyExtraPaths: [
        enabledSkillDir,
        linkedSkillDir,
        baseBotPolicy.sharedDir,
        path.join(baseBotPolicy.sharedDir, 'skills'),
        baseBotPolicy.botHomeDir,
        servicesDir,
      ],
    });

    // isHardDeniedPath: strict inside shared/skills/ is NOT hard-denied; shared/, shared/plan.md, shared/skills itself, bots/, services/ ARE hard-denied
    expect(isHardDeniedPath(enabledSkillMd, codePolicy)).toBe(false);
    expect(isHardDeniedPath(enabledSkillRef, codePolicy)).toBe(false);
    expect(isHardDeniedPath(path.join(baseBotPolicy.sharedDir, 'skills'), codePolicy)).toBe(true);
    expect(isHardDeniedPath(sharedSibling, codePolicy)).toBe(true);
    expect(isHardDeniedPath(symlinkToSharedPlan, codePolicy)).toBe(true);
    expect(isHardDeniedPath(symlinkToBot, codePolicy)).toBe(true);
    expect(isHardDeniedPath(path.join(baseBotPolicy.botHomeDir, 'notes.md'), codePolicy)).toBe(
      true,
    );
    expect(isHardDeniedPath(serviceFile, codePolicy)).toBe(true);

    // checkPathAccess with ONLY enabled skill dirs in readOnlyExtraPaths
    const cleanCodePolicy = buildCodeSessionIsolationPolicy({
      workspaceRoot: baseBotPolicy.workspaceRoot,
      appInternalRoot: baseBotPolicy.appInternalRoot,
      writableWorktreePaths: [managedWorktree],
      readOnlyWorktreePaths: [],
      readOnlyExtraPaths: [enabledSkillDir, linkedSkillDir],
    });

    // Enabled workspace skill files & nested dirs are readable, NEVER writable
    expect(checkPathAccess(enabledSkillMd, 'read', cleanCodePolicy).allowed).toBe(true);
    expect(checkPathAccess(enabledSkillRef, 'read', cleanCodePolicy).allowed).toBe(true);
    expect(checkPathAccess(enabledSkillDir, 'read', cleanCodePolicy).allowed).toBe(true);
    expect(
      checkPathAccess(path.join(linkedSkillDir, 'SKILL.md'), 'read', cleanCodePolicy).allowed,
    ).toBe(true);
    expect(checkPathAccess(enabledSkillMd, 'write', cleanCodePolicy).allowed).toBe(false);
    expect(
      checkPathAccess(path.join(enabledSkillDir, 'new.md'), 'write', cleanCodePolicy).allowed,
    ).toBe(false);
    expect(
      checkPathAccess(path.join(linkedSkillDir, 'SKILL.md'), 'write', cleanCodePolicy).allowed,
    ).toBe(false);

    // Disabled workspace skill, shared sibling, escaping symlinks, bots, services stay denied
    expect(checkPathAccess(disabledSkillMd, 'read', cleanCodePolicy).allowed).toBe(false);
    expect(checkPathAccess(sharedSibling, 'read', cleanCodePolicy).allowed).toBe(false);
    expect(checkPathAccess(symlinkToSharedPlan, 'read', cleanCodePolicy).allowed).toBe(false);
    expect(checkPathAccess(symlinkToBot, 'read', cleanCodePolicy).allowed).toBe(false);
    expect(
      checkPathAccess(path.join(baseBotPolicy.botHomeDir, 'notes.md'), 'read', cleanCodePolicy)
        .allowed,
    ).toBe(false);
    expect(checkPathAccess(serviceFile, 'read', cleanCodePolicy).allowed).toBe(false);

    // Seatbelt profile ordering: enabled workspace skill re-allow appears AFTER shared deny and BEFORE ~/.ssh & appInternalRoot denies
    const profile = buildSeatbeltProfile(cleanCodePolicy);
    const realShared = fs.realpathSync(baseBotPolicy.sharedDir);
    const realSkillDir = fs.realpathSync(enabledSkillDir);
    const realInternal = fs.realpathSync(baseBotPolicy.appInternalRoot);
    const sharedDenyIdx = profile.indexOf(
      `(deny file-read* file-write* (subpath "${realShared}"))`,
    );
    const skillAllowIdx = profile.lastIndexOf(`(allow file-read* (subpath "${realSkillDir}"))`);
    const skillWriteDenyIdx = profile.lastIndexOf(`(deny file-write* (subpath "${realSkillDir}"))`);
    const internalDenyIdx = profile.indexOf(
      `(deny file-read* file-write* (subpath "${realInternal}"))`,
    );
    const sshDenyIdx = profile.indexOf(
      `(deny file-read* (subpath "${path.resolve(path.join(os.homedir(), '.ssh'))}"))`,
    );

    expect(sharedDenyIdx).toBeGreaterThan(-1);
    expect(skillAllowIdx).toBeGreaterThan(sharedDenyIdx);
    expect(skillWriteDenyIdx).toBeGreaterThan(sharedDenyIdx);
    expect(skillAllowIdx).toBeLessThan(sshDenyIdx);
    expect(skillAllowIdx).toBeLessThan(internalDenyIdx);
    expect(profile).toContain(`(allow file-read-metadata (literal "${realShared}"))`);
    expect(profile).toContain(
      `(allow file-read-metadata (literal "${path.join(realShared, 'skills')}"))`,
    );

    // Poisoned policy does NOT emit subpath allow for shared/ or shared/skills/ or bots/ or services/
    const poisonedProfile = buildSeatbeltProfile(codePolicy);
    expect(
      poisonedProfile.lastIndexOf(`(allow file-read* (subpath "${realShared}"))`),
    ).toBeLessThan(
      poisonedProfile.indexOf(`(deny file-read* file-write* (subpath "${realShared}"))`),
    );

    // Live macOS Seatbelt enforcement
    if (process.platform === 'darwin') {
      const isolator = new MacOsSeatbeltIsolator();

      // 1. realpath + cat + ls succeed on enabled Workspace Skill dir/files
      const readProbe = isolator.wrapSpawn(
        '/bin/sh',
        [
          '-c',
          `cat "${enabledSkillMd}" && cat "${enabledSkillRef}" && ls "${enabledSkillDir}" > /dev/null`,
        ],
        cleanCodePolicy,
      );
      try {
        const out = execFileSync(readProbe.command, readProbe.args, { encoding: 'utf8' });
        expect(out).toBe('# Create Task Skill\nReference details\n');
      } finally {
        readProbe.cleanup?.();
      }

      // 2. Node fs.realpathSync succeeds on enabled Workspace Skill file (was EPERM before)
      const realpathProbe = isolator.wrapSpawn(
        process.execPath,
        [
          '-e',
          `const fs = require('node:fs'); console.log(fs.realpathSync(${JSON.stringify(enabledSkillMd)}));`,
        ],
        cleanCodePolicy,
      );
      try {
        const out = execFileSync(realpathProbe.command, realpathProbe.args, {
          encoding: 'utf8',
        }).trim();
        expect(out).toBe(fs.realpathSync(enabledSkillMd));
      } finally {
        realpathProbe.cleanup?.();
      }

      // 3. Symlinked skill directory inside shared/skills/ is readable
      const linkedProbe = isolator.wrapSpawn(
        '/bin/cat',
        [path.join(linkedSkillDir, 'SKILL.md')],
        cleanCodePolicy,
      );
      try {
        const out = execFileSync(linkedProbe.command, linkedProbe.args, { encoding: 'utf8' });
        expect(out).toBe('# Linked Skill\n');
      } finally {
        linkedProbe.cleanup?.();
      }

      // 4. Writes to enabled skill dir, reads of disabled skill, shared/plan.md, ls shared/, bots/, services/ all fail
      const deniedCommands = [
        `printf 'evil' >> "${enabledSkillMd}"`,
        `cat "${disabledSkillMd}"`,
        `cat "${sharedSibling}"`,
        `ls "${baseBotPolicy.sharedDir}"`,
        `ls "${path.join(baseBotPolicy.sharedDir, 'skills')}"`,
        `cat "${symlinkToSharedPlan}"`,
        `cat "${path.join(baseBotPolicy.botHomeDir, 'notes.md')}"`,
        `cat "${serviceFile}"`,
      ];
      for (const cmd of deniedCommands) {
        const probe = isolator.wrapSpawn('/bin/sh', ['-c', cmd], cleanCodePolicy);
        try {
          expect(() => execFileSync(probe.command, probe.args, { stdio: 'pipe' })).toThrow();
        } finally {
          probe.cleanup?.();
        }
      }
    }
  });

  it('allows Grok compaction transcript reads and writes while keeping other ~/.grok paths denied', async () => {
    const { policy: botPolicy } = makeTempWorkspace();
    const grokHome = fs.mkdtempSync(path.join(os.tmpdir(), 'singularity-grok-home-'));
    tempDirs.push(grokHome);
    const previousGrokHome = process.env.GROK_HOME;
    process.env.GROK_HOME = grokHome;

    try {
      const compactionDir = path.join(
        grokHome,
        'agent-host',
        'projects',
        'Users-ryan-worktree',
        'agent-transcripts',
        'conv-1',
        'compaction',
      );
      const subagentCompactionDir = path.join(
        grokHome,
        'agent-host',
        'projects',
        'Users-ryan-worktree',
        'agent-transcripts',
        'conv-1',
        'subagents',
        'sub-1',
        'compaction',
      );
      fs.mkdirSync(compactionDir, { recursive: true });
      fs.mkdirSync(subagentCompactionDir, { recursive: true });

      const segmentPath = path.join(compactionDir, 'segment_000.md');
      const indexPath = path.join(compactionDir, 'INDEX.md');
      const subagentSegmentPath = path.join(subagentCompactionDir, 'segment_000.md');
      const transcriptPath = path.join(
        grokHome,
        'agent-host',
        'projects',
        'Users-ryan-worktree',
        'agent-transcripts',
        'conv-1',
        'conv-1.jsonl',
      );
      const configPath = path.join(grokHome, 'config.toml');

      const managedWritable = path.join(
        botPolicy.appInternalRoot,
        'worktrees',
        'proj_1',
        'feat-compact',
      );
      fs.mkdirSync(managedWritable, { recursive: true });
      const codePolicy = buildCodeSessionIsolationPolicy({
        workspaceRoot: botPolicy.workspaceRoot,
        appInternalRoot: botPolicy.appInternalRoot,
        writableWorktreePaths: [managedWritable],
        readOnlyWorktreePaths: [],
      });

      expect(isGrokCompactionPath(segmentPath)).toBe(true);
      expect(isGrokCompactionPath(indexPath)).toBe(true);
      expect(isGrokCompactionPath(subagentSegmentPath)).toBe(true);
      expect(isGrokCompactionPath(transcriptPath)).toBe(false);
      expect(isGrokCompactionPath(configPath)).toBe(false);

      for (const policy of [botPolicy, codePolicy]) {
        expect(checkPathAccess(segmentPath, 'write', policy).allowed).toBe(true);
        expect(checkPathAccess(segmentPath, 'read', policy).allowed).toBe(true);
        expect(checkPathAccess(indexPath, 'write', policy).allowed).toBe(true);
        expect(checkPathAccess(subagentSegmentPath, 'write', policy).allowed).toBe(true);
        expect(checkPathAccess(transcriptPath, 'write', policy).allowed).toBe(false);
        expect(checkPathAccess(configPath, 'write', policy).allowed).toBe(false);
      }

      await writeGuardedTextFile({
        targetPath: segmentPath,
        baseDir: managedWritable,
        content: 'compacted\n',
        policy: codePolicy,
      });
      expect(fs.readFileSync(segmentPath, 'utf8')).toBe('compacted\n');

      const profile = buildSeatbeltProfile(codePolicy);
      expect(profile).toContain('/agent-transcripts/[^/]+/compaction(/.*)?$');
      expect(profile).toContain('/subagents/[^/]+/compaction(/.*)?$');
    } finally {
      if (previousGrokHome === undefined) {
        delete process.env.GROK_HOME;
      } else {
        process.env.GROK_HOME = previousGrokHome;
      }
    }
  });

  it('allows Bot-mode seatbelt profiles to traverse and read managed Worktrees under appInternalRoot while denying writes and daemon secrets', () => {
    const { policy } = makeTempWorkspace();
    const managedWorktree = path.join(policy.appInternalRoot, 'worktrees', 'proj_1', 'feat-auth');
    fs.mkdirSync(managedWorktree, { recursive: true });
    const readmePath = path.join(managedWorktree, 'README.md');
    const tokenPath = path.join(policy.appInternalRoot, 'daemon.token');
    fs.writeFileSync(readmePath, 'managed-worktree-ok\n', 'utf8');
    fs.writeFileSync(tokenPath, 'top-secret-token\n', 'utf8');

    const botPolicy: IsolationPolicy = {
      ...policy,
      readOnlyWorktreePaths: [managedWorktree],
    };

    const realInternal = fs.realpathSync(policy.appInternalRoot);
    const realWorktreesDir = fs.realpathSync(path.join(policy.appInternalRoot, 'worktrees'));
    const realProjDir = fs.realpathSync(path.join(policy.appInternalRoot, 'worktrees', 'proj_1'));
    const realManagedWorktree = fs.realpathSync(managedWorktree);

    const profileText = buildSeatbeltProfile(botPolicy);
    expect(profileText).toContain(`(deny file-read* file-write* (subpath "${realInternal}"))`);
    expect(profileText).toContain(`(allow file-read-metadata (literal "${realInternal}"))`);
    expect(profileText).toContain(`(allow file-read-metadata (literal "${realWorktreesDir}"))`);
    expect(profileText).toContain(`(allow file-read-metadata (literal "${realProjDir}"))`);
    expect(profileText).toContain(`(allow file-read* (subpath "${realManagedWorktree}"))`);
    expect(profileText).toContain(`(deny file-write* (subpath "${realManagedWorktree}"))`);

    if (process.platform === 'darwin') {
      const isolator = new MacOsSeatbeltIsolator();
      const realReadme = fs.realpathSync(readmePath);
      const realToken = fs.realpathSync(tokenPath);
      const readProbe = isolator.wrapSpawn('/bin/cat', [realReadme], botPolicy);
      try {
        const out = execFileSync(readProbe.command, readProbe.args, { encoding: 'utf8' });
        expect(out).toBe('managed-worktree-ok\n');
      } finally {
        readProbe.cleanup?.();
      }

      const secretProbe = isolator.wrapSpawn('/bin/cat', [realToken], botPolicy);
      try {
        expect(() =>
          execFileSync(secretProbe.command, secretProbe.args, { stdio: 'pipe' }),
        ).toThrow();
      } finally {
        secretProbe.cleanup?.();
      }

      const writeProbe = isolator.wrapSpawn(
        '/bin/sh',
        ['-c', `echo bad >> "${realReadme}"`],
        botPolicy,
      );
      try {
        expect(() =>
          execFileSync(writeProbe.command, writeProbe.args, { stdio: 'pipe' }),
        ).toThrow();
      } finally {
        writeProbe.cleanup?.();
      }
    }
  });

  it('isolates repo-less Agents to scratchDir + workspace/shared RW and registered Projects RO while denying Bot private dirs and daemon secrets', () => {
    const { root, policy } = makeTempWorkspace();
    const scratchDir = path.join(policy.appInternalRoot, 'agent-scratch', 'cs_repoless_1');
    const sharedDir = policy.sharedDir;
    const projectDir = path.join(root, 'registered-repo');
    const botPrivateSecret = path.join(policy.botPrivateDir, 'secret.txt');
    const tokenPath = path.join(policy.appInternalRoot, 'daemon.token');
    fs.mkdirSync(scratchDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'README.md'), 'repo-readme\n', 'utf8');
    fs.writeFileSync(botPrivateSecret, 'bot-private-secret\n', 'utf8');
    fs.writeFileSync(tokenPath, 'daemon-secret\n', 'utf8');

    const agentPolicy = buildCodeSessionIsolationPolicy({
      workspaceRoot: policy.workspaceRoot,
      appInternalRoot: policy.appInternalRoot,
      writableWorktreePaths: [scratchDir, sharedDir],
      readOnlyWorktreePaths: [projectDir],
    });

    expect(checkPathAccess(path.join(scratchDir, 'notes.md'), 'write', agentPolicy).allowed).toBe(
      true,
    );
    expect(checkPathAccess(path.join(sharedDir, 'report.md'), 'write', agentPolicy).allowed).toBe(
      true,
    );
    expect(checkPathAccess(path.join(projectDir, 'README.md'), 'read', agentPolicy).allowed).toBe(
      true,
    );
    expect(checkPathAccess(path.join(projectDir, 'README.md'), 'write', agentPolicy).allowed).toBe(
      false,
    );
    expect(checkPathAccess(botPrivateSecret, 'read', agentPolicy).allowed).toBe(false);
    expect(checkPathAccess(tokenPath, 'read', agentPolicy).allowed).toBe(false);

    if (process.platform === 'darwin') {
      const isolator = new MacOsSeatbeltIsolator();
      const realScratch = fs.realpathSync(scratchDir);
      const realShared = fs.realpathSync(sharedDir);
      const realProjectReadme = fs.realpathSync(path.join(projectDir, 'README.md'));
      const realBotPrivate = fs.realpathSync(botPrivateSecret);
      const realToken = fs.realpathSync(tokenPath);

      const okProbe = isolator.wrapSpawn(
        '/bin/sh',
        [
          '-c',
          `echo ok > "${path.join(realScratch, 'out.txt')}" && echo shared > "${path.join(realShared, 'report.md')}" && cat "${realProjectReadme}"`,
        ],
        agentPolicy,
      );
      try {
        expect(execFileSync(okProbe.command, okProbe.args, { encoding: 'utf8' })).toBe(
          'repo-readme\n',
        );
      } finally {
        okProbe.cleanup?.();
      }

      for (const cmd of [
        `echo mut >> "${realProjectReadme}"`,
        `cat "${realBotPrivate}"`,
        `cat "${realToken}"`,
      ]) {
        const denyProbe = isolator.wrapSpawn('/bin/sh', ['-c', cmd], agentPolicy);
        try {
          expect(() =>
            execFileSync(denyProbe.command, denyProbe.args, { stdio: 'pipe' }),
          ).toThrow();
        } finally {
          denyProbe.cleanup?.();
        }
      }
    }
  });

  it('lets a Bot-linked repo-less Agent read and write the linked Bot home while denying peer private and daemon secrets', () => {
    const { policy } = makeTempWorkspace();
    const scratchDir = path.join(policy.appInternalRoot, 'agent-scratch', 'cs_linked_1');
    const artifactsFile = path.join(policy.botHomeDir, 'artifacts', 'poteto-method-guide.html');
    const ownPrivate = path.join(policy.botPrivateDir, 'notes.md');
    const peerPrivate = path.join(policy.otherBotPrivateDirs[0]!, 'secret.txt');
    const servicesFile = path.join(policy.workspaceRoot, 'services', 'yoto', 'state.json');
    const tokenPath = path.join(policy.appInternalRoot, 'daemon.token');
    fs.mkdirSync(scratchDir, { recursive: true });
    fs.mkdirSync(path.dirname(artifactsFile), { recursive: true });
    fs.mkdirSync(path.dirname(servicesFile), { recursive: true });
    fs.writeFileSync(artifactsFile, '<html>old</html>\n', 'utf8');
    fs.writeFileSync(ownPrivate, 'own-private\n', 'utf8');
    fs.writeFileSync(peerPrivate, 'peer-private\n', 'utf8');
    fs.writeFileSync(tokenPath, 'daemon-secret\n', 'utf8');

    const unlinkedPolicy = buildCodeSessionIsolationPolicy({
      workspaceRoot: policy.workspaceRoot,
      appInternalRoot: policy.appInternalRoot,
      writableWorktreePaths: [scratchDir, policy.sharedDir],
      readOnlyWorktreePaths: [],
    });
    expect(unlinkedPolicy.botHomeDir).toBe('');
    expect(checkPathAccess(artifactsFile, 'read', unlinkedPolicy).allowed).toBe(false);
    expect(checkPathAccess(ownPrivate, 'read', unlinkedPolicy).allowed).toBe(false);

    const linkedPolicy = buildCodeSessionIsolationPolicy({
      workspaceRoot: policy.workspaceRoot,
      appInternalRoot: policy.appInternalRoot,
      writableWorktreePaths: [
        scratchDir,
        policy.sharedDir,
        policy.botHomeDir,
        path.join(policy.workspaceRoot, 'services'),
      ],
      readOnlyWorktreePaths: policy.otherBotHomes,
      botHomeDir: policy.botHomeDir,
      botPrivateDir: policy.botPrivateDir,
      sharedDir: policy.sharedDir,
      otherBotHomes: policy.otherBotHomes,
      otherBotPrivateDirs: policy.otherBotPrivateDirs,
    });

    expect(checkPathAccess(artifactsFile, 'read', linkedPolicy).allowed).toBe(true);
    expect(checkPathAccess(artifactsFile, 'write', linkedPolicy).allowed).toBe(true);
    expect(checkPathAccess(ownPrivate, 'read', linkedPolicy).allowed).toBe(true);
    expect(checkPathAccess(ownPrivate, 'write', linkedPolicy).allowed).toBe(true);
    expect(checkPathAccess(servicesFile, 'write', linkedPolicy).allowed).toBe(true);
    expect(checkPathAccess(peerPrivate, 'read', linkedPolicy).allowed).toBe(false);
    expect(checkPathAccess(peerPrivate, 'write', linkedPolicy).allowed).toBe(false);
    expect(checkPathAccess(tokenPath, 'read', linkedPolicy).allowed).toBe(false);
    expect(
      checkPathAccess(path.join(policy.otherBotHomes[0]!, 'notes.md'), 'read', linkedPolicy)
        .allowed,
    ).toBe(true);
    expect(
      checkPathAccess(path.join(policy.otherBotHomes[0]!, 'notes.md'), 'write', linkedPolicy)
        .allowed,
    ).toBe(false);
    expect(isHardDeniedPath(peerPrivate, linkedPolicy)).toBe(true);
    expect(isHardDeniedPath(artifactsFile, linkedPolicy)).toBe(false);

    if (process.platform === 'darwin') {
      const isolator = new MacOsSeatbeltIsolator();
      const realArtifacts = fs.realpathSync(artifactsFile);
      const realPrivate = fs.realpathSync(ownPrivate);
      const realPeerPrivate = fs.realpathSync(peerPrivate);
      const realToken = fs.realpathSync(tokenPath);

      const okProbe = isolator.wrapSpawn(
        '/bin/sh',
        [
          '-c',
          `cat "${realPrivate}" && echo '<html>new</html>' > "${realArtifacts}" && cat "${realArtifacts}"`,
        ],
        linkedPolicy,
      );
      try {
        expect(execFileSync(okProbe.command, okProbe.args, { encoding: 'utf8' })).toBe(
          'own-private\n<html>new</html>\n',
        );
      } finally {
        okProbe.cleanup?.();
      }

      for (const cmd of [`cat "${realPeerPrivate}"`, `cat "${realToken}"`]) {
        const denyProbe = isolator.wrapSpawn('/bin/sh', ['-c', cmd], linkedPolicy);
        try {
          expect(() =>
            execFileSync(denyProbe.command, denyProbe.args, { stdio: 'pipe' }),
          ).toThrow();
        } finally {
          denyProbe.cleanup?.();
        }
      }

      const unlinkedDeny = isolator.wrapSpawn(
        '/bin/sh',
        ['-c', `cat "${realArtifacts}"`],
        unlinkedPolicy,
      );
      try {
        expect(() =>
          execFileSync(unlinkedDeny.command, unlinkedDeny.args, { stdio: 'pipe' }),
        ).toThrow();
      } finally {
        unlinkedDeny.cleanup?.();
      }
    }
  });

  it('lets a Bot-linked project Agent mkdir and write under shared, Bot home, and services when those trees are not writable worktrees', () => {
    const { policy } = makeTempWorkspace();
    const managedWorktree = path.join(
      policy.appInternalRoot,
      'worktrees',
      'proj_1',
      'feat-linked-shared',
    );
    const ownNotes = path.join(policy.botHomeDir, 'notes.md');
    const ownPrivate = path.join(policy.botPrivateDir, 'notes.md');
    const peerPrivate = path.join(policy.otherBotPrivateDirs[0]!, 'secret.txt');
    const servicesFile = path.join(policy.workspaceRoot, 'services', 'yoto', 'state.json');
    const tokenPath = path.join(policy.appInternalRoot, 'daemon.token');
    fs.mkdirSync(managedWorktree, { recursive: true });
    fs.mkdirSync(path.dirname(servicesFile), { recursive: true });
    fs.writeFileSync(ownNotes, 'own-home\n', 'utf8');
    fs.writeFileSync(ownPrivate, 'own-private\n', 'utf8');
    fs.writeFileSync(peerPrivate, 'peer-private\n', 'utf8');
    fs.writeFileSync(tokenPath, 'daemon-secret\n', 'utf8');

    const linkedPolicy = buildCodeSessionIsolationPolicy({
      workspaceRoot: policy.workspaceRoot,
      appInternalRoot: policy.appInternalRoot,
      writableWorktreePaths: [managedWorktree],
      readOnlyWorktreePaths: policy.otherBotHomes,
      botHomeDir: policy.botHomeDir,
      botPrivateDir: policy.botPrivateDir,
      sharedDir: policy.sharedDir,
      otherBotHomes: policy.otherBotHomes,
      otherBotPrivateDirs: policy.otherBotPrivateDirs,
    });

    expect(linkedPolicy.writableWorktreePaths).toEqual([managedWorktree]);
    expect(
      checkPathAccess(path.join(policy.sharedDir, 'handoffs', 'note.md'), 'write', linkedPolicy)
        .allowed,
    ).toBe(true);
    expect(checkPathAccess(ownNotes, 'write', linkedPolicy).allowed).toBe(true);
    expect(checkPathAccess(ownPrivate, 'write', linkedPolicy).allowed).toBe(true);
    expect(checkPathAccess(servicesFile, 'write', linkedPolicy).allowed).toBe(true);
    expect(
      checkPathAccess(path.join(policy.workspaceRoot, 'AGENTS.md'), 'write', linkedPolicy).allowed,
    ).toBe(false);
    expect(
      checkPathAccess(path.join(policy.otherBotHomes[0]!, 'notes.md'), 'write', linkedPolicy)
        .allowed,
    ).toBe(false);
    expect(checkPathAccess(peerPrivate, 'read', linkedPolicy).allowed).toBe(false);
    expect(checkPathAccess(peerPrivate, 'write', linkedPolicy).allowed).toBe(false);
    expect(checkPathAccess(tokenPath, 'read', linkedPolicy).allowed).toBe(false);

    const profileText = buildSeatbeltProfile(linkedPolicy);
    const realShared = fs.realpathSync(policy.sharedDir);
    const realBotHome = fs.realpathSync(policy.botHomeDir);
    const realPrivate = fs.realpathSync(policy.botPrivateDir);
    const realServices = fs.realpathSync(path.join(policy.workspaceRoot, 'services'));
    expect(profileText).toContain(`(allow file-read* file-write* (subpath "${realShared}"))`);
    expect(profileText).toContain(`(allow file-read* file-write* (subpath "${realBotHome}"))`);
    expect(profileText).toContain(`(allow file-read* file-write* (subpath "${realPrivate}"))`);
    expect(profileText).toContain(`(allow file-read* file-write* (subpath "${realServices}"))`);

    if (process.platform === 'darwin') {
      const isolator = new MacOsSeatbeltIsolator();
      const sharedFile = path.join(realShared, 'subdir', 'file');
      const realWorktreeFile = path.join(fs.realpathSync(managedWorktree), 'ok.txt');
      const realOwnNotes = fs.realpathSync(ownNotes);
      const realOwnPrivate = fs.realpathSync(ownPrivate);
      const realServicesFile = path.join(realServices, 'yoto', 'state.json');
      const realPeerPrivate = fs.realpathSync(peerPrivate);
      const realToken = fs.realpathSync(tokenPath);

      const okProbe = isolator.wrapSpawn(
        '/bin/sh',
        [
          '-c',
          [
            `mkdir -p "${path.dirname(sharedFile)}"`,
            `printf 'shared-ok' > "${sharedFile}"`,
            `printf 'worktree-ok' > "${realWorktreeFile}"`,
            `printf 'home-ok' > "${realOwnNotes}"`,
            `printf 'private-ok' > "${realOwnPrivate}"`,
            `printf 'services-ok' > "${realServicesFile}"`,
            `cat "${sharedFile}"`,
          ].join(' && '),
        ],
        linkedPolicy,
      );
      try {
        expect(execFileSync(okProbe.command, okProbe.args, { encoding: 'utf8' })).toBe('shared-ok');
      } finally {
        okProbe.cleanup?.();
      }
      expect(fs.readFileSync(sharedFile, 'utf8')).toBe('shared-ok');
      expect(fs.readFileSync(realWorktreeFile, 'utf8')).toBe('worktree-ok');
      expect(fs.readFileSync(realOwnNotes, 'utf8')).toBe('home-ok');
      expect(fs.readFileSync(realOwnPrivate, 'utf8')).toBe('private-ok');
      expect(fs.readFileSync(realServicesFile, 'utf8')).toBe('services-ok');

      for (const cmd of [`cat "${realPeerPrivate}"`, `cat "${realToken}"`]) {
        const denyProbe = isolator.wrapSpawn('/bin/sh', ['-c', cmd], linkedPolicy);
        try {
          expect(() =>
            execFileSync(denyProbe.command, denyProbe.args, { stdio: 'pipe' }),
          ).toThrow();
        } finally {
          denyProbe.cleanup?.();
        }
      }
    }
  });

  it('validateProviderDirPath accepts valid provider dirs and rejects dangerous or protected paths', () => {
    const { root, policy } = makeTempWorkspace();
    const customDir = path.join(root, 'custom-provider');
    fs.mkdirSync(customDir, { recursive: true });

    expect(validateProviderDirPath('~/.gemini', policy).valid).toBe(true);
    expect(validateProviderDirPath('~/.grok', policy).valid).toBe(true);
    expect(validateProviderDirPath('~/.local/share/opencode', policy).valid).toBe(true);
    expect(validateProviderDirPath(customDir, policy).valid).toBe(true);

    // Reject empty, relative, root, home, ancestors of home/protected paths, and hard-denied paths
    const invalidCases = [
      '',
      '   ',
      'relative/path',
      '.gemini',
      '~',
      '~/',
      '~//etc/passwd',
      '/',
      '/tmp',
      '/var',
      '/var/folders',
      os.tmpdir(),
      '/opt',
      '/usr',
      '/System',
      os.homedir(),
      path.dirname(os.homedir()),
      '~/.config',
      '~/.local',
      '~/.local/share',
      '~/.cache',
      '~/.agents',
      '~/.agents/skills',
      '~/Library/Application Support',
      '~/.ssh',
      '~/.ssh/subdir',
      '~/.aws',
      '~/.gnupg',
      '~/.kube',
      '~/Library',
      '~/Library/Keychains',
      '~/Documents',
      '~/.singularity',
      policy.appInternalRoot,
      policy.workspaceRoot,
      policy.botHomeDir,
      policy.otherBotPrivateDirs[0]!,
      '/etc',
      '/etc/passwd',
      '/tmp/bad\nline',
    ];
    for (const candidate of invalidCases) {
      expect(validateProviderDirPath(candidate, policy).valid, candidate).toBe(false);
    }
  });

  it('providerReadWritePaths allows read/write in Bot and Code Session isolation while preserving hard denies and symlink protection', async () => {
    const { root, policy: baseBotPolicy } = makeTempWorkspace();
    const providerDir = path.join(root, '.gemini-custom');
    const otherProviderDir = path.join(root, '.other-provider');
    const managedWritable = path.join(
      baseBotPolicy.appInternalRoot,
      'worktrees',
      'proj_1',
      'feat-provider-dirs',
    );
    fs.mkdirSync(providerDir, { recursive: true });
    fs.mkdirSync(otherProviderDir, { recursive: true });
    fs.mkdirSync(managedWritable, { recursive: true });

    const brainFile = path.join(providerDir, 'brain', 'notes.md');
    const otherFile = path.join(otherProviderDir, 'secret.json');
    fs.writeFileSync(otherFile, 'other-provider\n', 'utf8');

    // Symlink inside providerDir attempting to escape to ~/.ssh and appInternalRoot
    const sshEscape = path.join(providerDir, 'ssh-link');
    fs.symlinkSync(path.join(os.homedir(), '.ssh', 'id_rsa'), sshEscape);
    const dbEscape = path.join(providerDir, 'db-link');
    fs.symlinkSync(path.join(baseBotPolicy.appInternalRoot, 'daemon.token'), dbEscape);

    const poisonedProviderDirs = [
      providerDir,
      path.join(os.homedir(), '.ssh'),
      path.join(os.homedir(), '.agents'),
      baseBotPolicy.appInternalRoot,
      baseBotPolicy.otherBotPrivateDirs[0]!,
      '/',
      '/tmp',
      os.homedir(),
    ];

    const readOnlyRepo = path.join(root, 'readonly-mount');
    fs.mkdirSync(readOnlyRepo, { recursive: true });
    const readOnlyFile = path.join(readOnlyRepo, 'README.md');
    fs.writeFileSync(readOnlyFile, 'readonly\n', 'utf8');
    const userAgentsSkill = path.join(os.homedir(), '.agents', 'skills', 'demo', 'SKILL.md');

    const botPolicy: IsolationPolicy = {
      ...baseBotPolicy,
      readOnlyExtraPaths: [path.join(os.homedir(), '.agents')],
      readOnlyWorktreePaths: [readOnlyRepo],
      providerReadWritePaths: [...poisonedProviderDirs, readOnlyRepo],
    };
    const codePolicy = buildCodeSessionIsolationPolicy({
      workspaceRoot: baseBotPolicy.workspaceRoot,
      appInternalRoot: baseBotPolicy.appInternalRoot,
      writableWorktreePaths: [managedWritable],
      readOnlyWorktreePaths: [readOnlyRepo],
      readOnlyExtraPaths: [path.join(os.homedir(), '.agents')],
      providerReadWritePaths: [...poisonedProviderDirs, readOnlyRepo],
    });

    for (const policy of [botPolicy, codePolicy]) {
      expect(isProviderReadWritePath(brainFile, policy)).toBe(true);
      expect(checkPathAccess(brainFile, 'read', policy).allowed).toBe(true);
      expect(checkPathAccess(brainFile, 'write', policy).allowed).toBe(true);

      // Unconfigured provider dir remains denied
      expect(isProviderReadWritePath(otherFile, policy)).toBe(false);
      expect(checkPathAccess(otherFile, 'read', policy).allowed).toBe(false);
      expect(checkPathAccess(otherFile, 'write', policy).allowed).toBe(false);

      // Poisoned hard-denied entries, read-only grants & symlink escapes remain strictly denied
      expect(checkPathAccess(readOnlyFile, 'write', policy).allowed).toBe(false);
      expect(checkPathAccess(readOnlyFile, 'read', policy).allowed).toBe(true);
      expect(checkPathAccess(userAgentsSkill, 'write', policy).allowed).toBe(false);
      expect(
        checkPathAccess(path.join(os.homedir(), '.ssh', 'id_rsa'), 'read', policy).allowed,
      ).toBe(false);
      expect(
        checkPathAccess(path.join(baseBotPolicy.appInternalRoot, 'daemon.token'), 'read', policy)
          .allowed,
      ).toBe(false);
      expect(
        checkPathAccess(
          path.join(baseBotPolicy.otherBotPrivateDirs[0]!, 'secret.txt'),
          'read',
          policy,
        ).allowed,
      ).toBe(false);
      expect(checkPathAccess(sshEscape, 'read', policy).allowed).toBe(false);
      expect(checkPathAccess(dbEscape, 'read', policy).allowed).toBe(false);

      // Seatbelt profile emits allow for providerDir BEFORE hard denies, denies both read & write on ~/.ssh, and never emits allow for poisoned ~/.ssh
      const profile = buildSeatbeltProfile(policy);
      const realProvider = fs.realpathSync(providerDir);
      const realInternal = fs.realpathSync(baseBotPolicy.appInternalRoot);
      const realSsh = path.resolve(os.homedir(), '.ssh');
      const allowProviderIdx = profile.indexOf(
        `(allow file-read* file-write* (subpath "${realProvider}"))`,
      );
      const denyInternalIdx = profile.indexOf(
        `(deny file-read* file-write* (subpath "${realInternal}"))`,
      );
      const denySshIdx = profile.indexOf(`(deny file-read* (subpath "${realSsh}"))`);
      expect(allowProviderIdx).toBeGreaterThan(-1);
      expect(allowProviderIdx).toBeLessThan(denyInternalIdx);
      expect(allowProviderIdx).toBeLessThan(denySshIdx);
      expect(profile).toContain(`(deny file-write* (subpath "${realSsh}"))`);
      expect(profile).not.toContain(`(allow file-read* file-write* (subpath "${realSsh}"))`);
    }

    // Tilde path resolution works for ~/.gemini when configured
    const tildePolicy = buildCodeSessionIsolationPolicy({
      workspaceRoot: baseBotPolicy.workspaceRoot,
      appInternalRoot: baseBotPolicy.appInternalRoot,
      writableWorktreePaths: [managedWritable],
      readOnlyWorktreePaths: [],
      providerReadWritePaths: ['~/.gemini'],
    });
    expect(
      checkPathAccess('~/.gemini/antigravity-cli/brain/test.md', 'write', tildePolicy).allowed,
    ).toBe(true);
    expect(
      checkPathAccess('~/.gemini/antigravity-cli/brain/test.md', 'read', tildePolicy).allowed,
    ).toBe(true);
    expect(checkPathAccess('~/.ssh/id_rsa', 'read', tildePolicy).allowed).toBe(false);

    // Guarded write + read works inside providerDir
    await writeGuardedTextFile({
      targetPath: brainFile,
      baseDir: managedWritable,
      content: 'provider-state-ok\n',
      policy: codePolicy,
    });
    const readBack = await readGuardedTextFile({
      targetPath: brainFile,
      baseDir: managedWritable,
      policy: codePolicy,
    });
    expect(readBack.content).toBe('provider-state-ok\n');

    // Live macOS Seatbelt enforcement for provider dir writes + hard denies
    if (process.platform === 'darwin') {
      const isolator = new MacOsSeatbeltIsolator();
      const realProviderFile = path.join(fs.realpathSync(providerDir), 'seatbelt-rw.txt');
      const okProbe = isolator.wrapSpawn(
        '/bin/sh',
        ['-c', `printf 'seatbelt-ok' > "${realProviderFile}" && cat "${realProviderFile}"`],
        codePolicy,
      );
      try {
        expect(execFileSync(okProbe.command, okProbe.args, { encoding: 'utf8' })).toBe(
          'seatbelt-ok',
        );
      } finally {
        okProbe.cleanup?.();
      }

      const denySshProbe = isolator.wrapSpawn(
        '/bin/ls',
        [path.join(os.homedir(), '.ssh')],
        codePolicy,
      );
      try {
        expect(() =>
          execFileSync(denySshProbe.command, denySshProbe.args, { stdio: 'pipe' }),
        ).toThrow();
      } finally {
        denySshProbe.cleanup?.();
      }
    }
  });

  it('rejects dangerous sandbox roots and guarantees hard denies beat poisoned writableWorktreePaths in checkPathAccess and Seatbelt (BLOCKER-1)', () => {
    const { root, policy: baseBotPolicy } = makeTempWorkspace();
    const home = os.homedir();
    const siblingRepo = path.join(root, 'legit-repo');
    const managedWorktree = path.join(
      baseBotPolicy.appInternalRoot,
      'worktrees',
      'proj_1',
      'feat-safe',
    );
    fs.mkdirSync(siblingRepo, { recursive: true });
    fs.mkdirSync(managedWorktree, { recursive: true });
    const tokenPath = path.join(baseBotPolicy.appInternalRoot, 'daemon.token');
    fs.writeFileSync(tokenPath, 'super-secret-daemon-token\n', 'utf8');

    const roots = getHardDeniedHostRoots({
      appInternalRoot: baseBotPolicy.appInternalRoot,
      workspaceRoot: baseBotPolicy.workspaceRoot,
    });
    expect(roots.subpaths).toContain(path.join(home, '.ssh'));
    expect(roots.subpaths).toContain(path.join(home, '.aws'));
    expect(roots.subpaths).toContain(path.join(home, '.gnupg'));
    expect(roots.subpaths).toContain(path.join(home, '.kube'));
    expect(roots.subpaths).toContain(path.join(home, '.docker'));
    expect(roots.subpaths).toContain(path.join(home, 'Library', 'Keychains'));
    expect(roots.subpaths).toContain(path.join(home, '.singularity'));
    expect(roots.subpaths).toContain(baseBotPolicy.appInternalRoot);
    expect(roots.subpaths).toContain(baseBotPolicy.workspaceRoot);

    const safetyOpts = {
      appInternalRoot: baseBotPolicy.appInternalRoot,
      workspaceRoot: baseBotPolicy.workspaceRoot,
    };

    // Legitimate sibling directory is safe
    expect(isDangerousSandboxRoot(siblingRepo, safetyOpts)).toBe(false);
    expect(checkSandboxRootSafety(siblingRepo, safetyOpts).safe).toBe(true);

    // Managed worktrees are rejected as arbitrary caller cwds, allowed only with allowManagedAppInternalSubdirs
    expect(isDangerousSandboxRoot(managedWorktree, safetyOpts)).toBe(true);
    expect(
      isDangerousSandboxRoot(managedWorktree, {
        ...safetyOpts,
        allowManagedAppInternalSubdirs: true,
      }),
    ).toBe(false);

    // Dangerous roots: /, ~, home ancestor, appInternalRoot, workspaceRoot, their ancestors, and sensitive host dirs
    const dangerousCandidates = [
      '/',
      '~',
      home,
      path.dirname(home),
      root, // ancestor of both workspaceRoot and appInternalRoot
      path.join(home, '.singularity'),
      path.join(home, '.singularity', 'sub'),
      baseBotPolicy.appInternalRoot,
      path.join(baseBotPolicy.appInternalRoot, 'sub'),
      baseBotPolicy.workspaceRoot,
      path.join(baseBotPolicy.workspaceRoot, 'bots'),
      path.join(baseBotPolicy.workspaceRoot, 'shared'),
      path.join(home, '.ssh'),
      path.join(home, '.ssh', 'keys'),
      path.join(home, '.aws'),
      path.join(home, '.gnupg'),
      path.join(home, '.kube'),
      path.join(home, '.docker'),
      path.join(home, 'Library'),
      path.join(home, 'Library', 'Keychains'),
      '/etc',
      '/etc/passwd',
    ];
    for (const candidate of dangerousCandidates) {
      expect(isDangerousSandboxRoot(candidate, safetyOpts), candidate).toBe(true);
    }

    // Even if misconfigured directly into writableWorktreePaths / readOnlyWorktreePaths,
    // checkPathAccess and Seatbelt MUST deny hard-denied targets!
    const poisonedCodePolicy = buildCodeSessionIsolationPolicy({
      workspaceRoot: baseBotPolicy.workspaceRoot,
      appInternalRoot: baseBotPolicy.appInternalRoot,
      writableWorktreePaths: [
        siblingRepo,
        '/',
        home,
        baseBotPolicy.appInternalRoot,
        baseBotPolicy.workspaceRoot,
        path.join(baseBotPolicy.workspaceRoot, 'bots'),
        path.join(home, '.ssh'),
        path.join(home, '.docker'),
      ],
      readOnlyWorktreePaths: [path.join(home, '.aws')],
    });

    // Legitimate repo still works
    expect(
      checkPathAccess(path.join(siblingRepo, 'index.ts'), 'write', poisonedCodePolicy).allowed,
    ).toBe(true);

    // Hard-denied paths ALWAYS fail BEFORE inWritable/inReadOnly
    const hardDeniedTargets = [
      path.join(home, '.ssh', 'id_rsa'),
      path.join(home, '.docker', 'config.json'),
      path.join(home, '.aws', 'credentials'),
      tokenPath,
      path.join(baseBotPolicy.botHomeDir, 'notes.md'),
      path.join(baseBotPolicy.otherBotPrivateDirs[0]!, 'secret.txt'),
      '/etc/passwd',
    ];
    for (const target of hardDeniedTargets) {
      expect(checkPathAccess(target, 'read', poisonedCodePolicy).allowed, `read ${target}`).toBe(
        false,
      );
      expect(checkPathAccess(target, 'write', poisonedCodePolicy).allowed, `write ${target}`).toBe(
        false,
      );
    }

    // Seatbelt profile MUST NOT emit allow rules for poisoned roots
    const profile = buildSeatbeltProfile(poisonedCodePolicy);
    expect(profile).not.toContain('(allow file-read* file-write* (subpath "/"))');
    expect(profile).not.toContain(
      `(allow file-read* file-write* (subpath "${fs.realpathSync(home)}"))`,
    );
    expect(profile).not.toContain(
      `(allow file-read* file-write* (subpath "${fs.realpathSync(baseBotPolicy.appInternalRoot)}"))`,
    );
    expect(profile).not.toContain(
      `(allow file-read* file-write* (subpath "${path.resolve(home, '.ssh')}"))`,
    );
    expect(profile).not.toContain(
      `(allow file-read* file-write* (subpath "${path.resolve(home, '.docker')}"))`,
    );

    if (process.platform === 'darwin') {
      const isolator = new MacOsSeatbeltIsolator();
      const realToken = fs.realpathSync(tokenPath);
      const tokenProbe = isolator.wrapSpawn('/bin/cat', [realToken], poisonedCodePolicy);
      try {
        expect(() =>
          execFileSync(tokenProbe.command, tokenProbe.args, { stdio: 'pipe' }),
        ).toThrow();
      } finally {
        tokenProbe.cleanup?.();
      }

      if (fs.existsSync(path.join(home, '.ssh'))) {
        const sshProbe = isolator.wrapSpawn(
          '/bin/ls',
          [path.join(home, '.ssh')],
          poisonedCodePolicy,
        );
        try {
          expect(() => execFileSync(sshProbe.command, sshProbe.args, { stdio: 'pipe' })).toThrow();
        } finally {
          sshProbe.cleanup?.();
        }
      }
    }
  });

  function lastSubpathRuleIndex(profile: string, action: 'allow' | 'deny', target: string): number {
    const escaped = target.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const patterns =
      action === 'allow'
        ? [
            `(allow file-read* (subpath "${escaped}"))`,
            `(allow file-write* (subpath "${escaped}"))`,
            `(allow file-read* file-write* (subpath "${escaped}"))`,
          ]
        : [
            `(deny file-read* (subpath "${escaped}"))`,
            `(deny file-write* (subpath "${escaped}"))`,
            `(deny file-read* file-write* (subpath "${escaped}"))`,
          ];
    return Math.max(...patterns.map((pattern) => profile.lastIndexOf(pattern)));
  }

  function expectLastMatchDeny(profile: string, target: string): void {
    const lastAllow = lastSubpathRuleIndex(profile, 'allow', target);
    const lastDeny = lastSubpathRuleIndex(profile, 'deny', target);
    expect(lastDeny, `deny ${target}`).toBeGreaterThan(-1);
    expect(lastDeny, `last-match deny ${target}`).toBeGreaterThan(lastAllow);
  }

  it('Bot Seatbelt profiles re-deny sensitive trees after runtime and extraReadWritePath reallows', () => {
    const { policy } = makeTempWorkspace();
    const sshDir = path.resolve(os.homedir(), '.ssh');
    const documentsDir = path.resolve(os.homedir(), 'Documents');
    const poisonedBotPolicy: IsolationPolicy = {
      ...policy,
      extraReadWritePaths: [...policy.extraReadWritePaths, sshDir, documentsDir],
      sandboxRuntimeWritePaths: [sshDir, documentsDir],
    };

    const profile = buildSeatbeltProfile(poisonedBotPolicy);
    const lastRuntimeAllow = Math.max(
      profile.lastIndexOf(`(allow file-read* (subpath "${sshDir}"))`),
      profile.lastIndexOf(`(allow file-write* (subpath "${sshDir}"))`),
      profile.lastIndexOf(`(allow file-read* file-write* (subpath "${sshDir}"))`),
    );
    expect(lastRuntimeAllow).toBeGreaterThan(-1);
    expectLastMatchDeny(profile, sshDir);
    expectLastMatchDeny(profile, documentsDir);
    expectLastMatchDeny(profile, path.resolve(os.homedir(), '.aws'));
    expect(
      profile.lastIndexOf(`(deny file-read* file-write* (subpath "${sshDir}"))`),
    ).toBeGreaterThan(
      profile.lastIndexOf(
        `(allow file-read* file-write* (subpath "${path.resolve(os.homedir(), 'Library', 'Keychains')}"))`,
      ),
    );
  });

  it('Agent Seatbelt profiles keep sensitive trees denied after git, compaction, and Keychain allows', () => {
    const { root, policy: botPolicy } = makeTempWorkspace();
    const managedWritable = path.join(
      botPolicy.appInternalRoot,
      'worktrees',
      'proj_1',
      'feat-last',
    );
    fs.mkdirSync(managedWritable, { recursive: true });
    const sshDir = path.resolve(os.homedir(), '.ssh');
    const previousGrokHome = process.env.GROK_HOME;
    process.env.GROK_HOME = sshDir;

    try {
      const codePolicy = buildCodeSessionIsolationPolicy({
        workspaceRoot: botPolicy.workspaceRoot,
        appInternalRoot: botPolicy.appInternalRoot,
        writableWorktreePaths: [managedWritable],
        readOnlyWorktreePaths: [],
        gitMetadataWritePaths: [sshDir, botPolicy.appInternalRoot],
        sandboxRuntimeWritePaths: [sshDir],
      });

      const profile = buildSeatbeltProfile(codePolicy);
      const realWritable = fs.realpathSync(managedWritable);
      const keychainAllow = `(allow file-read* file-write* (subpath "${path.resolve(os.homedir(), 'Library', 'Keychains')}"))`;
      const sshProjects = path.join(sshDir, 'agent-host', 'projects');

      expect(profile).toContain(`(allow file-read* file-write* (subpath "${realWritable}"))`);
      expect(profile).toContain(keychainAllow);
      expect(profile).not.toContain(`(allow file-read* file-write* (subpath "${sshDir}"))`);
      expect(profile).not.toContain(
        `(allow file-read* file-write* (subpath "${fs.realpathSync(botPolicy.appInternalRoot)}"))`,
      );
      expect(profile).not.toContain(sshProjects);
      expectLastMatchDeny(profile, sshDir);
      expectLastMatchDeny(profile, path.resolve(os.homedir(), '.gnupg'));
      expect(
        profile.lastIndexOf(`(deny file-read* file-write* (subpath "${sshDir}"))`),
      ).toBeGreaterThan(profile.lastIndexOf(keychainAllow));
      expect(
        profile.lastIndexOf(
          `(deny file-read* file-write* (subpath "${fs.realpathSync(botPolicy.appInternalRoot)}"))`,
        ),
      ).toBeGreaterThan(profile.lastIndexOf(keychainAllow));
      expect(
        profile.lastIndexOf(`(allow file-read* file-write* (subpath "${realWritable}"))`),
      ).toBeGreaterThan(
        profile.lastIndexOf(
          `(deny file-read* file-write* (subpath "${fs.realpathSync(botPolicy.appInternalRoot)}"))`,
        ),
      );

      const gitPointerWorktree = path.join(root, 'poisoned-git-worktree');
      fs.mkdirSync(gitPointerWorktree, { recursive: true });
      fs.writeFileSync(path.join(gitPointerWorktree, '.git'), `gitdir: ${sshDir}\n`, 'utf8');
      const pointerPolicy = buildCodeSessionIsolationPolicy({
        workspaceRoot: botPolicy.workspaceRoot,
        appInternalRoot: botPolicy.appInternalRoot,
        writableWorktreePaths: [gitPointerWorktree],
        readOnlyWorktreePaths: [],
        gitMetadataWritePaths: [sshDir],
      });
      const pointerProfile = buildSeatbeltProfile(pointerPolicy);
      expect(pointerProfile).not.toContain(`(allow file-read* file-write* (subpath "${sshDir}"))`);
      expectLastMatchDeny(pointerProfile, sshDir);
    } finally {
      if (previousGrokHome === undefined) {
        delete process.env.GROK_HOME;
      } else {
        process.env.GROK_HOME = previousGrokHome;
      }
    }
  });
});

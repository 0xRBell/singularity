import { describe, expect, it } from 'vitest';
import { promptContentToText, type PromptContentBlock } from '../session.js';
import { buildSeatbeltProfile, checkPathAccess, type IsolationPolicy } from '../isolator.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('Attachment ACP delivery and isolation', () => {
  it('extracts text from multimodal prompt blocks', () => {
    const blocks: PromptContentBlock[] = [
      { type: 'text', text: 'See attached' },
      { type: 'resource_link', uri: 'file:///tmp/shot.png', name: 'shot.png' },
      { type: 'image', mimeType: 'image/png', data: 'aaaa' },
    ];
    expect(promptContentToText(blocks)).toBe('See attached');
  });

  it('grants read-only access to member conversation dirs and denies others', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'singularity-att-iso-'));
    const workspaceRoot = path.join(root, 'workspace');
    const memberDir = path.join(workspaceRoot, 'conversations', 'conv_member');
    const otherDir = path.join(workspaceRoot, 'conversations', 'conv_other');
    fs.mkdirSync(path.join(memberDir, 'attachments', 'att_1'), { recursive: true });
    fs.mkdirSync(path.join(otherDir, 'attachments', 'att_2'), { recursive: true });
    const memberFile = path.join(memberDir, 'attachments', 'att_1', 'shot.png');
    const otherFile = path.join(otherDir, 'attachments', 'att_2', 'secret.png');
    fs.writeFileSync(memberFile, 'png');
    fs.writeFileSync(otherFile, 'png');

    const policy: IsolationPolicy = {
      workspaceRoot,
      appInternalRoot: path.join(root, '.singularity'),
      botHomeDir: path.join(workspaceRoot, 'bots', 'alpha'),
      botPrivateDir: path.join(workspaceRoot, 'bots', 'alpha', 'private'),
      otherBotHomes: [],
      otherBotPrivateDirs: [],
      sharedDir: path.join(workspaceRoot, 'shared'),
      extraReadWritePaths: [],
      conversationReadPaths: [memberDir],
    };
    fs.mkdirSync(policy.botPrivateDir, { recursive: true });
    fs.mkdirSync(policy.sharedDir, { recursive: true });
    fs.mkdirSync(policy.appInternalRoot, { recursive: true });

    expect(checkPathAccess(memberFile, 'read', policy).allowed).toBe(true);
    expect(checkPathAccess(memberFile, 'write', policy).allowed).toBe(false);
    expect(checkPathAccess(otherFile, 'read', policy).allowed).toBe(false);

    const profile = buildSeatbeltProfile(policy);
    expect(profile).toContain('conversations');
    expect(profile).toContain(memberDir);

    fs.rmSync(root, { recursive: true, force: true });
  });
});

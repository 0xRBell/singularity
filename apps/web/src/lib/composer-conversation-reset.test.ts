import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));

function readSource(relPath: string): string {
  return fs.readFileSync(path.join(LIB_DIR, relPath), 'utf8');
}

describe('composer draft reset on conversation switch', () => {
  it('clears ConversationView composer text and attachments when the conversation changes', () => {
    const source = readSource('./components/chat/ConversationView.svelte');
    expect(source).toContain("composerText = ''");
    expect(source).toContain('revokeComposerAttachmentPreviews(attachmentChips)');
    expect(source).toContain('attachmentChips = []');
    expect(source).toContain('conversation?.id !== targetConversationId');
  });

  it('clears Agent canvas composer text when switching sessions', () => {
    const source = readSource('./components/code/CodeSessionCanvas.svelte');
    expect(source).toContain("composerText = ''");
    expect(source).toContain('session.id !== lastSessionId');
  });

  it('clears Composer value when resetKey changes', () => {
    const source = readSource('./components/chat/Composer.svelte');
    const resetBlock = source.slice(source.indexOf('const key = resetKey;'));
    expect(resetBlock).toContain("value = ''");
    expect(resetBlock).toContain('cursorPos = 0');
  });

  it('does not render a Thread whose parent is not the selected conversation', () => {
    const source = readSource('./components/workbench/RightInspector.svelte');
    expect(source).toContain('thread.parentConversationId === selectedConversation?.id');
  });
});

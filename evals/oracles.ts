import type { MessageBlock } from '../packages/contracts/src/index.ts';
import {
  CHANNEL_REPLY,
  CODE_ANSWER,
  FACT_TOKEN,
  WRITE_TOKEN,
  type OracleMessage,
} from './types.ts';

export function countToolCalls(blocks: MessageBlock[] | undefined): number {
  if (!blocks) return 0;
  return blocks.filter((block) => block.kind === 'tool_call').length;
}

export function pickProviderMessage(messages: OracleMessage[]): OracleMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (!message) continue;
    if (message.authorKind === 'provider') return message;
    if (message.actorKind === 'bot') return message;
  }
  return undefined;
}

export function oracleDirectChatWrite(input: {
  fileContents: string | null;
  providerMessage: OracleMessage | undefined;
}): boolean {
  if (input.fileContents === null) return false;
  if (input.fileContents.trim() !== WRITE_TOKEN) return false;
  return input.providerMessage?.status === 'completed';
}

export function oracleDirectChatRead(input: {
  providerMessage: OracleMessage | undefined;
}): boolean {
  const message = input.providerMessage;
  if (!message || message.status !== 'completed') return false;
  return message.contentMd.includes(FACT_TOKEN);
}

export function oracleChannelMention(input: { messages: OracleMessage[] }): boolean {
  return input.messages.some((message) => {
    const fromBot = message.actorKind === 'bot' || message.authorKind === 'provider';
    return fromBot && message.status === 'completed' && message.contentMd.includes(CHANNEL_REPLY);
  });
}

export function oracleCodeSessionEdit(input: {
  fileContents: string | null;
  providerMessage: OracleMessage | undefined;
}): boolean {
  if (input.fileContents === null) return false;
  if (input.fileContents.trim() !== CODE_ANSWER) return false;
  return input.providerMessage?.status === 'completed';
}

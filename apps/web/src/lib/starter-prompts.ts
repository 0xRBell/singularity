export type StarterPromptIcon = 'sparkles' | 'folder' | 'users' | 'terminal';

export interface StarterPrompt {
  id: string;
  icon: StarterPromptIcon;
  label: string;
  prompt: string;
}

export interface StarterPromptSkill {
  name: string;
  description?: string;
}

export interface StarterPromptBot {
  name: string;
  slug: string;
}

export interface BuildStarterPromptsInput {
  isChannel: boolean;
  bot?: StarterPromptBot | null;
  channelTitle?: string | null;
  memberBots?: StarterPromptBot[];
  skills?: StarterPromptSkill[];
}

export function buildStarterPrompts(input: BuildStarterPromptsInput): StarterPrompt[] {
  const { isChannel, bot, channelTitle, memberBots = [], skills = [] } = input;

  if (isChannel) {
    const firstBot = memberBots[0];
    if (!firstBot) {
      return [];
    }
    const titleLabel = channelTitle ? `#${channelTitle}` : 'this Channel';
    const prompts: StarterPrompt[] = [
      {
        id: 'channel-roles',
        icon: 'users',
        label: `Introduce everyone's role in ${titleLabel}`,
        prompt: `@all briefly introduce your role and how you can help in ${titleLabel}.`,
      },
      {
        id: 'channel-workspace',
        icon: 'folder',
        label: 'Review shared/ files and suggest next steps',
        prompt: `@${firstBot.slug} inspect shared/ in our Workspace and summarize what needs attention next.`,
      },
      {
        id: 'channel-plan',
        icon: 'sparkles',
        label: 'Draft a collaborative plan together',
        prompt: `@all let's align on a quick plan for our next milestone and capture notes in shared/.`,
      },
    ];
    return prompts;
  }

  if (!bot) {
    return [];
  }

  const prompts: StarterPrompt[] = [];
  const topSkill = skills[0];
  if (topSkill) {
    prompts.push({
      id: `skill-${topSkill.name}`,
      icon: 'terminal',
      label: topSkill.description?.trim()
        ? `Run /${topSkill.name} — ${topSkill.description.trim()}`
        : `Run /${topSkill.name}`,
      prompt: `/${topSkill.name} `,
    });
  } else {
    prompts.push({
      id: 'bot-capabilities',
      icon: 'sparkles',
      label: `Explore what ${bot.name} can help with`,
      prompt:
        'Summarize what you can help me with in this Workspace and any Skills or tools you have available.',
    });
  }

  prompts.push(
    {
      id: 'bot-workspace',
      icon: 'folder',
      label: 'Inspect our Workspace files in shared/',
      prompt: 'Inspect the files in shared/ and give me a crisp summary of what is there.',
    },
    {
      id: 'bot-plan',
      icon: 'terminal',
      label: 'Break down a task into concrete steps',
      prompt:
        'Help me break down my next goal into clear, actionable steps before we execute anything.',
    },
  );

  return prompts.slice(0, 3);
}

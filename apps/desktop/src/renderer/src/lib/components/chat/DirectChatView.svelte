<script lang="ts">
  import type { Bot, Conversation } from '@singularity/contracts';
  import ConversationView from './ConversationView.svelte';

  interface Props {
    bot: Bot;
    conversation: Conversation | null;
  }

  let { bot, conversation }: Props = $props();
</script>

<ConversationView {bot} {conversation} />

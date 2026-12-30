export type ModelBrandId =
  | 'claude'
  | 'gemini'
  | 'openai'
  | 'grok'
  | 'deepseek'
  | 'meta'
  | 'mistral'
  | 'qwen'
  | 'kimi'
  | 'glm'
  | 'minimax'
  | 'antigravity'
  | 'opencode'
  | 'generic';

export interface ModelBrandResolutionInput {
  modelId?: string | null;
  modelName?: string | null;
  driverId?: string | null;
  profileName?: string | null;
}

const OPENAI_O_SERIES_RE = /(?:^|[\s/_-])o[134](?:$|[\s/_-]|mini|pro|preview)/i;

function matchBrandFromModelText(text: string): ModelBrandId | null {
  const lower = text.trim().toLowerCase();
  if (!lower || lower === 'auto' || lower === 'default') return null;

  if (/\b(claude|anthropic|sonnet|opus|haiku)\b/.test(lower) || lower.includes('claude')) {
    return 'claude';
  }
  if (
    /\b(gemini|gemma|palm|imagen)\b/.test(lower) ||
    lower.includes('gemini') ||
    lower.includes('google/')
  ) {
    return 'gemini';
  }
  if (
    /\b(gpt|codex|chatgpt|openai)\b/.test(lower) ||
    lower.includes('gpt-') ||
    lower.includes('openai/') ||
    OPENAI_O_SERIES_RE.test(lower)
  ) {
    return 'openai';
  }
  if (/\b(grok|xai)\b/.test(lower) || lower.includes('grok') || lower.includes('x-ai/')) {
    return 'grok';
  }
  if (/\bdeepseek\b/.test(lower) || lower.includes('deepseek')) {
    return 'deepseek';
  }
  if (/\b(llama|meta)\b/.test(lower) || lower.includes('llama') || lower.includes('meta-llama')) {
    return 'meta';
  }
  if (
    /\b(mistral|mixtral|codestral|devstral|ministral|pixtral)\b/.test(lower) ||
    lower.includes('mistral')
  ) {
    return 'mistral';
  }
  if (/\b(qwen|qwq)\b/.test(lower) || lower.includes('qwen')) {
    return 'qwen';
  }
  if (/\b(kimi|moonshot)\b/.test(lower) || lower.includes('kimi') || lower.includes('moonshot')) {
    return 'kimi';
  }
  if (/\b(glm|zhipu|chatglm)\b/.test(lower) || lower.includes('glm-')) {
    return 'glm';
  }
  if (/\bminimax\b/.test(lower) || lower.includes('minimax')) {
    return 'minimax';
  }
  if (/\bantigravity\b/.test(lower)) {
    return 'antigravity';
  }
  return null;
}

function matchBrandFromDriver(
  driverId?: string | null,
  profileName?: string | null,
): ModelBrandId | null {
  const d = (driverId ?? '').trim().toLowerCase();
  if (d === 'claude-acp' || d.includes('claude')) return 'claude';
  if (d === 'codex-acp' || d.includes('codex') || d.includes('openai')) return 'openai';
  if (d === 'grok' || d.includes('xai')) return 'grok';
  if (d === 'agy' || d.includes('antigravity')) return 'antigravity';
  if (d === 'opencode') return 'opencode';

  const p = (profileName ?? '').trim().toLowerCase();
  if (p) {
    const fromProfile = matchBrandFromModelText(p);
    if (fromProfile) return fromProfile;
    if (p.includes('opencode')) return 'opencode';
  }
  return null;
}

/**
 * Resolves the best visual icon brand for a model option or provider profile.
 * Prioritizes the model's own family (so Claude/Gemini/GPT models served through
 * multi-model providers like Antigravity or OpenCode each get their own brand icon),
 * then falls back to the Provider Profile's Driver.
 */
export function resolveModelBrand(input: ModelBrandResolutionInput): ModelBrandId {
  const combinedModel = [input.modelId, input.modelName].filter(Boolean).join(' ');
  const fromModel = matchBrandFromModelText(combinedModel);
  if (fromModel) return fromModel;

  const fromDriver = matchBrandFromDriver(input.driverId, input.profileName);
  if (fromDriver) return fromDriver;

  return 'generic';
}

export const MODEL_BRAND_LABELS: Record<ModelBrandId, string> = {
  claude: 'Claude',
  gemini: 'Gemini',
  openai: 'OpenAI',
  grok: 'Grok',
  deepseek: 'DeepSeek',
  meta: 'Meta Llama',
  mistral: 'Mistral',
  qwen: 'Qwen',
  kimi: 'Kimi',
  glm: 'GLM',
  minimax: 'MiniMax',
  antigravity: 'Antigravity',
  opencode: 'OpenCode',
  generic: 'Model',
};

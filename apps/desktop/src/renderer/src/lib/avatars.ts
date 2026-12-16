import {
  HORIZON_AVATAR_VARIANTS,
  MAX_IMAGE_AVATAR_DATA_URL_LENGTH,
  type AvatarGenerationStyle,
  type Bot,
  type BotAvatar,
  type HorizonAvatarVariant,
} from '@singularity/contracts';

export type SingularityGlyphShape =
  | 'orb'
  | 'squircle'
  | 'dome'
  | 'hex'
  | 'diamond'
  | 'octagon'
  | 'star'
  | 'capsule';

export interface HorizonVariantDefinition {
  id: HorizonAvatarVariant;
  name: string;
  tagline: string;
  shape: SingularityGlyphShape;
  fill: string;
  eye: string;
  orbit: string;
  /** Optional adaptive light-mode surface override (used for Pearl so it stays crisp on white) */
  adaptiveNeutral?: boolean;
}

export const HORIZON_VARIANT_LIST: readonly HorizonVariantDefinition[] = [
  {
    id: 'classic',
    name: 'Pearl',
    tagline: 'Minimalist orb · adaptive neutral',
    shape: 'orb',
    fill: '#F2F4F8',
    eye: '#12141B',
    orbit: '#3B6CFF',
    adaptiveNeutral: true,
  },
  {
    id: 'cobalt',
    name: 'Cobalt',
    tagline: 'Architectural squircle · electric cobalt',
    shape: 'squircle',
    fill: '#3B6CFF',
    eye: '#0B1024',
    orbit: '#93B4FF',
  },
  {
    id: 'sage',
    name: 'Mint',
    tagline: 'Horizon arch dome · fresh mint',
    shape: 'dome',
    fill: '#22D3A6',
    eye: '#082019',
    orbit: '#8CF4D8',
  },
  {
    id: 'ember',
    name: 'Ember',
    tagline: 'Precision hex · vivid coral',
    shape: 'hex',
    fill: '#FF6B42',
    eye: '#260D06',
    orbit: '#FFB099',
  },
  {
    id: 'nebula',
    name: 'Violet',
    tagline: 'Cushion diamond · luminous violet',
    shape: 'diamond',
    fill: '#8E7BFF',
    eye: '#171130',
    orbit: '#CBC2FF',
  },
  {
    id: 'midnight',
    name: 'Emerald',
    tagline: 'Chamfered octagon · crisp emerald',
    shape: 'octagon',
    fill: '#23C972',
    eye: '#072214',
    orbit: '#86F0B6',
  },
  {
    id: 'solar',
    name: 'Solar',
    tagline: 'Orbital cushion · warm amber',
    shape: 'star',
    fill: '#F7B538',
    eye: '#261A04',
    orbit: '#FDE09B',
  },
  {
    id: 'rose',
    name: 'Blossom',
    tagline: 'Vertical capsule · punchy rose',
    shape: 'capsule',
    fill: '#F65A8A',
    eye: '#280A14',
    orbit: '#FCA6C0',
  },
] as const;

export const HORIZON_VARIANT_MAP: Record<HorizonAvatarVariant, HorizonVariantDefinition> =
  Object.fromEntries(HORIZON_VARIANT_LIST.map((v) => [v.id, v])) as Record<
    HorizonAvatarVariant,
    HorizonVariantDefinition
  >;

const SAFE_IMAGE_DATA_URL_RE =
  /^data:image\/(?:png|jpeg|jpg|webp|gif|svg\+xml);base64,[A-Za-z0-9+/=]+$/;

const LEGACY_VALUE_TO_VARIANT: Record<string, HorizonAvatarVariant> = {
  '🤖': 'classic',
  bot: 'classic',
  '🛠️': 'cobalt',
  hammer: 'cobalt',
  wrench: 'cobalt',
  code: 'cobalt',
  '🔬': 'sage',
  search: 'sage',
  '✍️': 'ember',
  pen: 'ember',
  '🧠': 'nebula',
  brain: 'nebula',
  '🛡️': 'midnight',
  shield: 'midnight',
  '🧭': 'solar',
  compass: 'solar',
  '⚡': 'rose',
  zap: 'rose',
};

function hashString(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function isHorizonVariantId(value: string): value is HorizonAvatarVariant {
  return (HORIZON_AVATAR_VARIANTS as readonly string[]).includes(value);
}

export function isSafeImageAvatarUrl(value: string | null | undefined): value is string {
  if (!value || value.length > MAX_IMAGE_AVATAR_DATA_URL_LENGTH) return false;
  return SAFE_IMAGE_DATA_URL_RE.test(value);
}

export function resolveHorizonVariantId(
  avatar?: BotAvatar | null,
  seed?: string,
): HorizonAvatarVariant {
  if (avatar?.kind === 'horizon' && isHorizonVariantId(avatar.value)) {
    return avatar.value;
  }
  if (avatar && (avatar.kind === 'emoji' || avatar.kind === 'icon')) {
    const mapped = LEGACY_VALUE_TO_VARIANT[avatar.value.trim()];
    if (mapped) return mapped;
  }
  if (seed && seed.trim().length > 0) {
    const idx = hashString(seed.trim()) % HORIZON_AVATAR_VARIANTS.length;
    return HORIZON_AVATAR_VARIANTS[idx] ?? 'classic';
  }
  return 'classic';
}

export function pickDefaultHorizonVariant(
  existingBots: readonly Pick<Bot, 'avatar' | 'id'>[],
): HorizonAvatarVariant {
  const used = new Set<HorizonAvatarVariant>();
  for (const bot of existingBots) {
    if (bot.avatar.kind !== 'image') {
      used.add(resolveHorizonVariantId(bot.avatar, bot.id));
    }
  }
  for (const variant of HORIZON_AVATAR_VARIANTS) {
    if (!used.has(variant)) return variant;
  }
  return (
    HORIZON_AVATAR_VARIANTS[existingBots.length % HORIZON_AVATAR_VARIANTS.length] ?? 'classic'
  );
}

export function getHorizonVariant(id: HorizonAvatarVariant): HorizonVariantDefinition {
  return HORIZON_VARIANT_MAP[id] ?? HORIZON_VARIANT_MAP.classic;
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Could not decode image file'));
    img.src = src;
  });
}

function readBlobAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new Error('Failed to read image file'));
    };
    reader.onerror = () => reject(new Error('Failed to read image file'));
    reader.readAsDataURL(blob);
  });
}

/**
 * Center-crops and scales any image File or data URL to a crisp square 256×256 WebP/PNG data URL
 * suitable for storing cleanly in a Bot's avatar record.
 */
export async function normalizeImageToAvatarDataUrl(
  source: Blob | string,
  targetSize = 256,
): Promise<string> {
  const rawUrl = typeof source === 'string' ? source : await readBlobAsDataUrl(source);

  if (
    typeof source === 'string' &&
    rawUrl.startsWith('data:image/svg+xml;base64,') &&
    rawUrl.length <= MAX_IMAGE_AVATAR_DATA_URL_LENGTH
  ) {
    return rawUrl;
  }

  const img = await loadImageElement(rawUrl);
  const w = img.naturalWidth || img.width;
  const h = img.naturalHeight || img.height;
  if (!w || !h) {
    throw new Error('Image has invalid dimensions');
  }

  const side = Math.min(w, h);
  const sx = Math.max(0, (w - side) / 2);
  const sy = Math.max(0, (h - side) / 2);

  const canvas = document.createElement('canvas');
  canvas.width = targetSize;
  canvas.height = targetSize;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Canvas 2D context is unavailable');
  }

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.clearRect(0, 0, targetSize, targetSize);
  ctx.drawImage(img, sx, sy, side, side, 0, 0, targetSize, targetSize);

  const webp = canvas.toDataURL('image/webp', 0.88);
  const result = webp.startsWith('data:image/webp;base64,')
    ? webp
    : canvas.toDataURL('image/png');

  if (!isSafeImageAvatarUrl(result)) {
    throw new Error('Processed avatar image exceeds size limit');
  }
  return result;
}

/**
 * Lightweight client-side fallback procedural avatar if an older daemon does not expose
 * POST /api/v1/bots/generate-avatar yet.
 */
export function buildLocalFallbackAvatarDataUrl(
  prompt: string,
  style: AvatarGenerationStyle,
  botName?: string,
): string {
  const seed = hashString(`${prompt}|${style}|${botName ?? ''}|${Date.now()}`);
  const variant = HORIZON_VARIANT_LIST[seed % HORIZON_VARIANT_LIST.length]!;
  const initial = (botName?.trim() || prompt.trim() || 'S')
    .slice(0, 1)
    .toUpperCase()
    .replace(/[<>&"']/g, '');

  const svg =
    style === 'minimalist'
      ? `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256">
  <rect width="256" height="256" rx="128" fill="#14161D"/>
  <circle cx="128" cy="128" r="78" fill="none" stroke="${variant.fill}" stroke-width="12"/>
  <circle cx="196" cy="60" r="16" fill="${variant.fill}"/>
  <text x="128" y="148" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, Inter, sans-serif" font-size="72" font-weight="600" fill="#F3F5F9">${initial}</text>
</svg>`
      : `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256">
  <rect width="256" height="256" rx="128" fill="#11131A"/>
  <rect x="44" y="44" width="168" height="168" rx="64" fill="${variant.fill}"/>
  <rect x="86" y="104" width="28" height="36" rx="12" fill="${variant.eye}"/>
  <rect x="142" y="104" width="28" height="36" rx="12" fill="${variant.eye}"/>
  <circle cx="206" cy="50" r="18" fill="${variant.orbit}"/>
</svg>`;

  const bytes = new TextEncoder().encode(svg);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return `data:image/svg+xml;base64,${btoa(binary)}`;
}

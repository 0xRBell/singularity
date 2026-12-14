import {
  HORIZON_AVATAR_VARIANTS,
  MAX_IMAGE_AVATAR_DATA_URL_LENGTH,
  type AvatarGenerationStyle,
  type Bot,
  type BotAvatar,
  type HorizonAvatarVariant,
} from '@singularity/contracts';

export type HorizonAccessory =
  | 'none'
  | 'antenna'
  | 'sensors'
  | 'headset'
  | 'twin_antennae'
  | 'visor_band'
  | 'crest'
  | 'tuft';

export interface HorizonVariantDefinition {
  id: HorizonAvatarVariant;
  name: string;
  tagline: string;
  body: string;
  bodyShade: string;
  plate: string;
  visor: string;
  temple: string;
  eye: string;
  eyeHighlight: string;
  stroke: string;
  seam: string;
  accessory: HorizonAccessory;
  accessoryColor: string;
}

export const HORIZON_VARIANT_LIST: readonly HorizonVariantDefinition[] = [
  {
    id: 'classic',
    name: 'Horizon',
    tagline: 'Original pearl & amber',
    body: '#F7F8FA',
    bodyShade: '#DDE3EC',
    plate: '#B0BAC7',
    visor: '#262C36',
    temple: '#5C6675',
    eye: '#F6A623',
    eyeHighlight: '#FDE09B',
    stroke: '#262B35',
    seam: '#8E98A8',
    accessory: 'none',
    accessoryColor: '#F6A623',
  },
  {
    id: 'cobalt',
    name: 'Cobalt',
    tagline: 'Titanium & sky antenna',
    body: '#EFF4FE',
    bodyShade: '#D3E0F9',
    plate: '#6370E8',
    visor: '#1E2538',
    temple: '#4D5C82',
    eye: '#38BDF8',
    eyeHighlight: '#BAE6FD',
    stroke: '#21283B',
    seam: '#7E90B8',
    accessory: 'antenna',
    accessoryColor: '#38BDF8',
  },
  {
    id: 'sage',
    name: 'Sage',
    tagline: 'Mint ceramic & sensors',
    body: '#EEF8F4',
    bodyShade: '#CFEADF',
    plate: '#369A7B',
    visor: '#1C2C29',
    temple: '#496D65',
    eye: '#34D399',
    eyeHighlight: '#A7F3D0',
    stroke: '#1F2E2B',
    seam: '#72A396',
    accessory: 'sensors',
    accessoryColor: '#34D399',
  },
  {
    id: 'ember',
    name: 'Ember',
    tagline: 'Warm cream & headset',
    body: '#FDF5EE',
    bodyShade: '#F0DDD0',
    plate: '#DA6E50',
    visor: '#2E2325',
    temple: '#6E5558',
    eye: '#FB923C',
    eyeHighlight: '#FED7AA',
    stroke: '#2E2224',
    seam: '#B59287',
    accessory: 'headset',
    accessoryColor: '#DA6E50',
  },
  {
    id: 'nebula',
    name: 'Nebula',
    tagline: 'Lilac & twin antennae',
    body: '#F4F2FC',
    bodyShade: '#DDD8F6',
    plate: '#7D6DF0',
    visor: '#242038',
    temple: '#5C5482',
    eye: '#A78BFA',
    eyeHighlight: '#DDD6FE',
    stroke: '#252138',
    seam: '#948BB8',
    accessory: 'twin_antennae',
    accessoryColor: '#A78BFA',
  },
  {
    id: 'midnight',
    name: 'Midnight',
    tagline: 'Obsidian & glacier cyan',
    body: '#3C4454',
    bodyShade: '#2D3442',
    plate: '#7F8CA1',
    visor: '#151922',
    temple: '#556075',
    eye: '#67E8F9',
    eyeHighlight: '#CFFAFE',
    stroke: '#707D94',
    seam: '#6A768C',
    accessory: 'visor_band',
    accessoryColor: '#67E8F9',
  },
  {
    id: 'solar',
    name: 'Solar',
    tagline: 'Ivory & gold crest',
    body: '#FCF8EC',
    bodyShade: '#EFE5C8',
    plate: '#D69E33',
    visor: '#2C271F',
    temple: '#6D6250',
    eye: '#FBBF24',
    eyeHighlight: '#FEF08A',
    stroke: '#2C261E',
    seam: '#B4A27D',
    accessory: 'crest',
    accessoryColor: '#D69E33',
  },
  {
    id: 'rose',
    name: 'Blossom',
    tagline: 'Porcelain & rose fin',
    body: '#FCF2F5',
    bodyShade: '#F0D7E0',
    plate: '#CE6D8B',
    visor: '#2D2028',
    temple: '#6E5061',
    eye: '#FB7185',
    eyeHighlight: '#FECDD3',
    stroke: '#2D2027',
    seam: '#B48899',
    accessory: 'tuft',
    accessoryColor: '#CE6D8B',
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

export function pickDefaultHorizonVariant(existingBots: readonly Pick<Bot, 'avatar' | 'id'>[]): HorizonAvatarVariant {
  const used = new Set<HorizonAvatarVariant>();
  for (const bot of existingBots) {
    if (bot.avatar.kind !== 'image') {
      used.add(resolveHorizonVariantId(bot.avatar, bot.id));
    }
  }
  for (const variant of HORIZON_AVATAR_VARIANTS) {
    if (!used.has(variant)) return variant;
  }
  return HORIZON_AVATAR_VARIANTS[existingBots.length % HORIZON_AVATAR_VARIANTS.length] ?? 'classic';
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

  // Keep already-sanitized compact generated SVG data URLs crisp as vector when passed as string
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
  const initial = (botName?.trim() || prompt.trim() || 'H')
    .slice(0, 1)
    .toUpperCase()
    .replace(/[<>&"']/g, '');

  const svg =
    style === 'minimalist'
      ? `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256">
  <rect width="256" height="256" rx="56" fill="${variant.visor}"/>
  <circle cx="128" cy="128" r="76" fill="none" stroke="${variant.eye}" stroke-width="10"/>
  <text x="128" y="148" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, Inter, sans-serif" font-size="72" font-weight="700" fill="${variant.body}">${initial}</text>
</svg>`
      : `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256">
  <rect width="256" height="256" rx="56" fill="${variant.visor}"/>
  <circle cx="128" cy="128" r="92" fill="${variant.plate}" opacity="0.22"/>
  <path d="M58 128 C58 76 86 50 128 50 C170 50 198 76 198 128 C198 184 176 212 128 212 C80 212 58 184 58 128 Z" fill="${variant.body}" stroke="${variant.stroke}" stroke-width="5"/>
  <rect x="66" y="88" width="124" height="68" rx="32" fill="${variant.visor}" stroke="${variant.stroke}" stroke-width="5"/>
  <rect x="94" y="112" width="16" height="24" rx="8" fill="${variant.eye}"/>
  <rect x="146" y="112" width="16" height="24" rx="8" fill="${variant.eye}"/>
  <path d="M114 136 Q128 146 142 136" fill="none" stroke="${variant.eye}" stroke-width="5" stroke-linecap="round"/>
</svg>`;

  const bytes = new TextEncoder().encode(svg);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return `data:image/svg+xml;base64,${btoa(binary)}`;
}

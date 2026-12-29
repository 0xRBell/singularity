import {
  HORIZON_AVATAR_VARIANTS,
  MAX_IMAGE_AVATAR_DATA_URL_LENGTH,
  type AvatarGenerationStyle,
  type Bot,
  type BotAvatar,
  type HorizonAvatarVariant,
} from '@singularity/contracts';

export interface HorizonVariantDefinition {
  id: HorizonAvatarVariant;
  name: string;
  tagline: string;
  fill: string;
  eye: string;
  /** Adaptive neutral flips cleanly between Dark and Light modes */
  adaptiveNeutral?: boolean;
}

export const HORIZON_VARIANT_LIST: readonly HorizonVariantDefinition[] = [
  {
    id: 'classic',
    name: 'Pearl',
    tagline: 'Adaptive neutral',
    fill: '#E8ECF4',
    eye: '#11131A',
    adaptiveNeutral: true,
  },
  {
    id: 'cobalt',
    name: 'Cobalt',
    tagline: 'Signature cobalt blue',
    fill: '#5686FF',
    eye: '#0B1020',
  },
  {
    id: 'sage',
    name: 'Mint',
    tagline: 'Clean mint teal',
    fill: '#34D3A8',
    eye: '#0A1C17',
  },
  {
    id: 'ember',
    name: 'Coral',
    tagline: 'Warm matte coral',
    fill: '#FF7857',
    eye: '#210D08',
  },
  {
    id: 'nebula',
    name: 'Violet',
    tagline: 'Soft periwinkle violet',
    fill: '#9E88FF',
    eye: '#140F26',
  },
  {
    id: 'midnight',
    name: 'Emerald',
    tagline: 'Crisp emerald green',
    fill: '#36CE7E',
    eye: '#091E12',
  },
  {
    id: 'solar',
    name: 'Amber',
    tagline: 'Warm golden amber',
    fill: '#F5B83D',
    eye: '#221705',
  },
  {
    id: 'rose',
    name: 'Rose',
    tagline: 'Clean coral rose',
    fill: '#FA6B94',
    eye: '#240A13',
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

export const MASCOT_SHAPES = [
  { id: 'classic', name: 'Classic' },
  { id: 'cube', name: 'Cube' },
  { id: 'antenna', name: 'Antenna' },
  { id: 'catear', name: 'Cat Ears' },
  { id: 'headphones', name: 'Headphones' },
  { id: 'pill', name: 'Pill' },
  { id: 'hex', name: 'Hex' },
  { id: 'halo', name: 'Halo' },
] as const;

export type MascotShape = (typeof MASCOT_SHAPES)[number]['id'];

export const MASCOT_EXPRESSIONS = [
  { id: 'happy', name: 'Happy' },
  { id: 'focused', name: 'Focused' },
  { id: 'upbeat', name: 'Upbeat' },
  { id: 'curious', name: 'Curious' },
  { id: 'wink', name: 'Wink' },
  { id: 'chill', name: 'Chill' },
  { id: 'starry', name: 'Starry' },
  { id: 'thinking', name: 'Thinking' },
] as const;

export type MascotExpression = (typeof MASCOT_EXPRESSIONS)[number]['id'];

export const MASCOT_COLORS = [
  { id: 'pearl', name: 'Pearl', variantId: 'classic' },
  { id: 'cobalt', name: 'Cobalt', variantId: 'cobalt' },
  { id: 'mint', name: 'Mint', variantId: 'sage' },
  { id: 'coral', name: 'Coral', variantId: 'ember' },
  { id: 'violet', name: 'Violet', variantId: 'nebula' },
  { id: 'emerald', name: 'Emerald', variantId: 'midnight' },
  { id: 'amber', name: 'Amber', variantId: 'solar' },
  { id: 'rose', name: 'Rose', variantId: 'rose' },
] as const satisfies ReadonlyArray<{
  id: string;
  name: string;
  variantId: HorizonAvatarVariant;
}>;

export type MascotColor = (typeof MASCOT_COLORS)[number]['id'];

export interface HorizonLook {
  shape: MascotShape;
  expression: MascotExpression;
  color: MascotColor;
  variantId: HorizonAvatarVariant;
}

/** Body used when an older avatar stored only a face and a color. */
const EXPRESSION_SHAPE: Record<MascotExpression, MascotShape> = {
  happy: 'classic',
  focused: 'cube',
  upbeat: 'antenna',
  curious: 'catear',
  wink: 'headphones',
  chill: 'pill',
  starry: 'halo',
  thinking: 'hex',
};

const VARIANT_TO_COLOR = Object.fromEntries(
  MASCOT_COLORS.map((color) => [color.variantId, color.id]),
) as Record<HorizonAvatarVariant, MascotColor>;

const COLOR_TO_VARIANT = Object.fromEntries(
  MASCOT_COLORS.map((color) => [color.id, color.variantId]),
) as Record<MascotColor, HorizonAvatarVariant>;

const SHAPE_IDS = new Set<string>(MASCOT_SHAPES.map((item) => item.id));
const EXPRESSION_IDS = new Set<string>(MASCOT_EXPRESSIONS.map((item) => item.id));
const COLOR_IDS = new Set<string>(MASCOT_COLORS.map((item) => item.id));

export function isHorizonVariantId(value: string): value is HorizonAvatarVariant {
  return (HORIZON_AVATAR_VARIANTS as readonly string[]).includes(value);
}

export function isMascotShape(value: string): value is MascotShape {
  return SHAPE_IDS.has(value);
}

export function isMascotExpression(value: string): value is MascotExpression {
  return EXPRESSION_IDS.has(value);
}

export function isMascotColor(value: string): value is MascotColor {
  return COLOR_IDS.has(value);
}

export function encodeHorizonSelection(
  shape: MascotShape,
  expression: MascotExpression,
  color: MascotColor,
): string {
  return `${shape}:${expression}:${color}`;
}

export function getMascotShape(id: MascotShape): (typeof MASCOT_SHAPES)[number] {
  return MASCOT_SHAPES.find((item) => item.id === id) ?? MASCOT_SHAPES[0];
}

export function getMascotExpression(id: MascotExpression): (typeof MASCOT_EXPRESSIONS)[number] {
  return MASCOT_EXPRESSIONS.find((item) => item.id === id) ?? MASCOT_EXPRESSIONS[0];
}

export function getMascotColor(id: MascotColor): (typeof MASCOT_COLORS)[number] & {
  fill: string;
} {
  const color = MASCOT_COLORS.find((item) => item.id === id) ?? MASCOT_COLORS[0];
  return { ...color, fill: getHorizonVariant(color.variantId).fill };
}

function parseHorizonValue(
  value: string,
): Pick<HorizonLook, 'shape' | 'expression' | 'color'> | null {
  const parts = value.split(':');
  if (parts.length === 3) {
    const [shape, expression, color] = parts;
    if (
      shape &&
      expression &&
      color &&
      isMascotShape(shape) &&
      isMascotExpression(expression) &&
      isMascotColor(color)
    ) {
      return { shape, expression, color };
    }
  }
  if (parts.length === 2) {
    const [expression, color] = parts;
    if (expression && color && isMascotExpression(expression) && isMascotColor(color)) {
      return { shape: EXPRESSION_SHAPE[expression], expression, color };
    }
  }
  if (isHorizonVariantId(value)) {
    return { shape: 'classic', expression: 'happy', color: VARIANT_TO_COLOR[value] };
  }
  return null;
}

export function resolveHorizonLook(avatar?: BotAvatar | null, seed?: string): HorizonLook {
  if (avatar?.kind === 'horizon') {
    const parsed = parseHorizonValue(avatar.value);
    if (parsed) {
      return {
        ...parsed,
        variantId: COLOR_TO_VARIANT[parsed.color],
      };
    }
  }
  const variantId = resolveHorizonVariantId(avatar, seed);
  return {
    shape: 'classic',
    expression: 'happy',
    color: VARIANT_TO_COLOR[variantId],
    variantId,
  };
}

export function isSafeImageAvatarUrl(value: string | null | undefined): value is string {
  if (!value || value.length > MAX_IMAGE_AVATAR_DATA_URL_LENGTH) return false;
  return SAFE_IMAGE_DATA_URL_RE.test(value);
}

export function resolveHorizonVariantId(
  avatar?: BotAvatar | null,
  seed?: string,
): HorizonAvatarVariant {
  if (avatar?.kind === 'horizon') {
    const parsed = parseHorizonValue(avatar.value);
    if (parsed) return COLOR_TO_VARIANT[parsed.color];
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
  <rect width="256" height="256" rx="76" fill="${variant.fill}"/>
  <text x="128" y="152" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, Inter, sans-serif" font-size="96" font-weight="600" fill="${variant.eye}">${initial}</text>
</svg>`
      : `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256">
  <rect width="256" height="256" rx="76" fill="${variant.fill}"/>
  <circle cx="96" cy="128" r="17" fill="${variant.eye}"/>
  <circle cx="160" cy="128" r="17" fill="${variant.eye}"/>
</svg>`;

  const bytes = new TextEncoder().encode(svg);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return `data:image/svg+xml;base64,${btoa(binary)}`;
}

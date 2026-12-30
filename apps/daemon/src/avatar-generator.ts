import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createExecutionIsolator,
  type ExecutionIsolator,
  type IsolationPolicy,
  type PermissionRequest,
} from '@singularity/acp';
import type {
  AvatarGenerationStyle,
  GenerateBotAvatarInput,
  GenerateBotAvatarResponse,
  ProviderProfile,
} from '@singularity/contracts';
import type { SecretStore } from '@singularity/plugins';
import type { StorageProvider } from '@singularity/storage';
import type { ProviderRuntimeAdapter } from './routes/providers.js';

export interface AvatarGeneratorOptions {
  storage: StorageProvider;
  runtime?: ProviderRuntimeAdapter;
  isolator?: ExecutionIsolator;
  appInternalRoot?: string;
  fetchImpl?: typeof fetch;
  getSecretStore?: (workspaceId: string) => SecretStore;
  resolveProfileEnv?: (
    workspaceId: string,
    profile: ProviderProfile,
  ) => Promise<Record<string, string>>;
  acpTimeoutMs?: number;
  apiTimeoutMs?: number;
}

const MAX_SVG_BYTES = 120_000;
const MAX_RASTER_BYTES = 4_000_000;

export function detectRasterMime(buf: Buffer): string | null {
  if (buf.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  // WebP: RIFF....WEBP
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return 'image/webp';
  }
  // GIF: GIF87a or GIF89a
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
    return 'image/gif';
  }
  return null;
}

/**
 * Extracts and strictly sanitizes an SVG document from arbitrary model output.
 * Strips scripting, foreignObject, embedded objects, event handlers, and external references.
 */
export function sanitizeGeneratedSvg(raw: string): string | null {
  if (!raw || raw.length > MAX_SVG_BYTES * 2) return null;
  const start = raw.search(/<svg\b/i);
  if (start === -1) return null;
  const endMatch = raw.slice(start).match(/<\/svg>/i);
  if (!endMatch || endMatch.index === undefined) return null;

  let svg = raw.slice(start, start + endMatch.index + endMatch[0].length).trim();
  if (svg.length > MAX_SVG_BYTES) return null;

  // Strip dangerous paired tags completely
  const dangerousPaired = [
    'script',
    'foreignObject',
    'iframe',
    'object',
    'embed',
    'applet',
    'audio',
    'video',
    'link',
    'meta',
    'base',
  ];
  for (const tag of dangerousPaired) {
    const pairedRe = new RegExp(`<${tag}\\b[\\s\\S]*?<\\/${tag}>`, 'gi');
    const selfRe = new RegExp(`<${tag}\\b[^>]*\\/?>`, 'gi');
    svg = svg.replace(pairedRe, '').replace(selfRe, '');
  }

  // Reject or strip style blocks with external imports/urls/expressions
  svg = svg.replace(/<style\b[^>]*>([\s\S]*?)<\/style>/gi, (_full, inner: string) => {
    const cleaned = inner
      .replace(/@import\b[^;]*;?/gi, '')
      .replace(/url\s*\(\s*['"]?(?!#)[^)]*\)/gi, 'none')
      .replace(/expression\s*\([^)]*\)/gi, 'none');
    return `<style>${cleaned}</style>`;
  });

  // Strip inline event handlers (onclick, onload, onerror, etc.)
  svg = svg.replace(/\s+on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');

  // Strip external or unsafe href / xlink:href / src attributes (allow only local #id refs)
  svg = svg.replace(
    /\s+(?:xlink:)?(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi,
    (full, dq: string | undefined, sq: string | undefined) => {
      const val = (dq ?? sq ?? '').trim();
      if (val.startsWith('#') && /^#[A-Za-z0-9_-]+$/.test(val)) {
        return full;
      }
      return '';
    },
  );

  // Strip unsafe url(...) in presentation attributes / inline styles (allow only url(#id))
  svg = svg.replace(/url\s*\(\s*['"]?(?!#[A-Za-z0-9_-]+\s*['"]?\))[^)]*\)/gi, 'none');
  svg = svg.replace(/javascript\s*:/gi, '');

  // Ensure xmlns and viewBox are set on the root <svg> element
  svg = svg.replace(/^<svg\b([^>]*)>/i, (_full, attrs: string) => {
    let nextAttrs = attrs;
    if (!/\bxmlns\s*=/i.test(nextAttrs)) {
      nextAttrs += ' xmlns="http://www.w3.org/2000/svg"';
    }
    if (!/\bviewBox\s*=/i.test(nextAttrs)) {
      nextAttrs += ' viewBox="0 0 256 256"';
    }
    return `<svg${nextAttrs}>`;
  });

  if (!/^<svg\b[\s\S]*<\/svg>$/i.test(svg)) return null;
  if (svg.length < 40 || svg.length > MAX_SVG_BYTES) return null;
  return svg;
}

function svgToDataUrl(svg: string): string {
  return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
}

function hashSeed(input: string): number {
  const digest = crypto.createHash('sha256').update(input).digest();
  return digest.readUInt32BE(0);
}

interface Palette {
  bg1: string;
  bg2: string;
  shell: string;
  shellShade: string;
  plate: string;
  visor: string;
  eye: string;
  accent: string;
  stroke: string;
}

const PALETTES: Record<string, Palette> = {
  amber: {
    bg1: '#232734',
    bg2: '#171A24',
    shell: '#F7F8FA',
    shellShade: '#DCE2EB',
    plate: '#D49B35',
    visor: '#242936',
    eye: '#F7A826',
    accent: '#F59E0B',
    stroke: '#252A34',
  },
  cobalt: {
    bg1: '#1E253A',
    bg2: '#141929',
    shell: '#F2F5FC',
    shellShade: '#D7E0F4',
    plate: '#5E6AD2',
    visor: '#1E2436',
    eye: '#38BDF8',
    accent: '#6366F1',
    stroke: '#22283A',
  },
  emerald: {
    bg1: '#1A2D2B',
    bg2: '#121F1E',
    shell: '#EFF8F4',
    shellShade: '#D2EAE0',
    plate: '#2E9B7B',
    visor: '#1C2B28',
    eye: '#34D399',
    accent: '#10B981',
    stroke: '#1F2D2A',
  },
  coral: {
    bg1: '#312326',
    bg2: '#1F1618',
    shell: '#FDF5EE',
    shellShade: '#EFDFD2',
    plate: '#D96B4F',
    visor: '#2D2224',
    eye: '#FB923C',
    accent: '#F97316',
    stroke: '#2D2325',
  },
  violet: {
    bg1: '#262138',
    bg2: '#191627',
    shell: '#F5F3FD',
    shellShade: '#DFDAF6',
    plate: '#7C6AF0',
    visor: '#231E34',
    eye: '#A78BFA',
    accent: '#8B5CF6',
    stroke: '#262238',
  },
  obsidian: {
    bg1: '#1D222C',
    bg2: '#12151C',
    shell: '#3B4252',
    shellShade: '#2C3240',
    plate: '#7F8B9F',
    visor: '#141821',
    eye: '#67E8F9',
    accent: '#38BDF8',
    stroke: '#647086',
  },
  rose: {
    bg1: '#302029',
    bg2: '#1E141A',
    shell: '#FCF2F5',
    shellShade: '#EFD8E0',
    plate: '#CE6B88',
    visor: '#2B1F26',
    eye: '#FB7185',
    accent: '#EC4899',
    stroke: '#2E2228',
  },
};

function pickPaletteFromPrompt(prompt: string, seed: number): Palette {
  const lower = prompt.toLowerCase();
  if (/\b(green|emerald|sage|forest|mint|leaf|nature|teal)\b/.test(lower)) return PALETTES.emerald!;
  if (/\b(blue|cobalt|ocean|sky|cyan|indigo|navy|tech|code)\b/.test(lower)) return PALETTES.cobalt!;
  if (/\b(orange|coral|fire|ember|sunset|fox|warm|red|terracotta)\b/.test(lower))
    return PALETTES.coral!;
  if (/\b(purple|violet|lavender|nebula|cosmic|space|galaxy|magic)\b/.test(lower))
    return PALETTES.violet!;
  if (/\b(black|dark|midnight|obsidian|stealth|shadow|security|cyber)\b/.test(lower))
    return PALETTES.obsidian!;
  if (/\b(pink|rose|blossom|cherry|peach|magenta)\b/.test(lower)) return PALETTES.rose!;
  if (/\b(gold|amber|yellow|sun|solar|brass|honey|owl)\b/.test(lower)) return PALETTES.amber!;

  const list = Object.values(PALETTES);
  return list[seed % list.length]!;
}

/**
 * Generates a crisp, self-contained local procedural SVG avatar tailored to the prompt & style.
 */
export function generateProceduralAvatarSvg(
  prompt: string,
  style: AvatarGenerationStyle,
  botName?: string,
  nonce = crypto.randomBytes(4).toString('hex'),
): string {
  const seed = hashSeed(`${prompt}|${style}|${botName ?? ''}|${nonce}`);
  const palette = pickPaletteFromPrompt(prompt, seed);
  const variant = (seed >>> 3) % 4;
  const motif = (seed >>> 6) % 4;
  const lower = prompt.toLowerCase();

  if (style === 'mascot') {
    const hasAntenna = motif === 0 || /\b(antenna|signal|radio|bot|robot)\b/.test(lower);
    const hasHeadphones =
      motif === 1 || /\b(music|audio|headset|headphone|voice|support)\b/.test(lower);
    const hasGlasses =
      motif === 2 || /\b(glasses|owl|research|read|book|scientist|analyst)\b/.test(lower);
    const hasCrown = motif === 3 || /\b(crown|lead|chief|architect|star|king|queen)\b/.test(lower);

    const accessory = hasHeadphones
      ? `<path d="M56 116 C56 64 200 64 200 116" fill="none" stroke="${palette.plate}" stroke-width="10" stroke-linecap="round"/>
         <rect x="40" y="102" width="18" height="40" rx="9" fill="${palette.plate}" stroke="${palette.stroke}" stroke-width="4"/>
         <rect x="198" y="102" width="18" height="40" rx="9" fill="${palette.plate}" stroke="${palette.stroke}" stroke-width="4"/>`
      : hasCrown
        ? `<path d="M98 54 L106 34 L128 46 L150 34 L158 54 Z" fill="${palette.plate}" stroke="${palette.stroke}" stroke-width="4" stroke-linejoin="round"/>`
        : hasAntenna
          ? `<line x1="128" y1="52" x2="128" y2="28" stroke="${palette.stroke}" stroke-width="5" stroke-linecap="round"/>
             <circle cx="128" cy="24" r="9" fill="${palette.eye}" stroke="${palette.stroke}" stroke-width="4"/>`
          : `<line x1="106" y1="56" x2="96" y2="34" stroke="${palette.stroke}" stroke-width="4.5" stroke-linecap="round"/>
             <circle cx="94" cy="30" r="6" fill="${palette.eye}" stroke="${palette.stroke}" stroke-width="3.5"/>
             <line x1="150" y1="56" x2="160" y2="34" stroke="${palette.stroke}" stroke-width="4.5" stroke-linecap="round"/>
             <circle cx="162" cy="30" r="6" fill="${palette.eye}" stroke="${palette.stroke}" stroke-width="3.5"/>`;

    const glassesOverlay = hasGlasses
      ? `<circle cx="101" cy="126" r="20" fill="none" stroke="${palette.plate}" stroke-width="4.5"/>
         <circle cx="155" cy="126" r="20" fill="none" stroke="${palette.plate}" stroke-width="4.5"/>
         <line x1="121" y1="126" x2="135" y2="126" stroke="${palette.plate}" stroke-width="4.5"/>`
      : '';

    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${palette.bg1}"/>
      <stop offset="100%" stop-color="${palette.bg2}"/>
    </linearGradient>
  </defs>
  <rect width="256" height="256" rx="56" fill="url(#bg)"/>
  <circle cx="128" cy="134" r="96" fill="${palette.accent}" opacity="0.12"/>
  ${accessory}
  <ellipse cx="52" cy="166" rx="14" ry="26" transform="rotate(14 52 166)" fill="${palette.shell}" stroke="${palette.stroke}" stroke-width="5"/>
  <ellipse cx="204" cy="166" rx="14" ry="26" transform="rotate(-14 204 166)" fill="${palette.shell}" stroke="${palette.stroke}" stroke-width="5"/>
  <rect x="78" y="206" width="32" height="22" rx="11" fill="${palette.shellShade}" stroke="${palette.stroke}" stroke-width="5"/>
  <rect x="146" y="206" width="32" height="22" rx="11" fill="${palette.shellShade}" stroke="${palette.stroke}" stroke-width="5"/>
  <path d="M58 128 C58 74 86 48 128 48 C170 48 198 74 198 128 C198 186 176 216 128 216 C80 216 58 186 58 128 Z" fill="${palette.shell}" stroke="${palette.stroke}" stroke-width="5.5"/>
  <path d="M62 174 C67 202 88 214 102 214 L92 184 Z" fill="${palette.plate}" stroke="${palette.stroke}" stroke-width="4"/>
  <path d="M194 174 C189 202 168 214 154 214 L164 184 Z" fill="${palette.plate}" stroke="${palette.stroke}" stroke-width="4"/>
  <rect x="64" y="88" width="128" height="72" rx="34" fill="${palette.visor}" stroke="${palette.stroke}" stroke-width="5"/>
  <rect x="93" y="114" width="16" height="26" rx="8" fill="${palette.eye}"/>
  <rect x="147" y="114" width="16" height="26" rx="8" fill="${palette.eye}"/>
  <path d="M114 138 Q128 148 142 138" fill="none" stroke="${palette.eye}" stroke-width="5" stroke-linecap="round"/>
  <path d="M170 99 L172 105 L178 107 L172 109 L170 115 L168 109 L162 107 L168 105 Z" fill="${palette.eye}"/>
  ${glassesOverlay}
</svg>`;
  }

  if (style === 'minimalist') {
    const initial = (botName?.trim() || prompt.trim() || 'S').slice(0, 1).toUpperCase();
    const shapeMarkup =
      variant === 0
        ? `<circle cx="128" cy="128" r="76" fill="none" stroke="${palette.accent}" stroke-width="10"/>
           <circle cx="128" cy="128" r="54" fill="${palette.plate}" opacity="0.22"/>`
        : variant === 1
          ? `<rect x="54" y="54" width="148" height="148" rx="38" fill="none" stroke="${palette.accent}" stroke-width="10"/>
             <rect x="78" y="78" width="100" height="100" rx="24" fill="${palette.plate}" opacity="0.22"/>`
          : variant === 2
            ? `<polygon points="128,44 202,86 202,170 128,212 54,170 54,86" fill="${palette.plate}" opacity="0.2" stroke="${palette.accent}" stroke-width="9" stroke-linejoin="round"/>`
            : `<path d="M52 154 Q128 74 204 154" fill="none" stroke="${palette.accent}" stroke-width="12" stroke-linecap="round"/>
               <circle cx="128" cy="108" r="24" fill="${palette.eye}"/>`;

    const centerLetter =
      variant === 3
        ? ''
        : `<text x="128" y="147" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, Inter, sans-serif" font-size="68" font-weight="700" fill="${palette.shell}">${initial.replace(/[<>&"']/g, '')}</text>`;

    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256">
  <rect width="256" height="256" rx="56" fill="${palette.bg2}"/>
  <rect x="14" y="14" width="228" height="228" rx="44" fill="${palette.bg1}"/>
  ${shapeMarkup}
  ${centerLetter}
</svg>`;
  }

  if (style === 'photorealistic') {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256">
  <defs>
    <radialGradient id="studio" cx="38%" cy="30%" r="74%">
      <stop offset="0%" stop-color="${palette.accent}" stop-opacity="0.45"/>
      <stop offset="55%" stop-color="${palette.bg1}"/>
      <stop offset="100%" stop-color="${palette.bg2}"/>
    </radialGradient>
    <radialGradient id="sphere" cx="35%" cy="28%" r="68%">
      <stop offset="0%" stop-color="${palette.shell}"/>
      <stop offset="52%" stop-color="${palette.plate}"/>
      <stop offset="100%" stop-color="${palette.bg2}"/>
    </radialGradient>
  </defs>
  <rect width="256" height="256" rx="56" fill="url(#studio)"/>
  <ellipse cx="128" cy="212" rx="64" ry="12" fill="#000000" opacity="0.35"/>
  <circle cx="128" cy="122" r="72" fill="url(#sphere)"/>
  <ellipse cx="104" cy="92" rx="22" ry="14" transform="rotate(-24 104 92)" fill="#FFFFFF" opacity="0.36"/>
  <path d="M72 134 C86 154 170 154 184 134" fill="none" stroke="${palette.eye}" stroke-width="8" stroke-linecap="round" opacity="0.9"/>
  <circle cx="102" cy="116" r="7" fill="${palette.visor}"/>
  <circle cx="154" cy="116" r="7" fill="${palette.visor}"/>
</svg>`;
  }

  // Default: 'illustrated' scenic geometric emblem
  const starY = 66 + variant * 8;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256">
  <defs>
    <linearGradient id="sky" x1="0" y1="0" x2="0.4" y2="1">
      <stop offset="0%" stop-color="${palette.bg1}"/>
      <stop offset="100%" stop-color="${palette.bg2}"/>
    </linearGradient>
    <linearGradient id="sun" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${palette.eye}"/>
      <stop offset="100%" stop-color="${palette.plate}"/>
    </linearGradient>
  </defs>
  <rect width="256" height="256" rx="56" fill="url(#sky)"/>
  <circle cx="128" cy="116" r="46" fill="url(#sun)"/>
  <circle cx="72" cy="${starY}" r="4.5" fill="${palette.shell}" opacity="0.85"/>
  <circle cx="188" cy="${starY + 12}" r="3.5" fill="${palette.shell}" opacity="0.7"/>
  <path d="M174 52 L177 60 L185 63 L177 66 L174 74 L171 66 L163 63 L171 60 Z" fill="${palette.eye}"/>
  <path d="M18 188 L88 124 L142 174 L182 136 L238 188 L238 238 L18 238 Z" fill="${palette.plate}" opacity="0.85"/>
  <path d="M18 206 L106 154 L168 192 L238 164 L238 238 L18 238 Z" fill="${palette.visor}" opacity="0.92"/>
  <rect x="16" y="16" width="224" height="224" rx="44" fill="none" stroke="${palette.shell}" stroke-opacity="0.16" stroke-width="3"/>
</svg>`;
}

function buildImagePrompt(input: GenerateBotAvatarInput): string {
  const styleDirective: Record<AvatarGenerationStyle, string> = {
    illustrated: 'clean modern editorial digital illustration, crisp silhouette, subtle shading',
    mascot:
      'friendly charming robot mascot character icon inspired by sleek rounded minimalist robotics, expressive visor face',
    minimalist:
      'refined minimalist geometric avatar icon, clean lines, high readability at small sizes',
    photorealistic:
      'clean studio-lit 3D render portrait icon, balanced neutral backdrop, crisp detail',
  };
  const nameHint = input.botName ? ` for an AI teammate named "${input.botName}"` : '';
  return `Square profile avatar${nameHint}. Subject: ${input.prompt}. Style: ${styleDirective[input.style]}. Centered composition, no text, no watermark, readable at 24px and 128px.`;
}

async function resolveSecret(
  workspaceId: string,
  names: string[],
  getSecretStore?: (workspaceId: string) => SecretStore,
): Promise<string | null> {
  const store = getSecretStore?.(workspaceId);
  if (store) {
    for (const name of names) {
      try {
        const val = await store.get(name);
        if (val && val.trim().length > 0) return val.trim();
      } catch {
        // Ignore secret read failure and continue
      }
    }
  }
  for (const name of names) {
    const envVal = process.env[name]?.trim();
    if (envVal) return envVal;
  }
  return null;
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function tryOpenAiImageApi(
  apiKey: string,
  prompt: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<GenerateBotAvatarResponse | null> {
  const models: Array<{ body: Record<string, unknown>; mime: string }> = [
    {
      body: {
        model: 'gpt-image-1',
        prompt,
        size: '1024x1024',
        output_format: 'webp',
        output_compression: 85,
      },
      mime: 'image/webp',
    },
    {
      body: {
        model: 'dall-e-3',
        prompt,
        size: '1024x1024',
        response_format: 'b64_json',
      },
      mime: 'image/png',
    },
  ];

  for (const attempt of models) {
    try {
      const res = await fetchWithTimeout(
        fetchImpl,
        'https://api.openai.com/v1/images/generations',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(attempt.body),
        },
        timeoutMs,
      );
      if (!res.ok) continue;
      const json = (await res.json()) as { data?: Array<{ b64_json?: string }> };
      const b64 = json?.data?.[0]?.b64_json?.trim();
      if (!b64) continue;
      const buf = Buffer.from(b64, 'base64');
      const mime = detectRasterMime(buf) ?? attempt.mime;
      return {
        avatar: { kind: 'image', value: `data:${mime};base64,${b64}` },
        engine: 'OpenAI Images',
      };
    } catch {
      // Fall through to next model/provider
    }
  }
  return null;
}

async function tryGeminiImageApi(
  apiKey: string,
  prompt: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<GenerateBotAvatarResponse | null> {
  // 1) Try Imagen 3 predict endpoint
  try {
    const res = await fetchWithTimeout(
      fetchImpl,
      'https://generativelanguage.googleapis.com/v1beta/models/imagen-3.0-generate-002:predict',
      {
        method: 'POST',
        headers: {
          'x-goog-api-key': apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          instances: [{ prompt }],
          parameters: { sampleCount: 1, aspectRatio: '1:1' },
        }),
      },
      timeoutMs,
    );
    if (res.ok) {
      const json = (await res.json()) as {
        predictions?: Array<{ bytesBase64Encoded?: string; mimeType?: string }>;
      };
      const pred = json?.predictions?.[0];
      if (pred?.bytesBase64Encoded) {
        const buf = Buffer.from(pred.bytesBase64Encoded, 'base64');
        const mime = detectRasterMime(buf) ?? pred.mimeType ?? 'image/png';
        return {
          avatar: { kind: 'image', value: `data:${mime};base64,${pred.bytesBase64Encoded}` },
          engine: 'Google Imagen',
        };
      }
    }
  } catch {
    // Try Gemini image endpoint below
  }

  // 2) Try Gemini native image generation endpoint
  try {
    const res = await fetchWithTimeout(
      fetchImpl,
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image:generateContent',
      {
        method: 'POST',
        headers: {
          'x-goog-api-key': apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { responseModalities: ['IMAGE'] },
        }),
      },
      timeoutMs,
    );
    if (res.ok) {
      const json = (await res.json()) as {
        candidates?: Array<{
          content?: {
            parts?: Array<{ inlineData?: { mimeType?: string; data?: string } }>;
          };
        }>;
      };
      const parts = json?.candidates?.[0]?.content?.parts ?? [];
      for (const part of parts) {
        const b64 = part.inlineData?.data?.trim();
        if (!b64) continue;
        const buf = Buffer.from(b64, 'base64');
        const mime = detectRasterMime(buf) ?? part.inlineData?.mimeType ?? 'image/png';
        return {
          avatar: { kind: 'image', value: `data:${mime};base64,${b64}` },
          engine: 'Gemini Image',
        };
      }
    }
  } catch {
    // Fall through
  }

  return null;
}

async function tryXaiImageApi(
  apiKey: string,
  prompt: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<GenerateBotAvatarResponse | null> {
  try {
    const res = await fetchWithTimeout(
      fetchImpl,
      'https://api.x.ai/v1/images/generations',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'grok-2-image',
          prompt,
          response_format: 'b64_json',
        }),
      },
      timeoutMs,
    );
    if (!res.ok) return null;
    const json = (await res.json()) as { data?: Array<{ b64_json?: string }> };
    const b64 = json?.data?.[0]?.b64_json?.trim();
    if (!b64) return null;
    const buf = Buffer.from(b64, 'base64');
    const mime = detectRasterMime(buf) ?? 'image/png';
    return {
      avatar: { kind: 'image', value: `data:${mime};base64,${b64}` },
      engine: 'xAI Grok Image',
    };
  } catch {
    return null;
  }
}

function isScratchPermissionSafe(req: PermissionRequest, scratchDir: string): boolean {
  const titleLower = `${req.title ?? ''} ${String(req.payload?.toolName ?? '')}`.toLowerCase();
  // Allow image generation tools explicitly
  if (
    req.category !== 'shell' &&
    /(image|avatar|draw|banana|imagen|dalle)/.test(titleLower) &&
    !/(shell|bash|exec|terminal)/.test(titleLower)
  ) {
    return true;
  }
  // Allow file writes ONLY inside the ephemeral scratchDir
  const candidatePath = req.payload?.path ?? req.payload?.file_path ?? req.payload?.filePath;
  if (typeof candidatePath === 'string' && candidatePath.trim().length > 0) {
    const resolvedScratch = path.resolve(scratchDir);
    const resolvedTarget = path.resolve(scratchDir, candidatePath);
    if (
      resolvedTarget === resolvedScratch ||
      resolvedTarget.startsWith(resolvedScratch + path.sep)
    ) {
      return true;
    }
  }
  return false;
}

async function readGeneratedFileFromScratch(
  scratchDir: string,
): Promise<{ dataUrl: string } | null> {
  let entries: string[];
  try {
    entries = await fs.readdir(scratchDir);
  } catch {
    return null;
  }

  // Prefer raster images first, then SVG
  const rasterCandidates = entries.filter((name) => /\.(png|webp|jpe?g|gif)$/i.test(name));
  for (const name of rasterCandidates) {
    const filePath = path.join(scratchDir, name);
    try {
      const stat = await fs.stat(filePath);
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_RASTER_BYTES) continue;
      const buf = await fs.readFile(filePath);
      const mime = detectRasterMime(buf);
      if (!mime) continue;
      return { dataUrl: `data:${mime};base64,${buf.toString('base64')}` };
    } catch {
      // Try next candidate
    }
  }

  const svgCandidates = entries.filter((name) => /\.svg$/i.test(name));
  for (const name of svgCandidates) {
    const filePath = path.join(scratchDir, name);
    try {
      const stat = await fs.stat(filePath);
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_SVG_BYTES) continue;
      const text = await fs.readFile(filePath, 'utf8');
      const clean = sanitizeGeneratedSvg(text);
      if (clean) {
        return { dataUrl: svgToDataUrl(clean) };
      }
    } catch {
      // Try next candidate
    }
  }

  return null;
}

async function tryAcpProviderAvatarGeneration(params: {
  workspaceId: string;
  input: GenerateBotAvatarInput;
  profile: ProviderProfile;
  options: AvatarGeneratorOptions;
}): Promise<GenerateBotAvatarResponse | null> {
  const driver = params.options.runtime?.getDriver(params.profile.driverId);
  if (!driver) return null;

  const scratchDir = await fs.mkdtemp(path.join(os.tmpdir(), 'singularity-avatar-'));
  const timeoutMs = params.options.acpTimeoutMs ?? 35_000;
  let session: Awaited<ReturnType<typeof driver.spawnSession>> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  try {
    const env = params.options.resolveProfileEnv
      ? await params.options.resolveProfileEnv(params.workspaceId, params.profile)
      : {};
    const isolator = params.options.isolator ?? createExecutionIsolator(true);
    const appInternalRoot =
      params.options.appInternalRoot ??
      process.env.SINGULARITY_HOME ??
      path.join(os.homedir(), '.singularity');
    const isolationPolicy: IsolationPolicy = {
      workspaceRoot: scratchDir,
      appInternalRoot,
      botHomeDir: scratchDir,
      botPrivateDir: path.join(scratchDir, 'private'),
      otherBotHomes: [],
      otherBotPrivateDirs: [],
      sharedDir: scratchDir,
      extraReadWritePaths: [scratchDir],
    };

    const chunks: string[] = [];
    session = await driver.spawnSession({
      profile: params.profile,
      botId: 'avatar_gen',
      cwd: scratchDir,
      mcpServers: [],
      isolator,
      isolationPolicy,
      env,
      initializeTimeoutMs: Math.min(timeoutMs, 15_000),
      onEvent: (ev) => {
        if (ev.type === 'message.delta') {
          chunks.push(ev.delta);
        }
      },
      onPermissionRequest: async (req) => {
        if (isScratchPermissionSafe(req, scratchDir)) {
          return { decision: 'approve_once' };
        }
        return { decision: 'deny' };
      },
    });

    const promptText = [
      buildImagePrompt(params.input),
      `If you have a built-in image generation tool, generate the square avatar PNG and save it to "${path.join(scratchDir, 'avatar.png')}" (nothing else).`,
      'Otherwise, respond ONLY with a single self-contained, richly crafted <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256">...</svg> avatar illustration.',
      'Rules for SVG: crisp vector illustration with rich layered shapes and shading that looks great at 24px and 128px, no prose outside the <svg> tag, no <script>, no <foreignObject>, no external URLs.',
    ].join('\n');

    await Promise.race([
      session.prompt(promptText),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Avatar generation timed out')), timeoutMs);
        timer.unref?.();
      }),
    ]);

    const fileResult = await readGeneratedFileFromScratch(scratchDir);
    if (fileResult) {
      return {
        avatar: { kind: 'image', value: fileResult.dataUrl },
        engine: params.profile.name,
      };
    }

    const svgText = sanitizeGeneratedSvg(chunks.join(''));
    if (svgText) {
      return {
        avatar: { kind: 'image', value: svgToDataUrl(svgText) },
        engine: params.profile.name,
      };
    }

    return null;
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
    if (session) {
      await session.close().catch(() => {});
    }
    await fs.rm(scratchDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function generateBotAvatar(
  workspaceId: string,
  input: GenerateBotAvatarInput,
  options: AvatarGeneratorOptions,
): Promise<GenerateBotAvatarResponse> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const apiTimeoutMs = options.apiTimeoutMs ?? 25_000;
  const fullPrompt = buildImagePrompt(input);

  // 1. Direct Image Generation API keys (from Keychain SecretStore or environment)
  const openAiKey = await resolveSecret(workspaceId, ['OPENAI_API_KEY'], options.getSecretStore);
  if (openAiKey) {
    const result = await tryOpenAiImageApi(openAiKey, fullPrompt, fetchImpl, apiTimeoutMs);
    if (result) return result;
  }

  const geminiKey = await resolveSecret(
    workspaceId,
    ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
    options.getSecretStore,
  );
  if (geminiKey) {
    const result = await tryGeminiImageApi(geminiKey, fullPrompt, fetchImpl, apiTimeoutMs);
    if (result) return result;
  }

  const xaiKey = await resolveSecret(workspaceId, ['XAI_API_KEY'], options.getSecretStore);
  if (xaiKey) {
    const result = await tryXaiImageApi(xaiKey, fullPrompt, fetchImpl, apiTimeoutMs);
    if (result) return result;
  }

  // 2. Connected ACP Provider Profile (isolated one-shot generation)
  if (options.runtime) {
    const profiles = await options.storage.repos.providerProfiles.list(workspaceId);
    const chosenProfile =
      (input.providerProfileId
        ? profiles.find((p) => p.id === input.providerProfileId)
        : undefined) ??
      profiles.find((p) => p.authStatus === 'authenticated') ??
      profiles[0];

    if (chosenProfile) {
      const acpResult = await tryAcpProviderAvatarGeneration({
        workspaceId,
        input,
        profile: chosenProfile,
        options,
      });
      if (acpResult) return acpResult;
    }
  }

  // 3. Always-available local procedural vector avatar fallback
  const svg = generateProceduralAvatarSvg(input.prompt, input.style, input.botName);
  return {
    avatar: { kind: 'image', value: svgToDataUrl(svg) },
    engine: 'Local Generator',
    note: 'Generated locally. Connect an authenticated Provider or store OPENAI_API_KEY / GEMINI_API_KEY / XAI_API_KEY in Secrets for AI-generated artwork.',
  };
}

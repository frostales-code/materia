export const EDITION_A_THEME_KEY = 'aurora.editionA.theme';
export const EDITION_A_SKIN_KEY = 'aurora.editionA.skin';
export const EDITION_A_CJK_FONT_KEY = 'aurora.editionA.cjkFont';

export type EditionATheme = 'dark' | 'light';
export type EditionACjkFontId =
  | 'misans'
  | 'glow-sans'
  | 'lxgw-neo-xihei'
  | 'harmonyos'
  | 'dingtalk-futuristic';

export interface EditionACjkFontSpec {
  id: EditionACjkFontId;
  shortLabel: string;
  label: string;
  subtitle: string;
  specimen: string;
  bodyFamily: string;
  displayFamily: string;
  letterSpacing: string;
  stylesheets: readonly string[];
}

export const EDITION_A_CJK_FONTS: readonly EditionACjkFontSpec[] = [
  {
    id: 'misans',
    shortLabel: 'MiSans',
    label: 'MiSans · 小米澎湃',
    subtitle: '默认 · 极简几何平直切口 · 建筑级清晰',
    specimen: '材研',
    bodyFamily: "'MiSans'",
    displayFamily: "'MiSans'",
    letterSpacing: '0.008em',
    stylesheets: [
      'https://cdn.jsdelivr.net/npm/misans@4.1.0/lib/Normal/MiSans-Regular.min.css',
      'https://cdn.jsdelivr.net/npm/misans@4.1.0/lib/Normal/MiSans-Medium.min.css',
      'https://cdn.jsdelivr.net/npm/misans@4.1.0/lib/Normal/MiSans-Demibold.min.css',
      'https://cdn.jsdelivr.net/npm/misans@4.1.0/lib/Normal/MiSans-Semibold.min.css',
      'https://cdn.jsdelivr.net/npm/misans@4.1.0/lib/Normal/MiSans-Bold.min.css',
    ],
  },
  {
    id: 'glow-sans',
    shortLabel: '未来荧黑',
    label: '未来荧黑 · Glow Sans',
    subtitle: '瑞士未来主义 · 紧凑中宫与冷峻几何',
    specimen: '材研',
    bodyFamily: "'GlowSansSC'",
    displayFamily: "'GlowSansSC'",
    letterSpacing: '0.004em',
    stylesheets: [
      'https://cdn.jsdelivr.net/gh/WinterholdPrime/webfont_GlowSans@main/GlowSansSC_Regular.min.css',
      'https://cdn.jsdelivr.net/gh/WinterholdPrime/webfont_GlowSans@main/GlowSansSC_Bold.min.css',
    ],
  },
  {
    id: 'lxgw-neo-xihei',
    shortLabel: '霞鹜新晰黑',
    label: '霞鹜新晰黑 · Neo XiHei',
    subtitle: '纤雅现代新黑 · 轻盈修长 · 美术馆质感',
    specimen: '材研',
    bodyFamily: "'LXGW Neo XiHei'",
    displayFamily: "'LXGW Neo XiHei'",
    letterSpacing: '0.014em',
    stylesheets: [
      'https://cdn.jsdelivr.net/npm/cn-fontsource-lxgw-neo-xi-hei-regular/font.css',
    ],
  },
  {
    id: 'harmonyos',
    shortLabel: '鸿蒙黑体',
    label: '鸿蒙黑体 · HarmonyOS',
    subtitle: '精密工业无衬线 · 温润舒展收笔',
    specimen: '材研',
    bodyFamily: "'HarmonyOS_Regular'",
    displayFamily: "'HarmonyOS_Medium', 'HarmonyOS_Regular'",
    letterSpacing: '0.01em',
    stylesheets: [
      'https://s1.hdslb.com/bfs/static/jinkela/long/font/regular.css',
      'https://s1.hdslb.com/bfs/static/jinkela/long/font/medium.css',
    ],
  },
  {
    id: 'dingtalk-futuristic',
    shortLabel: '锐意未来',
    label: '钉钉进步体 × MiSans',
    subtitle: '7° 前倾未来科技标题 · MiSans 冷静正文',
    specimen: '材研',
    bodyFamily: "'MiSans'",
    displayFamily: "'DingTalk JinBuTi', 'MiSans'",
    letterSpacing: '0.012em',
    stylesheets: [
      'https://cdn.jsdelivr.net/npm/cn-fontsource-ding-talk-jin-bu-ti-regular/font.css',
    ],
  },
] as const;

const CJK_FONT_MAP = new Map<string, EditionACjkFontSpec>(
  EDITION_A_CJK_FONTS.map((f) => [f.id, f]),
);

const injectedFontStylesheets = new Set<string>();

export const DEFAULT_RELEASE_CJK_FONT_ID: EditionACjkFontId = 'lxgw-neo-xihei';

export function getEditionACjkFont(id: string | null | undefined): EditionACjkFontSpec {
  if (id && CJK_FONT_MAP.has(id)) return CJK_FONT_MAP.get(id)!;
  return CJK_FONT_MAP.get(DEFAULT_RELEASE_CJK_FONT_ID) ?? EDITION_A_CJK_FONTS[0];
}

export function readEditionACjkFont(): EditionACjkFontId {
  try {
    const stored = localStorage.getItem(EDITION_A_CJK_FONT_KEY);
    if (stored && CJK_FONT_MAP.has(stored)) return stored as EditionACjkFontId;
    return DEFAULT_RELEASE_CJK_FONT_ID;
  } catch {
    return DEFAULT_RELEASE_CJK_FONT_ID;
  }
}

export function saveEditionACjkFont(fontId: EditionACjkFontId): void {
  const spec = getEditionACjkFont(fontId);
  try {
    localStorage.setItem(EDITION_A_CJK_FONT_KEY, spec.id);
  } catch {
    // Allow in-memory switching when storage is restricted.
  }
}

export function ensureEditionACjkFontLoaded(fontId: EditionACjkFontId): void {
  if (typeof document === 'undefined') return;
  const spec = getEditionACjkFont(fontId);
  for (const href of spec.stylesheets) {
    if (injectedFontStylesheets.has(href)) continue;
    if (document.querySelector(`link[rel="stylesheet"][href="${href}"]`)) {
      injectedFontStylesheets.add(href);
      continue;
    }
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    link.crossOrigin = 'anonymous';
    link.dataset.auroraCjkFont = spec.id;
    document.head.appendChild(link);
    injectedFontStylesheets.add(href);
  }
}

export function preloadAllEditionACjkFonts(): void {
  for (const spec of EDITION_A_CJK_FONTS) {
    ensureEditionACjkFontLoaded(spec.id);
  }
}
export type EditionASkinId =
  | 'obsidian-cobalt'
  | 'obsidian-amber'
  | 'graphite-jade'
  | 'nordic-slate'
  | 'espresso-terracotta'
  | 'swiss-light'
  | 'mist-graphite'
  | 'warm-travertine'
  | 'sage-plaster'
  | 'blueprint-vellum';

export interface EditionASkinSpec {
  id: EditionASkinId;
  mode: EditionATheme;
  shortLabel: string;
  label: string;
  subtitle: string;
  swatchBg: string;
  swatchSurface: string;
  swatchAccent: string;
  bootBg: string;
}

export const EDITION_A_SKINS: readonly EditionASkinSpec[] = [
  // --- Daylight Material Table · 日光看样台 (5) ---
  {
    id: 'swiss-light',
    mode: 'light',
    shortLabel: '白底翡翠',
    label: '纯白 · 翡翠绿（默认）',
    subtitle: '高明度纯白纸面 · 鲜亮翡翠主色',
    swatchBg: '#F4F5F6',
    swatchSurface: '#FFFFFF',
    swatchAccent: '#1EB282',
    bootBg: '#F4F5F6',
  },
  {
    id: 'mist-graphite',
    mode: 'light',
    shortLabel: '浅灰翡翠',
    label: '浅灰 · 清翡翠',
    subtitle: '中性浅灰桌台 · 低眩光看样',
    swatchBg: '#EAECED',
    swatchSurface: '#F7F8F8',
    swatchAccent: '#22B888',
    bootBg: '#EAECED',
  },
  {
    id: 'sage-plaster',
    mode: 'light',
    shortLabel: '浅青碧',
    label: '净白 · 浅青碧',
    subtitle: '微青白纸面 · 柔和薄荷青点缀',
    swatchBg: '#EDF4F3',
    swatchSurface: '#F9FCFB',
    swatchAccent: '#24B2A6',
    bootBg: '#EDF4F3',
  },
  {
    id: 'blueprint-vellum',
    mode: 'light',
    shortLabel: '浅雾蓝',
    label: '净白 · 浅雾蓝',
    subtitle: '轻盈素白底 · 清透天青色',
    swatchBg: '#EEF3F7',
    swatchSurface: '#F9FBFD',
    swatchAccent: '#3B99CC',
    bootBg: '#EEF3F7',
  },
  {
    id: 'warm-travertine',
    mode: 'light',
    shortLabel: '浅暖杏',
    label: '暖白 · 浅暖杏',
    subtitle: '柔和米白纸面 · 轻暖陶杏色',
    swatchBg: '#F2EFE9',
    swatchSurface: '#FCFAF7',
    swatchAccent: '#D48654',
    bootBg: '#F2EFE9',
  },

  // --- Dark Studio · 精密深灰暗房 (5) ---
  {
    id: 'graphite-jade',
    mode: 'dark',
    shortLabel: '深灰翡翠',
    label: '深灰 · 翡翠绿',
    subtitle: '中性深灰暗房 · 鲜明翡翠主色',
    swatchBg: '#121314',
    swatchSurface: '#1A1B1D',
    swatchAccent: '#49C598',
    bootBg: '#121314',
  },
  {
    id: 'nordic-slate',
    mode: 'dark',
    shortLabel: '深灰青碧',
    label: '深灰 · 浅青碧',
    subtitle: '中性深灰底 · 清透青碧高光',
    swatchBg: '#121314',
    swatchSurface: '#1A1C1D',
    swatchAccent: '#58C7BD',
    bootBg: '#121314',
  },
  {
    id: 'obsidian-cobalt',
    mode: 'dark',
    shortLabel: '深灰雾蓝',
    label: '深灰 · 浅雾蓝',
    subtitle: '中性深灰底 · 柔和雾蓝图纸线',
    swatchBg: '#111213',
    swatchSurface: '#191A1C',
    swatchAccent: '#6EB4E8',
    bootBg: '#111213',
  },
  {
    id: 'obsidian-amber',
    mode: 'dark',
    shortLabel: '深灰砂金',
    label: '深灰 · 浅砂金',
    subtitle: '中性深炭灰 · 轻暖砂金高光',
    swatchBg: '#131312',
    swatchSurface: '#1B1B1A',
    swatchAccent: '#DFB160',
    bootBg: '#131312',
  },
  {
    id: 'espresso-terracotta',
    mode: 'dark',
    shortLabel: '深灰陶杏',
    label: '深灰 · 浅陶杏',
    subtitle: '中性暖深灰 · 柔和浅陶杏',
    swatchBg: '#131212',
    swatchSurface: '#1C1B1A',
    swatchAccent: '#E29578',
    bootBg: '#131212',
  },
] as const;

const SKIN_MAP = new Map<string, EditionASkinSpec>(EDITION_A_SKINS.map((s) => [s.id, s]));

export function getEditionASkin(id: string | null | undefined): EditionASkinSpec {
  if (id && SKIN_MAP.has(id)) return SKIN_MAP.get(id)!;
  return SKIN_MAP.get('swiss-light') ?? EDITION_A_SKINS[0];
}

export function readEditionASkin(): EditionASkinId {
  try {
    const stored = localStorage.getItem(EDITION_A_SKIN_KEY);
    if (stored && SKIN_MAP.has(stored)) return stored as EditionASkinId;
    const legacy = localStorage.getItem(EDITION_A_THEME_KEY);
    if (legacy === 'dark') return 'graphite-jade';
    if (legacy === 'light') return 'swiss-light';
    return 'swiss-light';
  } catch {
    return 'swiss-light';
  }
}

export function saveEditionASkin(skin: EditionASkinId): void {
  const spec = getEditionASkin(skin);
  try {
    localStorage.setItem(EDITION_A_SKIN_KEY, spec.id);
    localStorage.setItem(EDITION_A_THEME_KEY, spec.mode);
  } catch {
    // Allow in-memory switching when storage is restricted.
  }
}

export function readEditionATheme(): EditionATheme {
  return getEditionASkin(readEditionASkin()).mode;
}

export function readEditionABootBg(): string {
  return getEditionASkin(readEditionASkin()).bootBg;
}

/* ==========================================================================
 * EDITION B ORTHOGONAL APPEARANCE MODEL: Light/Dark Surface × Highlight Hue
 * - Unified neutral white (light) & neutral deep grey (dark) base surfaces
 * - 8 luminous highlight colors anchored on Emerald Jade (#1EB282 / #49C598)
 * ========================================================================== */
export const EDITION_B_MODE_KEY = 'aurora.editionB.mode';
export const EDITION_B_ACCENT_KEY = 'aurora.editionB.accent';

export type EditionBAccentId =
  | 'jade'
  | 'cyan'
  | 'sky'
  | 'iris'
  | 'rose'
  | 'coral'
  | 'amber'
  | 'lime';

export interface EditionBAccentSpec {
  id: EditionBAccentId;
  label: string;
  lightHex: string;
  darkHex: string;
  darkSoftHex: string;
}

export const EDITION_B_ACCENTS: readonly EditionBAccentSpec[] = [
  { id: 'jade', label: '翡翠绿', lightHex: '#1EB282', darkHex: '#49C598', darkSoftHex: '#6ED8B2' },
  { id: 'cyan', label: '青碧蓝', lightHex: '#1BAAC0', darkHex: '#4DC6D8', darkSoftHex: '#74D7E6' },
  { id: 'sky', label: '天晴蓝', lightHex: '#3A94DC', darkHex: '#68B4F0', darkSoftHex: '#8CC9F6' },
  { id: 'iris', label: '鸢尾紫', lightHex: '#7B72DC', darkHex: '#9E97F2', darkSoftHex: '#B7B1F7' },
  { id: 'rose', label: '蔷薇粉', lightHex: '#DC6787', darkHex: '#F089A5', darkSoftHex: '#F6A7BD' },
  { id: 'coral', label: '珊瑚橘', lightHex: '#DE784C', darkHex: '#F09670', darkSoftHex: '#F6B193' },
  { id: 'amber', label: '琥珀金', lightHex: '#D49F38', darkHex: '#E8BE5E', darkSoftHex: '#F1D083' },
  { id: 'lime', label: '青柠绿', lightHex: '#6CB33A', darkHex: '#92D060', darkSoftHex: '#AEE084' },
] as const;

const ACCENT_MAP = new Map<string, EditionBAccentSpec>(EDITION_B_ACCENTS.map((a) => [a.id, a]));

export function getEditionBAccent(id: string | null | undefined): EditionBAccentSpec {
  if (id && ACCENT_MAP.has(id)) return ACCENT_MAP.get(id)!;
  return EDITION_B_ACCENTS[0];
}

export function readEditionBMode(): EditionATheme {
  try {
    const stored = localStorage.getItem(EDITION_B_MODE_KEY);
    if (stored === 'dark' || stored === 'light') return stored;
    return 'light';
  } catch {
    return 'light';
  }
}

export function readEditionBAccent(): EditionBAccentId {
  try {
    const stored = localStorage.getItem(EDITION_B_ACCENT_KEY);
    if (stored && ACCENT_MAP.has(stored)) return stored as EditionBAccentId;
    return 'jade';
  } catch {
    return 'jade';
  }
}

export function saveEditionBMode(mode: EditionATheme): void {
  try {
    localStorage.setItem(EDITION_B_MODE_KEY, mode);
    localStorage.setItem(EDITION_A_THEME_KEY, mode);
  } catch {
    // Ignore storage restriction
  }
}

export function saveEditionBAccent(accent: EditionBAccentId): void {
  try {
    localStorage.setItem(EDITION_B_ACCENT_KEY, accent);
  } catch {
    // Ignore storage restriction
  }
}

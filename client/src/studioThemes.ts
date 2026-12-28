import type { UiPaletteId } from './uiPalettes';

export type StudioThemeId = 'laser-optics' | 'swiss-editorial' | 'sunlit-glass' | 'obsidian-gallery';
export type StudioViewMode = 'plan' | 'compare' | 'discover';

export interface StudioThemeDef {
  id: StudioThemeId;
  label: string;
  shortLabel: string;
  en: string;
  dot: string;
  axonPalette: UiPaletteId;
}

export const STUDIO_THEMES: StudioThemeDef[] = [
  {
    id: 'laser-optics',
    label: '未来机能光学仪',
    shortLabel: '机能光学',
    en: 'Tactical Optics',
    dot: '#24F0FF',
    axonPalette: 'laser-optics',
  },
  {
    id: 'swiss-editorial',
    label: '版一 · 瑞士建筑图册',
    shortLabel: '瑞士图册',
    en: 'Swiss Editorial',
    dot: '#C95D2B',
    axonPalette: 'travertine',
  },
  {
    id: 'sunlit-glass',
    label: '版二 · 日照画廊玻璃',
    shortLabel: '日照玻璃',
    en: 'Sunlit Glass',
    dot: '#F5B82E',
    axonPalette: 'studio-horizon',
  },
  {
    id: 'obsidian-gallery',
    label: '暗室材质展厅',
    shortLabel: '暗室展厅',
    en: 'Obsidian Gallery',
    dot: '#1C2028',
    axonPalette: 'obsidian-noir',
  },
];

export function getStudioThemeDef(id: StudioThemeId): StudioThemeDef {
  return STUDIO_THEMES.find(t => t.id === id) ?? STUDIO_THEMES[0];
}

export type UiPaletteId =
  | 'studio-horizon'
  | 'travertine'
  | 'kyoto-moss'
  | 'nordic-fjord'
  | 'sienna-brass'
  | 'obsidian-noir'
  | 'laser-optics';

export interface UiPaletteDef {
  id: UiPaletteId;
  name: string;
  en: string;
  swatch: string;
  ring: string;
}

export const UI_PALETTES: UiPaletteDef[] = [
  { id: 'studio-horizon', name: '白昼光廊', en: 'Studio Horizon', swatch: '#F5B82E', ring: '#FFF6D8' },
  { id: 'travertine', name: '洞石暖陶', en: 'Travertine', swatch: '#D6834D', ring: '#F4EFE8' },
  { id: 'kyoto-moss', name: '京都苔青', en: 'Kyoto Moss', swatch: '#567B5C', ring: '#E5EFE6' },
  { id: 'nordic-fjord', name: '北欧冰岩', en: 'Nordic Fjord', swatch: '#2E629C', ring: '#E4EFFA' },
  { id: 'sienna-brass', name: '红土夕照', en: 'Sienna Brass', swatch: '#B8542C', ring: '#F7E7D5' },
  { id: 'obsidian-noir', name: '黑曜夜馆', en: 'Obsidian Noir', swatch: '#1C2028', ring: '#D6A868' },
];

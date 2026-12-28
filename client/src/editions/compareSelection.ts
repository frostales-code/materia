import type { MaterialSurface, NovaCard } from './useAuroraEngine';

export function compareSelection(current: NovaCard | null, pinned: NovaCard[], surface: MaterialSurface) {
  const candidates = pinned.filter((card, index) =>
    card.domain === surface && card.id !== current?.id && pinned.findIndex(c => c.id === card.id) === index,
  ).slice(0, 3);
  return current ? [current, ...candidates] : candidates;
}

export async function openDatumComparison(
  card: NovaCard, needsCommit: boolean, add: (card: NovaCard) => Promise<boolean>, open: (card: NovaCard) => void,
) {
  if (needsCommit && !await add(card)) return;
  open(card);
}

export function isCategoryReference(card: NovaCard) {
  return card.referenceKind === 'category_reference' || Boolean(card.referenceBasis?.startsWith('同类'));
}

export function hasSkuField(card: NovaCard, field: string) {
  return !isCategoryReference(card) || Boolean(card.provenance?.[field]?.basis.startsWith('用户'));
}

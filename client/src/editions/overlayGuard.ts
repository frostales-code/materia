export function hasOpenOverlay(doc: Document = document): boolean {
  return Boolean(doc.querySelector('dialog[open], [role="dialog"]'));
}

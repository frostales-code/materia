export type Edition = 'a' | 'b' | 'c';
const storageKey = 'aurora_edition_v1';

function valid(value: string | null): value is Edition {
  return value === 'a' || value === 'b' || value === 'c';
}

export function readEdition(): Edition {
  const explicit = new URLSearchParams(window.location.search).get('edition')?.toLowerCase() ?? null;
  if (valid(explicit)) return explicit;
  try {
    const preference = localStorage.getItem(storageKey);
    if (valid(preference)) return preference;
  } catch {
    /* Storage can be unavailable in private contexts. */
  }
  return 'b';
}

export function selectEdition(edition: Edition) {
  const url = new URL(window.location.href);
  url.searchParams.set('edition', edition);
  history.replaceState(history.state, '', url);
  try {
    localStorage.setItem(storageKey, edition);
  } catch {
    /* URL still preserves the choice. */
  }
}

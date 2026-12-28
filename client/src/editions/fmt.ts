const NB = '\u202F'; // 窄不换行空格，避免数字和单位被折行拆开

const moneyFormatters = new Map<number, Intl.NumberFormat>();
function getMoneyFormatter(digits: number): Intl.NumberFormat {
  let fmt = moneyFormatters.get(digits);
  if (!fmt) {
    fmt = new Intl.NumberFormat('zh-CN', {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    });
    moneyFormatters.set(digits, fmt);
  }
  return fmt;
}

export function fmtMoney(v?: number | string | null, digits = 2): string {
  if (v == null || v === '') return '—';
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  const sign = n < 0 ? '−' : '';
  return `${sign}¥` + getMoneyFormatter(digits).format(Math.abs(n));
}

export function fmtUnitPrice(v: number | string, unit: 'm²' | 'm' | '包' | '箱' | string): string {
  return `${fmtMoney(v)}/${unit}`;
}

export function fmtArea(v?: number | string | null, digits = 2): string {
  if (v == null || v === '') return '—';
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  const formatted = getMoneyFormatter(digits).format(n);
  return (digits === 2 ? formatted.replace(/\.00$/, '') : formatted) + NB + 'm²';
}

export function fmtMoneyRange(low?: number | string | null, high?: number | string | null, digits = 2): string {
  const loNum = low == null || low === '' ? Number.NaN : Number(low);
  const hiNum = high == null || high === '' ? Number.NaN : Number(high);
  if (!Number.isFinite(loNum) || !Number.isFinite(hiNum)) return '参考区间待核';
  const lo = fmtMoney(loNum, digits);
  const hi = fmtMoney(hiNum, digits).replace(/^¥/, '');
  return `参考 ${lo}–${hi}`;
}

export function fmtPackUnit(unit?: string | null): string {
  const raw = (unit || '包').trim().split(' ')[0] || '包';
  const lower = raw.toLowerCase();
  if (lower === 'box' || lower === 'boxes' || lower === 'carton' || lower === 'ctn') return '箱';
  if (lower === 'piece' || lower === 'pcs') return '片';
  if (lower === 'sheet' || lower === 'sheets') return '张';
  if (lower === 'bucket' || lower === 'pail') return '桶';
  return raw;
}

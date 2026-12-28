import type { WorkbenchBoard } from '@/workbenchTypes';

export function quickProject(name: string, region: string, asOf: string) {
  const title = name.trim();
  if (!title || title.length > 200) throw new Error('请输入 1 至 200 字的项目名称。');
  if (region.trim().length > 120) throw new Error('地区名称过长。');
  if (asOf) {
    const date = new Date(asOf + 'T00:00:00Z');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf) || !Number.isFinite(+date) || date.toISOString().slice(0, 10) !== asOf)
      throw new Error('请输入有效的基准日期。');
  }
  return { name: title, ...(region.trim() && { region: region.trim() }), ...(asOf && { as_of: asOf }) };
}

export function eligibleZones(board: WorkbenchBoard) {
  return board.zones.filter(z => z.surface_type === 'floor' && z.unit === 'm2' && z.drawing_id && z.region_id && Number(z.quantity) > 0);
}

export function floorMaterials(board: WorkbenchBoard) {
  return board.materials.filter(m => m.unit === 'm2' && 'uses' in m && Array.isArray(m.uses) && m.uses.includes('floor'));
}

export function fromWorkbench(name: string, board: WorkbenchBoard, zones: string[], material: string, quote: string) {
  const { name: title } = quickProject(name, '', '');
  if (!zones.length || zones.length > 4 || new Set(zones).size !== zones.length ||
      zones.some(id => !eligibleZones(board).some(z => z.id === id))) throw new Error('请选择 1 至 4 个已确认的地面区域。');
  const m = floorMaterials(board).find(m => m.id === material);
  if (!m) throw new Error('请选择基准地面材料。');
  const q = board.quotes.find(q => q.id === quote && q.material_id === m.id && q.material_revision === m.revision);
  if (quote && !q) throw new Error('报价与材料版本不符。');
  const choice = { material_id: m.id, material_revision: m.revision, quote_id: q?.id ?? null, quote_revision: q?.revision ?? null };
  return { name: title, workbench_id: board.id, expected_workbench_revision: board.revision, zone_ids: zones,
    baseline: Object.fromEntries(zones.map(id => [id, choice])) };
}

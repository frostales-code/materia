export type ProviderMode = 'local' | 'guest';

export const guestUnavailable = {
  floorplanImport: '离线演示模式 · 导入本机 DXF/PDF/底图需连接本地 FastAPI 服务',
  cadContourExtraction: '离线演示模式 · 提取底图轮廓需连接本地 FastAPI 服务',
  magicRoomPick: '离线演示模式 · 魔棒识房与图纸单位落盘需连接本地 FastAPI 服务',
  cloudSpatialRender: '离线演示模式 · 三维快照存证与受控 AI 写实增强需连接本地 FastAPI 服务',
  serverFileExports: '离线演示模式 · 导出 DXF/CSV 需连接本地 FastAPI 服务，可在比选中下载冻结 HTML',
  serverMaterialIntake: '离线演示模式 · 识图、解析 PDF 或批量导入材料需连接本地 FastAPI 服务',
  studyCreation: '当前处于零后端静态访客模式，新建持久化本地项目需连接本地 FastAPI 服务。',
};

type Capability = keyof typeof guestUnavailable;
export const providerCapabilities = {
  local: {
    floorplanImport: true,
    cadContourExtraction: true,
    magicRoomPick: true,
    cloudSpatialRender: true,
    serverFileExports: true,
    serverMaterialIntake: true,
    studyCreation: true,
  },
  guest: {
    floorplanImport: false,
    cadContourExtraction: false,
    magicRoomPick: false,
    cloudSpatialRender: false,
    serverFileExports: false,
    serverMaterialIntake: false,
    studyCreation: false,
  },
} as const satisfies Record<ProviderMode, Record<Capability, boolean>>;

// Check direct calls as well as the controls that initiate them. The Guest
// drawing view, local catalog search, RAG and report snapshots stay available.
export function requiredCapability(path: string, method: string): Capability | undefined {
  if (method === 'POST' && /^poc\/studies(?:\/quick)?$/.test(path)) return 'studyCreation';
  const route = path.replace(/^poc(?:\/studies\/[^/]+)?\//, '');
  if (route === 'drawing/extract-contours' || route === 'spatial/topology') return 'cadContourExtraction';
  if (route === 'drawing/pick-room' || route === 'drawing/auto-rooms' || route === 'drawing/apply-unit') return 'magicRoomPick';
  if (route.startsWith('spatial/captures') || route.startsWith('spatial/renders') || route === 'drawing/vision-hints') return 'cloudSpatialRender';
  if (route === 'drawing' || route === 'drawing/undo-replacement') return 'floorplanImport';
  if (/^(?:export(?:-dxf)?|reports\/[^/]+\/export\.csv)$/.test(route)) return 'serverFileExports';
  if (/^materials\/(?:intake|import[\w-]*|pdf\/|ingest)/.test(route)) return 'serverMaterialIntake';
}

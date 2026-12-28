# 材研 · 本地 Alpha 实施契约

2026-10-03。用户已授权开始实现。保留 plan-v2 作为完整产品规划；本轮交付可实际使用的本地单用户闭环，并逐项标记后续能力。无自动外发、采购、后台跨站爬虫或云端上传。

## 首轮验收

真实本地持久化；材料／厂商／来源管理；CSV 报价导入与原文定位；报价审核、版本和过期检查；PDF／DXF 导入与人工校准／区域确认；材料表编辑；确定性采购量与概算；报价比选和受限替代建议；CSV／JSON 导出。提供独立示例工作区，所有样本明确为合成，空白真实工作区不混入示例。

技术起点：React + Vite + TypeScript；Python FastAPI + SQLite + 文件存储。绑定 loopback，仅供本机单用户；不是多租户生产部署。金额 Decimal。模型供应商待用户选择，未连接时不能伪装 AI 研究已运行。

## 共享数据与 API 契约

JSON snake_case；decimal 使用字符串。所有实体有 id、revision、created_at、updated_at；修改需 expected_revision，不匹配 HTTP 409。workspace 为 demo 或 local，所有读写、文件与导出必须隔离。默认 local 空白，可显式打开 demo。

Material: id,name,category(tile|paint|board|other),sku,manufacturer_id|null,spec,unit(m2|L|piece),pack_size(string|null),pack_unit,coverage_rate(string|null),coverage_basis(per_coat|complete_system|null),coat_count(int|null),color,notes,evidence,revision。

Supplier: id,name,roles(string[]),region,contact,notes,revision。不得因录入名字宣称已核验制造能力。

Source: id,name,url,kind(manufacturer|reference|quote|manual),rights(link_only|private_copy|unknown),check_interval_days,last_checked_at|null,notes,revision。

Quote: id,material_id,supplier_id,source_id|null,document_id|null,locator,unit_price(string),price_unit(m2|L|piece|pack),price_kind(reference|project_quote),quoted_on,valid_until|null,currency(CNY),region,moq(string),tiers([{min_quantity,unit_price}]),tax_mode(included|excluded|unknown),tax_rate(string|null),freight(string|null),scope(material|installed),status(pending|approved|rejected),review_note,revision。档位按采购单位数量；单价单位 pack 时基数为包装数。单个报价的运费一次计取，不能每房重复。

Project: id,name,region,budget(string|null),as_of(YYYY-MM-DD),estimate_mode(reference|project_quote),cost_boundary(material|landed|installed),lines(Line[]),revision。

Line: id,room,name,surface_type(floor|wall|ceiling|other),material_id|null,quote_id|null,quote_revision(int|null),quantity(string|null),unit,waste_rate(string),merge_group(string,空值不跨行合并),batch,delivery_batch,purchase_override(string|null),drawing_id|null,region_id|null,notes。quantity 为已确认净量；无材料／高度／尺度保留 null。板材张数没有排版依据时只显示面积下限，purchase_override 可用作明确人工确认张数。

GET /api/state?workspace=local -> {materials,suppliers,sources,quotes,projects,documents,drawings,audit,capabilities}。

POST /api/{materials|suppliers|sources|quotes|projects}?workspace=... -> entity；PATCH /api/{collection}/{id} -> entity，body 含 expected_revision。删除不列入首版。POST /api/quotes/{id}/review -> {decision:approved|rejected,note,expected_revision}。

POST /api/documents/upload?workspace=... multipart(file,kind,source_id?) -> Document，解析文本可读取；POST /api/quotes/import?workspace=... multipart(file CSV) -> {imported,issues,document}，逐行处理保留行号；提供 GET /api/templates/quotes.csv。

POST /api/sources/{id}/check -> 仅刷新本地到期／待更新状态；联网读取来源单列 POST /api/sources/{id}/fetch，需要可保存范围、仅公共HTTP(S)、安全地址校验、限流、内容哈希；新事实为待审，不刷新旧报价日期。

POST /api/projects/{id}/drawings?workspace=... multipart(file) -> Drawing；PATCH /api/drawings/{id} -> 保存校准、区域几何、名称、确认状态（expected_revision）。GET /api/documents/{id}/file -> 原文件；GET /api/drawings/{id}/preview?page=1 -> PNG。

Drawing: id,project_id,document_id,filename,format,pages([{page,width,height}]),unit,scale_factor|null,scale_confirmed(bool),regions([{id,name,points:[[x,y]],area|null,confirmed(bool)}]),warnings[],revision。PDF 坐标为页面点，DXF 为源单位；scale_factor 为每源坐标单位的米数。扫描PDF支持人工描区，不谎称自动理解。DWG 保留原件，未部署合规转换器时返回明确不支持及导出 DXF 路线。

POST /api/projects/{id}/estimate -> Estimate（数据库读取固定项目、材料、报价版本，保存快照）；GET /api/projects/{id}/export?format=csv|json -> 文件。POST /api/projects/{id}/compare -> 同口径候选结果及差异，不虚构价格与性能结论。GET /api/projects/{id}/estimates -> 历史快照。

Estimate: id,project_id,project_revision,as_of,computed_at,currency,status(complete|partial|blocked),known_subtotal(string),total(string|null),groups([{key,line_ids,material_id,quote_id,net_quantity,required_quantity,purchase_quantity,pack_count,unit,unit_price,amount,status,issues,steps,allocations}]),lines([{line_id,amount|null,status,issues}]),missing[],warnings[],dependencies。合并组计费一次，allocation 只供分析；无价、税运等缺项不记零；参考估算必须标记参考身份。

## 模块分工

- server/engine.py：estimate_project(project, materials, quotes, suppliers=None) -> dict；compare_project(...) -> dict；纯确定性逻辑。
- server/drawings.py：parse_drawing(path: Path) -> dict；render_pdf_page(path,page=1) -> PNG bytes；geometry_area(points, scale_factor) -> decimal string；输入限制与可解释失败。
- server/app.py, db.py, ingestion.py：API、SQLite、证据文件、来源检查、报价导入、版本／隔离／导出。
- client/：上述 API 的工作台；不在前端复制金额规则。

不宣称65个函数全部完成。最终交付要包含实际能力矩阵、测试与浏览器证据及剩余限制。

## 集成修订（2026-10-03）

Quote 及 Line 均加入 `material_revision`。报价创建绑定材料版本；同材料编辑保留既有绑定，改变材料后绑定新材料版本。Project Line 加入 `drawing_revision`，非空图纸工程量必须具备已确认尺度、区域与有效面积；失效的旧量不能通过空版本绕过。草稿接口为 POST `/api/projects/{id}/estimate/preview`（expected_revision,lines），不保存快照。

用户已选择尝试现有本地 API／ACP。已验证本机 Ollama 的 Qwen 可返回合成抽取结果，产品按需接入其固定loopback端点与digest。新增 GET `/api/ai/status` 和 POST `/api/documents/{id}/extract`（expected_revision）；输出为证据绑定的待审候选，不自动发布知识或修改几何/报价审核。Kimi Code ACP也做合成连通性检查，但未接入产品默认路径。全部参数与当前限制见 `ALPHA-FUNCTIONS.md`。

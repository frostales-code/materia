# Alpha 已实现函数与参数

本表对应运行中的 Alpha。完整规划的 65 项函数见 `plan-v2/03-FUNCTION-CATALOG.md`，不能把规划条目等同于本表实现。服务启动后可访问 `/docs` 查看接口描述；业务校验的最终定义在 `server/app.py`，金额规则在 `server/engine.py`。

所有接口使用 `workspace=local|demo`。所有普通实体含 `id/revision/created_at/updated_at`；更新必须提交 `expected_revision`，冲突返回 409。金额和数量采用十进制字符串，空值使用 `null`。新增报价一律待审。

| 函数 / 操作 | 输入 | 输出与边界 |
|---|---|---|
| `GET /api/health` | 无 | 本地服务健康状态 |
| `GET /api/state` | 工作区 | 当前资料、材料、厂商、报价、项目、图纸、审计、队列及能力；不主动联网 |
| `POST /api/{collection}` | 下表实体字段 | 新版本实体；collection仅允许材料／供应商／来源／报价／项目 |
| `PATCH /api/{collection}/{id}` | 修改字段、expected_revision | 新版本、保留历史；报价重新待审 |
| `GET /api/{collection}/{id}` | id、可选revision | 当前或历史记录；按工作区隔离 |
| `GET /api/source-catalog` | 无 | 5个研究入口；未自动抓取／授权 |
| `POST /api/documents/upload` | multipart file、kind、source_id可选 | 原件、SHA-256、文字抽取、状态、警告 |
| `GET /api/documents/{id}/file` | document id | 原件下载；无跨工作区访问 |
| `GET /api/templates/quotes.csv` | 无 | 导入模板 |
| `POST /api/quotes/import` | CSV文件、所选source_id可选 | 逐行成功与错误、原文行号；空来源继承所选，显式行来源优先 |
| `POST /api/quotes/{id}/review` | decision approved/rejected、note、expected_revision | 审核版本；不核验供应商真实履约能力 |
| `GET /api/quotes/{id}/versions` | quote id | 报价历史 |
| `POST /api/sources/{id}/check` | expected_revision | 只检查本地到期信息，不宣称更新市场价 |
| `POST /api/sources/{id}/fetch` | expected_revision | 单公共来源读取；仅链接/未知权利使用HEAD；允许私有副本时GET HTML/text；同哈希复用证据、不刷新报价日期 |
| `POST /api/projects/{id}/drawings` | PDF／DXF／DWG file | PDF／DXF候选；DWG只留原件并明确错误 |
| `PATCH /api/drawings/{id}` | unit、scale_factor、scale_confirmed、regions、expected_revision | 几何校验、面积、图纸新版本；影响关联项目时同事务使旧量失效 |
| `GET /api/drawings/{id}/preview` | page（从1起） | PDF PNG预览；DXF无完整CAD渲染 |
| `POST /api/projects/{id}/estimate/preview` | lines、expected_revision | 草稿概算，不保存项目或快照 |
| `POST /api/projects/{id}/estimate` | 已保存project id | 固定材料／报价版本的概算快照 |
| `GET /api/projects/{id}/estimates` | project id | 不可变历史快照 |
| `POST /api/projects/{id}/compare` | project id | 同材料逐行候选、可比状态、不可比原因、计算依据 |
| `GET /api/projects/{id}/comparisons` | project id | 比选快照 |
| `GET /api/projects/{id}/export` | format csv/json | 当前项目与概算导出；采购组和行分摊不可重复求和 |
| `GET /api/ai/status` | 无 | 实测本机Ollama可用性、模型名与digest匹配；不自动安装或改配置 |
| `POST /api/documents/{id}/extract` | expected_revision | 本地Qwen待审候选，逐字证据、输入哈希与模型版本；不创建已审报价 |

## 实体字段

| 实体 | Alpha 字段 |
|---|---|
| 材料 Material | name、category(tile/paint/board/other)、sku、manufacturer_id、spec、unit(m2/L/piece)、pack_size、pack_unit、coverage_rate、coverage_basis(per_coat/complete_system)、coat_count、color、notes、evidence |
| 厂商 Supplier | name、roles[]、region、contact、notes；制造、销售等角色仅为登记事实 |
| 来源 Source | name、url、kind(manufacturer/reference/quote/manual)、rights(link_only/private_copy/unknown)、check_interval_days、last_checked_at、notes；抓取记录独立于报价日期 |
| 报价 Quote | material_id、material_revision、supplier_id、source_id、document_id、locator、unit_price、price_unit(m2/L/piece/pack)、price_kind(reference/project_quote)、quoted_on、valid_until、currency(CNY)、region、moq、tiers[{min_quantity,unit_price}]、tax_mode(included/excluded/unknown)、tax_rate、freight、scope(material/installed)、status、review_note |
| 项目 Project | name、region、budget、as_of、estimate_mode(reference/project_quote)、cost_boundary(material/landed/installed)、lines[] |
| 材料行 Line | id、room、name、surface_type(floor/wall/ceiling/other)、material_id、material_revision、quote_id、quote_revision、quantity、unit、waste_rate、merge_group、batch、delivery_batch、purchase_override、drawing_id、drawing_revision、region_id、notes |
| 图纸 Drawing | project_id、document_id、filename、format、pages、unit、scale_factor（米/源单位）、scale_confirmed、regions[{id,name,page,points,area,confirmed}]、warnings |
| 抽取候选 Candidate | material_name、unit_price、price_unit、quoted_on、valid_until、tax_mode、freight、spec、evidence_quote、evidence_aligned；候选文本不等于核验事实 |
| 概算 Estimate | project_id、project_revision、as_of、computed_at、currency、status、known_subtotal、total、groups、lines、missing、warnings、dependencies；草稿另有preview与base_revision |

## 容量与失败边界

- 原件最大20 MB；图纸最多100页、1000候选区域；手工区域最多5000点。候选直线边界须闭合且无自交；未知尺度不生成可信数量。
- 本地抽取最多读取前12000字符，最多30候选，截断必须显示；150秒超时，一次一份，返回内容不超过2 MB。固定loopback、固定模型digest；错误、模型变更、无原文、证据无法逐字匹配均明确失败。
- 来源读取仅公共HTTP(S)且80/443端口；逐跳检查地址、不读取本机/私网、不携带账号Cookie、不使用环境代理；每来源30秒最多一次。
- 金额、MOQ、损耗和包装规则由后端负责。前端只展示和提出修改，不独立计算权威金额。
- `null`不等于零；未知或不适用不会因模型文字被覆盖。材料规格与报价规格版本不一致会阻止计价。

## 后续扩展顺序

1. 用真实脱敏报价、技术资料与复杂PDF/DXF建立人工真值集，逐字段统计抽取准确率和纠错成本。
2. 增加来源适配、授权数据API、内容变化差异与人工复查队列；再增加受预算控制的定期采集。
3. 扩展逐页／逐视口尺度、墙面洞口与构造层、DWG合规转换和板材排版。
4. 在有性能证据与项目反馈后扩展跨材料替代与多目标方案建议；继续保留证据、拒绝原因、样板和履约结果。

## P1 选材与预算工作台

实现范围：固定区域材料分配、服务端稳定饰面编号、工作台内属性证据与用户配置要求校核、确定性概算、预算编辑、版本保存，以及 CSV／打印版 HTML 导出。真实工作台从当前工作区已有项目生成快照；合成示例只在 demo 工作区独立创建，与真实工作区隔离。要求校核仅针对用户配置项；没有 CAD hatch 写入、自动法规适用性判断或预算优化求解器。字段、规则和完整交互边界见 [P1 实施约定](implementation-v3/P1-CONTRACT.md)。

| API | 用途与边界 |
|---|---|
| `GET /api/workbenches` | 列出当前工作区工作台；按当前来源状态检查图纸数量有效性。 |
| `POST /api/workbenches` | `{project_id}` 从已有项目建立真实快照；`{demo:true}` 仅在 demo 工作区创建合成示例。 |
| `GET /api/workbenches/{id}` | 返回工作台快照及后端计算的属性检查、采购组概算和材料表。 |
| `POST /api/workbenches/{id}/preview` | 按 `expected_revision` 预览预算、分配、属性证据或要求的修改，不保存。 |
| `PATCH /api/workbenches/{id}` | 按 `expected_revision` 校验并保存草稿为新版本；固定区域数量与来源不可编辑，锁定区域不可换材。 |
| `GET /api/workbenches/{id}/export?format=csv\|html` | 导出当前已保存版本的材料表；HTML 为可打印版。 |

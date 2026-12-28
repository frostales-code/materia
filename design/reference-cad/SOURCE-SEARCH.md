# 建筑平面 CAD 来源核验（2026-10-07）

## 结论

本轮没有找到同时满足“原始建筑平面 DXF、来源与图纸授权可确认、适合本地验收”的样本，因此本目录没有放入 DXF。不要把当前合成矩形 PDF/DXF 或下列候选说成真实专业建筑平面。核验范围限于 QCAD、LibreCAD、ezdxf 的官方 GitHub 项目；这不是全网无此类数据的证明。

## 官方仓库候选与排除原因

### LibreCAD：`Complete-Lib-E.dxf`

- 项目/文件：[LibreCAD 官方仓库文件](https://github.com/LibreCAD/LibreCAD/blob/master/librecad/support/library/plan/architect/Complete-Lib-E.dxf)
- 原始下载地址：[raw 文件](https://raw.githubusercontent.com/LibreCAD/LibreCAD/master/librecad/support/library/plan/architect/Complete-Lib-E.dxf)
- 文件 SHA-256：`177348a24dce79592a4367f6c5a44f2ab572a617deb6a5c53754b9bba9be2691`（Git blob `fd4335eda17b8fe95460c4a2289422c8c42f23a1`，34,044 bytes）
- 项目许可依据：[LibreCAD LICENSE](https://github.com/LibreCAD/LibreCAD/blob/master/LICENSE) 声明 LibreCAD 程序 GPLv2，并说明部分内置资源有独立许可。未发现这个 DXF 的单独作者/来源/许可说明，不能仅凭程序许可证断言图纸可再分发。
- 观察：同目录文件名为浴室洁具、床、椅子、桌、厨房设备等符号；`Complete-Lib-E` 是完整符号库类素材，不是完整建筑平面。
- 用途/限制：若后续确认图纸许可，可用于符号、图层或基础 DXF 读取测试；当前不适合作为房间/墙门窗解析验收图。

### ezdxf：威斯敏斯特宫地理配准轮廓

- 项目/文件：[ezdxf 官方仓库测试文件](https://github.com/mozman/ezdxf/blob/master/tests/test_01_dxf_entities/houses_of_parliament_georeferenced.dxf)
- 原始下载地址：[raw 文件](https://raw.githubusercontent.com/mozman/ezdxf/master/tests/test_01_dxf_entities/houses_of_parliament_georeferenced.dxf)
- 文件 SHA-256：`a892e62134665452eb6bc9dee23ff8f8c68977e866ca67594acd0b2bfd47b109`（Git blob `01ec61a257179f9c0eaf52b54d059b51886c0def`，228,897 bytes）
- 项目许可依据：[ezdxf LICENSE](https://github.com/mozman/ezdxf/blob/master/LICENSE) 为 Manfred Moitzi 的 MIT License；但未找到该测试 DXF 的独立作者或授权说明，故不把仓库代码许可外推为图纸授权。
- 项目内用途证据：[地理数据测试](https://github.com/mozman/ezdxf/blob/master/tests/test_01_dxf_entities/test_135_geo_data.py) 明确称其为 Houses of Parliament 的 outline，并检查 EPSG:27700 地理配准。
- 用途/限制：这是建筑轮廓/地理配准测试夹具，不是有房间、墙、门窗和标注的建筑平面，也没有证据证明其为专业设计/施工图；仅适合作为地理坐标/轮廓读取的候选，且图纸授权待核实。

### QCAD 官方 examples

- [QCAD examples 目录](https://github.com/qcad/qcad/tree/master/examples) 中包含 `calibration.dxf`、`entities.dxf`、`flange.dxf` 等软件示例；浏览到的文件不是建筑房间平面。仓库根许可材料包含 GPL-3.0 例外及 CC-BY 3.0 文本，但本轮未找到满足目标的建筑平面文件，故未下载或记录某个 DXF 的图纸权利结论。

## 后续条件

继续找样本时，先核实具体 DXF 的作者/来源与该文件适用许可，再保存原始字节并记录下载 URL、提交/版本、许可原文链接、SHA-256 和图面内容。验收报告应称其为“公开 CAD 样本”，除非另有文件级证据，不称其为已施工图、专业审查通过或可用于施工的图纸。


补充：后续在 NPS 官方 ParkPlanning 找到并保存了一份适合本地 PDF 读取/渲染验收的公开预备设计平面；来源、公开访问与授权边界见 [NPS-MESA-VERDE-PROVENANCE.md](./NPS-MESA-VERDE-PROVENANCE.md)。它不是开放许可声明。

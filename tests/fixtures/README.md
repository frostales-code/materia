# 合成解析回归样本

`synthetic-vectors.pdf` 为程序生成的双页矩形/文字 PDF；`synthetic-closed.dxf` 为毫米声明、二维闭合/开放/弧段多段线与外部参照的程序生成 DXF。它们只用于确定性解析边界检查，不是实际项目图纸，也不证明房间识别或真实资料准确率。PDF 样本页面坐标单位为 pt；DXF 的声明单位仍须人工确认。

`synthetic-quote.csv` 是浏览器验收用单行合成报价，按名称匹配示例材料与供应商。价格不代表市场情况，只用于验证导入、行号证据、审核和版本变化。

## Slice 2 CAD 识别

`tests/test_cad_recognition_extensive.py` 在 pytest 的 `tmp_path` 或内存中生成测试图纸，不需要额外下载，也不会改写原始样本。DXF-01–32、NUM-01–20、TXT-01–10 和 LYR-01–07 使用 ezdxf 创建实体、图块、图层和不同单位及编码的图纸。PDF-01–09 使用 ReportLab 和 `test_drawing_views.pdf_bytes`，按原始 MediaBox 和旋转后的渲染像素校验位置。IMG-01–04 使用 Pillow 生成不同方向、透明度和尺寸的图片。API-01–17 使用 FastAPI TestClient 与临时数据库，覆盖拒绝、预览、采纳、恢复和导出回读。

在仓库根目录执行 `python -B -m pytest -q -p no:cacheprovider tests/test_cad_recognition_extensive.py`。可用 `-k DXF-24` 单独检查镜像图块。PDF 参数 `page_index` 从 0 开始，导入的单页画布使用本地页码 1。含孔外圈与空洞不参与自动计量。推测单位仅在用户确认或两点校准后参与计量。

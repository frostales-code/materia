from io import BytesIO
import hashlib

from fastapi.testclient import TestClient
from PIL import Image, ImageDraw
import pytest
from reportlab.lib.utils import ImageReader
from reportlab.pdfgen.canvas import Canvas

from server.app import create_app
from server.team_library import load_team_materials
from test_poc_materials import opened


def brochure(layout):
    out = BytesIO()
    pdf = Canvas(out, pagesize=(600, 600), invariant=True)

    def image(x, y, w, h, color):
        pdf.drawImage(ImageReader(Image.new("RGB", (100, 100), color)), x, y, w, h)

    if layout in ("scanned", "render"):
        bitmap = Image.new("RGB", (900, 900), "#426889")
        draw = ImageDraw.Draw(bitmap)
        if layout == "scanned":
            draw.text((45, 30), "CATALOG  |  FINISHES 2026", fill="white")
            draw.text((360, 585), "AX-01   EN 13501-1 A1fl   1.44 m2/box", fill="white")
            draw.rectangle((360, 345, 540, 555), fill="#db5020")
        else:
            draw.polygon([(0, 0), (140, 125), (140, 590), (0, 900)], fill="#8299a5")
            draw.polygon([(0, 900), (140, 590), (760, 590), (900, 900)], fill="#ac8f71")
            draw.polygon([(900, 0), (760, 125), (760, 590), (900, 900)], fill="#d3d2c4")
            draw.rectangle((190, 180, 430, 430), fill="#e6ebee")
            draw.rectangle((500, 470, 735, 565), fill="#db5020")
        pdf.drawImage(ImageReader(bitmap), 0, 0, 600, 600)
        if layout == "render":
            pdf.drawString(25, 555, "Interior installation - living room")
    else:
        for x, y, sku, color, fire, pack in [
            (30, 550, "AX-01", "#e04020", "A1fl", "1.44"),
            (330 if layout != "stacked" else 30, 550 if layout != "stacked" else 275,
             "AX-010", "#2040d0", "Bfl-s1", "2.88"),
        ]:
            pdf.drawString(x, y, "Model: " + sku)
            image(x, y-120, 160, 100, color)
            pdf.drawString(x, y-145, "Size: 600x600 mm")
            if layout not in ("cross", "unmatched"):
                pdf.drawString(x, y-165, "EN 13501-1 " + fire)
                pdf.drawString(x, y-185, pack + " m2/box")
        image(30, 18, 15, 15, "#121212")  # footer logo
        image(30, 39, 170, 2, "#222222")  # printed rule
        image(285, 210, 80, 80, "#ffffff")  # empty swatch placeholder
        if layout in ("cross", "unmatched"):
            pdf.showPage()
            for y, row in [(530, ("Model", "Fire", "Pack m2/box")),
                           (500, ("AX-010", "EN 13501-1 Bfl-s1", "2.88")),
                           (470, ("AX-01", "EN 13501-1 A1fl", "1.44")),
                           (440, ("AX-011", "EN 13501-1 A2fl-s1", "9.99"))]:
                for x, label in zip((30, 190, 430), row):
                    pdf.drawString(x, y, label.replace("AX-", "BX-") if layout == "unmatched" else label)
    pdf.save()
    return out.getvalue()


def preview(client, path, layout):
    raw = brochure(layout)
    response = client.post(path+"/import-batch", data={"dry_run": "true", "review": "true"},
                           files={"file": ("catalog.pdf", raw, "application/pdf")})
    assert response.status_code == 200, response.text
    data = response.json()
    for card in data["items"]:
        assert card["pdfEvidence"]["docSha256"] == hashlib.sha256(raw).hexdigest()
    return data


@pytest.mark.parametrize("layout,kind", [("multi", "multi_sku_page"), ("stacked", "multi_sku_page"),
                                         ("cross", "cross_page_table")])
def test_bound_model_image_fields(tmp_path, layout, kind):
    client, base, _ = opened(tmp_path)
    cards = preview(client, base+"/materials", layout)["items"]
    assert len(cards) == 2
    for card, sku, rgb, fire, pack in zip(cards, ("AX-01", "AX-010"), ("#E04020", "#2040D0"),
                                          ("A1fl", "Bfl-s1"), (1.44, 2.88)):
        e = card["pdfEvidence"]
        assert card["sku"] == sku and e["layoutKind"] == kind
        assert e["page"] == 1 and card["color"] == rgb
        img = Image.open(BytesIO(client.get(card["imageUrl"]).content))
        assert img.getpixel((20, 20)) == tuple(bytes.fromhex(rgb[1:]))
        assert fire in card["fireRating"] and card["packSizeM2"] == pack
        cites = e["fieldCitations"]
        assert cites["spec"]["page"] == cites["sku"]["page"] == 1
        assert cites["fireRating"]["page"] == cites["packSizeM2"]["page"] == (2 if layout == "cross" else 1)
        assert fire in cites["fireRating"]["snippet"] and str(pack) in cites["packSizeM2"]["snippet"]


@pytest.mark.parametrize("layout,kind,status", [("scanned", "scanned_review", "scanned_review"),
                                                ("render", "render_only", "render_crop_suggested")])
def test_review_only(tmp_path, layout, kind, status):
    client, base, _ = opened(tmp_path)
    path = base+"/materials"
    card, = preview(client, path, layout)["items"]
    e = card["pdfEvidence"]
    assert (e["layoutKind"], e["reviewStatus"]) == (kind, status)
    assert card["packSizeM2"] is None and card["fireEvidence"] == "unknown"
    assert not card.get("imageUrl") and not e["fieldCitations"]
    page = client.get(f"{path}/team-pdf/{e['docId']}/page/1.png")
    assert page.status_code == 200 and Image.open(BytesIO(page.content)).format == "PNG"


def test_select_split_recrop_and_reload(tmp_path):
    client, base, study = opened(tmp_path)
    path = base+"/materials"
    review = preview(client, path, "scanned")
    original, = review["items"]
    doc = original["pdfEvidence"]["docId"]
    body = dict(review_id=review["reviewId"], doc_id=doc, page=1, bbox=[.44,.44,.55,.55])
    new = client.post(path+"/pdf/recrop", json=body).json()["card"]
    assert new["id"] != original["id"] and new["color"] == "#DB5020"
    confirm = dict(review_id=review["reviewId"], material_ids=[new["id"]], expected_revision=study["study"]["revision"])
    assert client.post(path+"/pdf/confirm", json={**confirm, "destination":"team"}).json()["saved"]["added"] == 1
    pooled = client.post(path+"/pdf/confirm", json={**confirm, "destination":"pool"}).json()
    revision = pooled["revision"]
    change = dict(doc_id=doc, material_id=new["id"], expected_revision=revision, page=1, bbox=[.1,.1,.3,.3])
    result = client.post(path+"/pdf/recrop", json=change).json()
    assert result["revision"] > revision
    assert result["card"]["color"] == "#426889"
    assert result["card"]["imageUrl"] != new["imageUrl"]
    assert client.post(path+"/pdf/recrop", json=change).status_code == 409
    restarted = TestClient(create_app(tmp_path))
    stored, = load_team_materials(tmp_path, "demo")
    pooled = restarted.get(base).json()["study"]["pool_materials"][new["id"]]
    for card in [stored, pooled]:
        assert card["pdfEvidence"]["bbox"] == change["bbox"]
        assert card["imageUrl"] == result["card"]["imageUrl"]
        assert restarted.get(card["imageUrl"]).status_code == 200


def test_invalid_geometry_and_identifiers(tmp_path):
    client, base, _ = opened(tmp_path)
    path = base+"/materials"
    card, = preview(client, path, "render")["items"]
    doc = card["pdfEvidence"]["docId"]
    body = dict(doc_id=doc, page=1, bbox=[0,0,1,1])
    for bad in (dict(doc_id="../docs"), dict(page=0), dict(page=2), dict(bbox=[False,0,1,1]), dict(bbox=[0,0,2,1]),
                dict(bbox=[.8,0,.4,1]), dict(bbox=[0,.5,1,.5])):
        assert client.post(path+"/pdf/recrop", json={**body, **bad}).status_code == 422
    for tail in ("../page/1.png", "invalid/page/1.png", doc+"/page/0.png", doc+"/page/2.png",
                 doc+"/swatch/not-a-hash.png"):
        assert client.get(path+"/team-pdf/"+tail).status_code in (404,422)

def test_unmatched_table_never_supplies_performance(tmp_path):
    client, base, _ = opened(tmp_path)
    data = preview(client, base+"/materials", "unmatched")
    assert any("未对齐" in w for w in data["warnings"])
    assert len(data["items"]) == 2
    for c in data["items"]:
        assert c["packSizeM2"] is None and c["fireEvidence"] == "unknown"
        assert set(c["pdfEvidence"]["fieldCitations"]) == {"sku", "spec"}

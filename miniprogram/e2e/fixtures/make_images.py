"""Generate the printable label fixtures used by the F90 mini-program E2E.

The fixtures are deliberately ordinary high-contrast images so the real Baidu
OCR service exercises the same upload/recognition path as a field photo.
"""

from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).resolve().parent
FONT = r"C:\Windows\Fonts\msyh.ttc"
FONT_BOLD = r"C:\Windows\Fonts\msyhbd.ttc"


def font(size, bold=False):
    return ImageFont.truetype(FONT_BOLD if bold else FONT, size)


def make_label(path, rows):
    image = Image.new("RGB", (1100, 900), "white")
    draw = ImageDraw.Draw(image)
    ink = (20, 20, 20)
    draw.rectangle((25, 25, 1075, 875), outline=ink, width=4)
    draw.text((60, 45), "船厂吊牌  PALLET LABEL", font=font(44, True), fill=ink)
    draw.line((40, 115, 1060, 115), fill=ink, width=3)
    y = 145
    for key, value in rows:
        draw.text((60, y), f"{key}: {value}", font=font(40), fill=ink)
        y += 64
    image.save(path)


def make_acceptance(path):
    image = Image.new("RGB", (1900, 1150), "white")
    draw = ImageDraw.Draw(image)
    ink = (20, 20, 20)
    draw.rectangle((25, 25, 1875, 1125), outline=ink, width=4)
    draw.text((640, 45), "到货验收单", font=font(50, True), fill=ink)
    headers = [
        ("验收单号", "YS-DEMO-001"),
        ("送货单号", "DN-559368D6"),
        ("供应商", "测试船舶配件有限公司"),
        ("送货人", "王五"),
        ("工程号", "L30559368D6"),
        ("采购员", "李四"),
        ("PO号", "PO-DEMO-001"),
        ("是否加急", "否"),
    ]
    y = 130
    for index, (key, value) in enumerate(headers):
        x = 60 if index % 2 == 0 else 980
        draw.text((x, y), f"{key}: {value}", font=font(38), fill=ink)
        if index % 2 == 1:
            y += 58
    y += 40
    draw.line((40, y - 15, 1860, y - 15), fill=ink, width=2)
    draw.text(
        (60, y),
        "序号 | 物料编码 | 物料名称 | 规格型号 | 单位 | "
        "送货数量 | 合格数量 | 不合格数量 | 不合格原因",
        font=font(34, True),
        fill=ink,
    )
    y += 64
    draw.text(
        (60, y),
        "1 | MAT-L30559368D6 | 舾装件 | S-559368D6 | 件 | 10 | 10 | 0 | 无",
        font=font(34),
        fill=ink,
    )
    y += 64
    draw.text((60, y), "收货人: 张三", font=font(34), fill=ink)
    image.save(path)


def main():
    make_label(
        HERE / "label-H9909-1-3.png",
        [
            ("船号", "H9909"),
            ("工程号", "H9909"),
            ("制作图号", "D-001"),
            ("厂家名称", "测试船舶配件有限公司"),
            ("物料编码", "MAT-B09-EVID"),
            ("品名", "舷梯支架"),
            ("规格型号", "S-B09-EVID"),
            ("批次号", "BATCH-B09-EVID"),
            ("托盘后缀", "1-3"),
            ("托盘号", "FP-B09-003"),
            ("数量", "12 件"),
        ],
    )
    make_label(
        HERE / "label-H9909-mismatch.png",
        [
            ("船号", "H9909"),
            ("工程号", "H9909"),
            ("制作图号", "D-001"),
            ("厂家名称", "测试船舶配件有限公司"),
            ("物料编码", "MAT-WRONG"),
            ("品名", "舷梯支架"),
            ("规格型号", "S-B09-EVID"),
            ("批次号", "BATCH-B09-EVID"),
            ("托盘后缀", "1-3"),
            ("托盘号", "FP-B09-003"),
            ("数量", "12 件"),
        ],
    )
    for suffix, pallet_no in (("1-1", "FP-B41-001"), ("1-2", "FP-B41-002")):
        make_label(
            HERE / f"label-H415E5CF-{suffix}.png",
            [
                ("船号", "H415E5CF"),
                ("制作图号", "D-001"),
                ("厂家名称", "测试船舶配件有限公司"),
                ("物料编码", "MAT-B41-EVID"),
                ("品名", "船用支架"),
                ("规格型号", "S-B41"),
                ("批次号", "H415E5CF-BATCH-1"),
                ("托盘后缀", suffix),
                ("托盘号", pallet_no),
                ("数量", "4 件"),
            ],
        )
    make_acceptance(HERE / "acceptance-DN-559368D6.png")


if __name__ == "__main__":
    main()
    print("generated fixtures in", HERE)

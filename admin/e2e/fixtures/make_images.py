from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).resolve().parent

FONT = r"C:\Windows\Fonts\msyh.ttc"
FONT_BOLD = r"C:\Windows\Fonts\msyhbd.ttc"


def font(size, bold=False):
    return ImageFont.truetype(FONT_BOLD if bold else FONT, size)


def make_label(path):
    img = Image.new("RGB", (1100, 900), "white")
    draw = ImageDraw.Draw(img)
    ink = (20, 20, 20)
    draw.rectangle((25, 25, 1075, 875), outline=ink, width=4)
    draw.text((60, 45), "船厂吊牌  PALLET LABEL", font=font(44, True), fill=ink)
    draw.line((40, 115, 1060, 115), fill=ink, width=3)
    rows = [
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
    ]
    y = 145
    for key, value in rows:
        draw.text((60, y), f"{key}: {value}", font=font(40), fill=ink)
        y += 64
    img.save(path)


if __name__ == "__main__":
    make_label(str(HERE / "label-H9909-1-3.png"))
    print("done")

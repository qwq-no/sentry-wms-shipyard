"""B189 outbound dispatch-note XLSX export (real import/confirmation data)."""

from __future__ import annotations

from datetime import date, datetime, timezone
from decimal import Decimal
from io import BytesIO
import re
import time
from urllib.parse import unquote
from zipfile import ZipFile
from zoneinfo import ZoneInfo

import pytest
from openpyxl import load_workbook

from services.shipyard import prewarehouse_outbound_dispatch_note as dispatch_note
from tests.shipyard import test_prewarehouse_drawing_counting as drawing
from tests.shipyard import test_prewarehouse_outbound as outbound
from tests.shipyard import test_prewarehouse_outbound_import as outbound_import

BASE = "/api/shipyard/prewarehouse/outbound-orders"
DISPATCH_DATE = date(2026, 12, 28)
TITLE = "启东前置仓发货单"
HEADERS = ["序号", "工程号", "托盘号", "物资描述", "数量", "单位", "保管员", "备注"]
TOP_MERGES = {"B1:C1", "B2:C2", "D1:G2", "H1:I1", "H2:I2"}


def _url(order_id):
    return f"{BASE}/{order_id}/dispatch-note"


def _download(client, headers, order_id):
    return client.get(_url(order_id), headers=headers)


def _loaded(content):
    workbook = load_workbook(BytesIO(content), data_only=False)
    return workbook, workbook.active


def _sheet_xml(content):
    with ZipFile(BytesIO(content)) as archive:
        return archive.read("xl/worksheets/sheet1.xml").decode("utf-8")


def _style_signature(cell):
    font = cell.font
    fill = cell.fill
    alignment = cell.alignment
    border = cell.border
    return (
        font.name,
        font.sz,
        font.b,
        font.i,
        font.color.type if font.color else None,
        font.color.rgb if font.color and font.color.type == "rgb" else None,
        fill.fill_type,
        fill.fgColor.type,
        fill.fgColor.rgb if fill.fgColor.type == "rgb" else None,
        alignment.horizontal,
        alignment.vertical,
        alignment.wrap_text,
        border.left.style,
        border.right.style,
        border.top.style,
        border.bottom.style,
        cell.number_format,
    )


def _state_digests():
    """Digest every shipyard table plus audit_log row-for-row in this tx."""
    table_rows = drawing._sql_all(
        """
        SELECT tablename
          FROM pg_tables
         WHERE schemaname = 'public'
           AND (tablename LIKE 'shipyard_%' OR tablename = 'audit_log')
         ORDER BY tablename
        """
    )
    digests = {}
    for (table,) in table_rows:
        row = drawing._sql_one(
            f"""
            SELECT md5(coalesce(string_agg(t::text, chr(10) ORDER BY t::text), ''))
              FROM "{table}" t
            """  # noqa: S608 - names come from pg_tables, not request input
        )
        digests[table] = row[0]
    return digests


def _manual_completed_order(client, headers, *, source_document_no=None):
    created = outbound._create_ok(
        client,
        headers,
        lines=[
            outbound._line(
                ship_no="H-OUT",
                pallet_no="P-1",
                material_spec="规格甲",
                requested_quantity="2",
            )
        ],
        source_document_no=source_document_no,
    )
    order_id = created["order_id"]
    line = created["lines"][0]
    photo = outbound._upload_ok(client, headers, order_id)
    confirmed = outbound._confirm_ok(
        client,
        headers,
        order_id,
        line["line_id"],
        photos=[photo["photo_id"]],
        mode="PALLET",
    )
    assert confirmed["status"] == "COMPLETED"
    assert confirmed["lines"][0]["fulfilled_quantity"] == "11.0000"
    return confirmed


def _row(*, ship_no="H-OUT", pallet_no, spec, quantity, unit, keeper, remark, seq=1):
    return outbound_import._row(
        序号=seq,
        工程号=ship_no,
        托盘号=pallet_no,
        物资描述=spec,
        数量=quantity,
        单位=unit,
        保管员=keeper,
        备注=remark,
    )


def test_clean_template_asset_layout_and_no_sample_pii():
    template_path = dispatch_note.TEMPLATE_PATH
    assert template_path == (
        dispatch_note.Path(dispatch_note.__file__).resolve().parents[2]
        / "templates"
        / "prewarehouse_outbound_dispatch_note.xlsx"
    )
    raw = template_path.read_bytes()
    workbook, worksheet = _loaded(raw)
    assert workbook.sheetnames == ["发货单"]
    assert worksheet.max_row == 10 and worksheet.max_column == 9
    assert {str(rng) for rng in worksheet.merged_cells.ranges} == {
        *TOP_MERGES,
        "B5:I8",
        "B9:I10",
    }

    nonempty = {
        cell.coordinate: cell.value
        for row in worksheet.iter_rows()
        for cell in row
        if cell.value is not None
    }
    # Only labels/title/footer: neither sample row, sample date, document no
    # nor customer name/phone can be present anywhere in the shipped asset.
    assert set(nonempty) == {
        "B1",
        "D1",
        "H1",
        "B3",
        "C3",
        "D3",
        "E3",
        "F3",
        "G3",
        "H3",
        "I3",
        "B5",
        "B9",
    }
    assert nonempty["B1"] == "发放日期"
    assert nonempty["D1"] == TITLE
    assert nonempty["H1"] == "单号"
    assert [nonempty[cell.coordinate] for cell in worksheet[3][1:9]] == HEADERS
    footer_top = nonempty["B5"]
    footer_date = nonempty["B9"]
    assert isinstance(footer_top, str) and isinstance(footer_date, str)
    for label in ("前置仓信息员", "前置仓保管员", "接收人"):
        assert label in footer_top
    assert footer_date.count("日期") == 3
    # Apart from the generic signature/date captions there is nothing in
    # either footer (no prefilled person, phone, real document or date).
    assert not re.sub(
        r"[：:\s]|前置仓信息员|前置仓保管员|接收人", "", footer_top
    )
    assert not re.sub(r"[：:\s]|日期", "", footer_date)
    for value in nonempty.values():
        if isinstance(value, str):
            assert re.search(r"(?<!\d)\d{7,}(?!\d)", value) is None
        assert not (isinstance(value, str) and value.startswith("="))
    assert not worksheet._comments
    assert not worksheet.data_validations.dataValidation
    assert all(cell.data_type != "f" for row in worksheet.iter_rows() for cell in row)
    with ZipFile(BytesIO(raw)) as archive:
        names = archive.namelist()
        core = archive.read("docProps/core.xml")
        assert b"<dc:creator>Sentry WMS</dc:creator>" in core
        assert b"<cp:lastModifiedBy>Sentry WMS</cp:lastModifiedBy>" in core
        assert b"2026-12-28T00:00:00Z" in core
        assert not any(
            "comment" in name.lower()
            or "externalLink" in name
            or "drawing" in name.lower()
            for name in names
        )
        assert len([name for name in names if name.startswith("xl/worksheets/sheet")]) == 1
        sheet_xml = archive.read("xl/worksheets/sheet1.xml")
        inline_texts = re.findall(rb"<t[^>]*>(.*?)</t>", sheet_xml)
        assert inline_texts
        assert all(
            re.search(rb"(?<!\d)\d{7,}(?!\d)", value) is None
            for value in inline_texts
        )

    assert worksheet.column_dimensions["B"].width == 5.25
    assert worksheet.column_dimensions["E"].width == 24.875
    assert worksheet.column_dimensions["I"].width == 25.625
    assert worksheet["D1"].font.sz == 20
    assert worksheet["D1"].font.b is True
    assert worksheet["B3"].border.left.style == "thin"
    assert worksheet["B5"].border.left.style == "thin"
    assert worksheet["B5"].font.name == "微软雅黑"
    workbook.close()


@pytest.mark.parametrize("line_count", [0, 1, 5, 60])
def test_helper_relocates_footer_once_for_zero_one_many_and_over_page_rows(
    line_count,
):
    lines = [
        {
            "line_no": index + 1,
            "ship_no": f"H-MANY-{index + 1}",
            "pallet_no": f"P-{index + 1}" if index % 2 else None,
            "material_spec": None if index % 3 == 0 else f"规格-{index + 1}",
            "fulfilled_quantity": Decimal(str(index + 1)) + Decimal("0.25"),
            "unit": "件" if index % 2 else None,
            "keeper": f"合成保管员{index + 1}",
            "remark": f"合成备注{index + 1}",
        }
        for index in range(line_count)
    ]
    content = dispatch_note.build_prewarehouse_outbound_dispatch_note(
        order_id="11111111-1111-1111-1111-111111111111",
        source_document_no="B189-辅助函数-01",
        lines=lines,
        dispatch_date=DISPATCH_DATE,
    )
    workbook, worksheet = _loaded(content)
    footer_start = 4 + line_count
    assert worksheet.max_row == footer_start + 5
    assert worksheet.max_column == 9
    assert {str(rng) for rng in worksheet.merged_cells.ranges} == {
        *TOP_MERGES,
        f"B{footer_start}:I{footer_start + 3}",
        f"B{footer_start + 4}:I{footer_start + 5}",
    }
    assert worksheet.cell(2, 2).value.date() == DISPATCH_DATE
    assert worksheet.cell(2, 8).value == "B189-辅助函数-01"
    for index, line in enumerate(lines):
        row = 4 + index
        assert worksheet.cell(row, 2).value == line["line_no"]
        assert worksheet.cell(row, 3).value == line["ship_no"]
        assert worksheet.cell(row, 4).value == line["pallet_no"]
        assert worksheet.cell(row, 5).value == line["material_spec"]
        assert Decimal(str(worksheet.cell(row, 6).value)) == Decimal(
            line["fulfilled_quantity"]
        )
        assert worksheet.cell(row, 7).value == line["unit"]
        assert worksheet.cell(row, 8).value == line["keeper"]
        assert worksheet.cell(row, 9).value == line["remark"]
    assert "前置仓信息员" in worksheet.cell(footer_start, 2).value
    assert worksheet.cell(footer_start + 4, 2).value.count("日期") == 3
    if line_count:
        assert worksheet.cell(footer_start - 1, 3).value == lines[-1]["ship_no"]
    # No footer component remains in the old template position or appears twice.
    all_text = [
        cell.value
        for row in worksheet.iter_rows()
        for cell in row
        if isinstance(cell.value, str)
    ]
    assert sum("前置仓信息员" in value for value in all_text) == 1
    assert sum(value.count("日期：") for value in all_text) == 3
    workbook.close()


def test_helper_preserves_styles_text_and_full_decimal_precision_without_formulas():
    lines = [
        {
            "line_no": 1,
            "ship_no": "=1+1",
            "pallet_no": "+SUM(A1:A2)",
            "material_spec": "-1+2",
            "fulfilled_quantity": "99999999999999.9999",
            "unit": "@A1",
            "keeper": "=HYPERLINK(\"http://example.invalid\",\"x\")",
            "remark": "+cmd|' /C calc'!A0",
        }
    ]
    content = dispatch_note.build_prewarehouse_outbound_dispatch_note(
        order_id="11111111-1111-1111-1111-111111111111",
        source_document_no="=1+1",
        lines=lines,
        dispatch_date=DISPATCH_DATE,
    )
    workbook, worksheet = _loaded(content)
    for column, expected in (
        (3, lines[0]["ship_no"]),
        (4, lines[0]["pallet_no"]),
        (5, lines[0]["material_spec"]),
        (7, lines[0]["unit"]),
        (8, lines[0]["keeper"]),
        (9, lines[0]["remark"]),
    ):
        assert worksheet.cell(4, column).value == expected
        assert worksheet.cell(4, column).data_type == "s"
    assert worksheet.cell(2, 8).value == "=1+1"
    assert worksheet.cell(2, 8).data_type == "s"
    xml = _sheet_xml(content)
    assert re.search(r"<f(?:\s|>|/)", xml) is None
    assert "<v>99999999999999.9999</v>" in xml
    assert "=1+1" in xml and "=HYPERLINK" in xml

    # For one untouched row the helper's fonts, fills, borders, alignment and
    # number formats are identical to the clean template.
    template_wb, template_ws = _loaded(dispatch_note.TEMPLATE_PATH.read_bytes())
    for row in [1, 2, 3, *range(5, 11)]:
        for column in range(1, 10):
            assert _style_signature(worksheet.cell(row, column)) == _style_signature(
                template_ws.cell(row, column)
            ), (row, column)
    workbook.close()
    template_wb.close()

    for value, expected in [
        ("12.3400", "12.34"),
        ("7.0000", "7"),
        ("0.0001", "0.0001"),
        ("0.0000", "0"),
        (Decimal("-0.0000"), "0"),
        (Decimal("0.3000"), "0.3"),
        (12, "12"),
    ]:
        assert dispatch_note._normalized_fulfilled_quantity(value) == expected
        built = dispatch_note.build_prewarehouse_outbound_dispatch_note(
            order_id="11111111-1111-1111-1111-111111111111",
            source_document_no="B189-数量",
            lines=[{**lines[0], "fulfilled_quantity": value}],
            dispatch_date=DISPATCH_DATE,
        )
        assert re.search(
            rf'<c r="F4"[^>]* t="n"><v>{re.escape(expected)}</v></c>',
            _sheet_xml(built),
        )
    with pytest.raises(ValueError):
        dispatch_note._normalized_fulfilled_quantity(1.25)


def test_filename_sanitization_and_rfc5987_header():
    hostile = "../发货 单:01\\evil\r\nX-Injected: yes"
    name = dispatch_note.dispatch_note_file_name(
        order_id="11111111-1111-1111-1111-111111111111",
        source_document_no=hostile,
    )
    assert name.startswith("发货单_") and name.endswith(".xlsx")
    label = name[len("发货单_") : -len(".xlsx")]
    assert label and "/" not in label and "\\" not in label and ":" not in label
    assert "\r" not in label and "\n" not in label
    assert ".." not in label and not label.startswith(".")
    assert "发货" in label and "01" in label and "X-Injected" in label
    assert dispatch_note.dispatch_note_file_name(
        order_id="11111111-1111-1111-1111-111111111111",
        source_document_no="   ",
    ) == "发货单_11111111-1111-1111-1111-111111111111.xlsx"


def test_dispatch_date_uses_asia_shanghai_calendar_day_at_utc_boundary(monkeypatch):
    class FrozenDateTime(datetime):
        @classmethod
        def now(cls, tz=None):
            instant = datetime(2026, 12, 28, 16, 30, tzinfo=timezone.utc)
            return instant if tz is None else instant.astimezone(tz)

    monkeypatch.setattr(dispatch_note, "datetime", FrozenDateTime)
    assert dispatch_note._shanghai_today() == date(2026, 12, 29)
    content = dispatch_note.build_prewarehouse_outbound_dispatch_note(
        order_id="11111111-1111-1111-1111-111111111111",
        source_document_no="B189-跨日",
        lines=[
            {
                "line_no": 1,
                "ship_no": "H-DAY",
                "pallet_no": None,
                "material_spec": None,
                "fulfilled_quantity": "1",
                "unit": None,
                "keeper": None,
                "remark": None,
            }
        ],
    )
    _workbook, worksheet = _loaded(content)
    assert worksheet["B2"].value.date() == date(2026, 12, 29)


def test_real_import_confirmed_multiline_export_values_order_footer_readonly_and_repeat(
    client, auth_headers, monkeypatch
):
    monkeypatch.setattr(dispatch_note, "_shanghai_today", lambda: DISPATCH_DATE)
    outbound._seed_standard_stock(client, auth_headers)
    source_no = "  B189 整单/01:甲  "
    rows = [
        _row(
            pallet_no="P-1",
            spec="规格甲",
            quantity="2.5",
            unit="件",
            keeper="合成保管员甲",
            remark="合成备注甲",
            seq=1,
        ),
        _row(
            pallet_no="P-2",
            spec="   ",
            quantity="6.9999",
            unit="套",
            keeper="合成保管员乙",
            remark="合成备注乙",
            seq=2,
        ),
        _row(
            pallet_no="P-SPEC-ONLY",
            spec="规格甲",
            quantity="5",
            unit="只",
            keeper="合成保管员丙",
            remark="合成备注丙",
            seq=3,
        ),
    ]
    content = outbound_import._xlsx(rows, source_document_no=source_no)
    uploaded = outbound_import._upload_ok(client, auth_headers, content)
    confirmed_import = outbound_import._confirm_ok(
        client, auth_headers, uploaded["import_id"]
    )
    order = confirmed_import["order"]
    order_id = order["order_id"]
    assert order["source_document_no"] == "B189 整单/01:甲"
    assert order["status"] == "PENDING"
    first, second, third = order["lines"]
    assert [line["line_no"] for line in order["lines"]] == [1, 2, 3]
    assert second["material_spec"] is None

    # Line 1: whole pallet P-1 (8×甲+3×乙=11) despite only 2.5 requested.
    photo = outbound._upload_ok(client, auth_headers, order_id, name="b189-1.png")
    after_first = outbound._confirm_ok(
        client,
        auth_headers,
        order_id,
        first["line_id"],
        photos=[photo["photo_id"]],
        mode="PALLET",
    )
    assert after_first["lines"][0]["fulfilled_quantity"] == "11.0000"
    assert after_first["lines"][0]["status"] == "COMPLETED"
    assert after_first["status"] == "PARTIAL"

    # Line 2: whole pallet P-2 =7, 0.0001 more than requested; NULL spec line.
    photo = outbound._upload_ok(client, auth_headers, order_id, name="b189-2.png")
    after_second = outbound._confirm_ok(
        client,
        auth_headers,
        order_id,
        second["line_id"],
        photos=[photo["photo_id"]],
        mode="PALLET",
    )
    assert after_second["lines"][1]["fulfilled_quantity"] == "7.0000"
    assert after_second["lines"][1]["material_spec"] is None
    assert after_second["lines"][1]["status"] == "COMPLETED"
    assert after_second["status"] == "PARTIAL"

    # Line 3: SPEC confirmation completes from the remaining DRAWING+MANUAL
    # stock (4+1 of requested 5).
    candidates = outbound._candidates_ok(
        client, auth_headers, order_id, third["line_id"]
    )
    assert candidates["mode"] == "SPEC"
    remaining = Decimal("5")
    allocations = []
    for candidate in candidates["candidates"]:
        take = min(remaining, Decimal(candidate["remaining_quantity"]))
        if take <= 0:
            continue
        allocations.append(
            {
                "object_id": candidate["object_id"],
                "material_spec": candidate["material_spec"],
                "quantity": format(take, "f"),
            }
        )
        remaining -= take
        if remaining == 0:
            break
    assert remaining == 0 and allocations
    photo = outbound._upload_ok(client, auth_headers, order_id, name="b189-3.png")
    completed = outbound._confirm_ok(
        client,
        auth_headers,
        order_id,
        third["line_id"],
        photos=[photo["photo_id"]],
        mode="SPEC",
        allocations=allocations,
    )
    assert completed["status"] == "COMPLETED"
    assert [line["status"] for line in completed["lines"]] == ["COMPLETED"] * 3
    assert [line["fulfilled_quantity"] for line in completed["lines"]] == [
        "11.0000",
        "7.0000",
        "5.0000",
    ]

    # Swap line numbers away from insertion order: the export must order and
    # number rows by the stored line_no, not by line_id/history/insertion.
    drawing._sql_exec(
        """
        UPDATE shipyard_prewarehouse_outbound_order_lines
           SET line_no = CASE line_id
               WHEN %s::uuid THEN 30
               WHEN %s::uuid THEN 10
               WHEN %s::uuid THEN 20
           END
         WHERE order_id = %s::uuid
        """,
        (
            first["line_id"],
            second["line_id"],
            third["line_id"],
            order_id,
        ),
    )
    sorted_detail = outbound._detail_ok(client, auth_headers, order_id)
    assert [line["line_no"] for line in sorted_detail["lines"]] == [10, 20, 30]

    before = _state_digests()
    response = _download(client, auth_headers, order_id)
    assert response.status_code == 200, response.get_data(as_text=True)[:500]
    assert response.headers["Content-Type"] == dispatch_note.XLSX_CONTENT_TYPE
    assert response.headers["Content-Disposition"].startswith("attachment;")
    assert "filename*=UTF-8''" in response.headers["Content-Disposition"]
    match = re.search(
        r"filename\*=UTF-8''([^;]+)", response.headers["Content-Disposition"]
    )
    assert match is not None
    decoded_name = unquote(match.group(1))
    assert decoded_name == dispatch_note.dispatch_note_file_name(
        order_id=order_id, source_document_no=order["source_document_no"]
    )
    assert decoded_name.startswith("发货单_B189_整单_01_甲")
    assert unquote(match.group(1)).endswith(".xlsx")
    assert "/" not in decoded_name.replace("发货单_", "", 1)
    assert response.headers["Content-Length"] == str(len(response.data))

    workbook, worksheet = _loaded(response.data)
    assert workbook.sheetnames == ["发货单"]
    assert worksheet["B2"].value.date() == DISPATCH_DATE
    assert worksheet["H2"].value == "B189 整单/01:甲"
    assert worksheet["H2"].data_type == "s"
    assert [worksheet.cell(3, column).value for column in range(2, 10)] == HEADERS
    assert worksheet.max_row == 12 and worksheet.max_column == 9
    assert {str(rng) for rng in worksheet.merged_cells.ranges} == {
        *TOP_MERGES,
        "B7:I10",
        "B11:I12",
    }

    # Sorted by the stored line_no 10/20/30: old line2, old line3, old line1.
    expected_rows = [
        (
            10,
            second["line_id"],
            "H-OUT",
            "P-2",
            None,
            Decimal("7"),
            "套",
            "合成保管员乙",
            "合成备注乙",
        ),
        (
            20,
            third["line_id"],
            "H-OUT",
            "P-SPEC-ONLY",
            "规格甲",
            Decimal("5"),
            "只",
            "合成保管员丙",
            "合成备注丙",
        ),
        (
            30,
            first["line_id"],
            "H-OUT",
            "P-1",
            "规格甲",
            Decimal("11"),
            "件",
            "合成保管员甲",
            "合成备注甲",
        ),
    ]
    original_lines = {line["line_id"]: line for line in completed["lines"]}
    for offset, expected in enumerate(expected_rows):
        row = 4 + offset
        line_no, line_id, ship, pallet, spec, qty, unit, keeper, remark = expected
        original = original_lines[line_id]
        assert original["fulfilled_quantity"] == f"{qty:.4f}"
        assert original["requested_quantity"] != original["fulfilled_quantity"] or line_id == third["line_id"]
        assert worksheet.cell(row, 2).value == line_no
        assert worksheet.cell(row, 3).value == ship
        assert worksheet.cell(row, 4).value == pallet
        assert worksheet.cell(row, 5).value == spec
        assert Decimal(str(worksheet.cell(row, 6).value)) == qty
        assert worksheet.cell(row, 7).value == unit
        assert worksheet.cell(row, 8).value == keeper
        assert worksheet.cell(row, 9).value == remark
    assert "前置仓信息员" in worksheet["B7"].value
    assert "前置仓保管员" in worksheet["B7"].value
    assert "接收人" in worksheet["B7"].value
    assert worksheet["B11"].value.count("日期") == 3
    assert worksheet.row_dimensions[4].height == 30
    assert worksheet.row_dimensions[7].height == 9.75
    workbook.close()

    after = _state_digests()
    assert after == before
    assert "audit_log" in after

    # Advance past a wall-clock second: openpyxl would otherwise stamp a new
    # dcterms:modified and make the repeated download differ.
    time.sleep(1.05)
    repeated = _download(client, auth_headers, order_id)
    assert repeated.status_code == 200
    assert repeated.data == response.data
    assert repeated.headers["Content-Disposition"] == response.headers["Content-Disposition"]
    assert _state_digests() == before


def test_manual_completed_order_leaves_import_fields_blank_and_uses_uuid_document_no(
    client, auth_headers, monkeypatch
):
    monkeypatch.setattr(dispatch_note, "_shanghai_today", lambda: DISPATCH_DATE)
    outbound._seed_standard_stock(client, auth_headers)
    completed = _manual_completed_order(client, auth_headers)
    order_id = completed["order_id"]
    response = _download(client, auth_headers, order_id)
    assert response.status_code == 200
    workbook, worksheet = _loaded(response.data)
    assert worksheet["H2"].value == order_id
    assert [worksheet.cell(4, 2).value, worksheet.cell(4, 3).value] == [1, "H-OUT"]
    assert Decimal(str(worksheet.cell(4, 6).value)) == Decimal("11")
    assert [worksheet.cell(4, column).value for column in (7, 8, 9)] == [
        None,
        None,
        None,
    ]
    assert str(worksheet["B5"].value).find("前置仓信息员") >= 0
    match = re.search(
        r"filename\*=UTF-8''([^;]+)", response.headers["Content-Disposition"]
    )
    assert match is not None
    assert unquote(match.group(1)) == f"发货单_{order_id}.xlsx"
    workbook.close()


def test_permissions_page_warehouse_scope_unknown_and_invalid_uuid(
    client, auth_headers, app
):
    outbound._seed_standard_stock(client, auth_headers)
    completed = _manual_completed_order(client, auth_headers)
    order_id = completed["order_id"]
    outbound_user = drawing._create_role_user(
        client,
        auth_headers,
        role="OUTBOUND",
        page_keys=["shipyard-outbound"],
        warehouse_ids=[1],
    )
    manager = drawing._create_role_user(
        client,
        auth_headers,
        role="SHIPYARD_MANAGER",
        page_keys=["shipyard-outbound"],
        warehouse_ids=[1],
    )
    viewer = drawing._create_role_user(
        client,
        auth_headers,
        role="VIEWER",
        page_keys=["shipyard-outbound"],
        warehouse_ids=[1],
    )
    receiver = drawing._create_role_user(
        client,
        auth_headers,
        role="RECEIVER",
        page_keys=["shipyard-outbound"],
        warehouse_ids=[1],
    )
    no_page = drawing._create_role_user(
        client,
        auth_headers,
        role="OUTBOUND",
        page_keys=[],
        warehouse_ids=[1],
    )
    wrong_page = drawing._create_role_user(
        client,
        auth_headers,
        role="OUTBOUND",
        page_keys=["inbound"],
        warehouse_ids=[1],
    )
    scoped_other = drawing._create_role_user(
        client,
        auth_headers,
        role="VIEWER",
        page_keys=["shipyard-outbound"],
        warehouse_ids=[2],
    )
    for reader in (outbound_user, manager, viewer, receiver):
        response = _download(client, reader, order_id)
        assert response.status_code == 200
        assert response.mimetype == dispatch_note.XLSX_CONTENT_TYPE

    for blocked in (no_page, wrong_page):
        response = _download(client, blocked, order_id)
        assert response.status_code == 403
        assert response.get_json() == {
            "error": "Permission denied",
            "page_key": "shipyard-outbound",
        }
    anonymous = app.test_client().get(_url(order_id))
    assert anonymous.status_code == 401

    denied_body = {"error": "Access denied for this warehouse"}
    missing_id = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
    for response in (
        _download(client, scoped_other, order_id),
        _download(client, scoped_other, missing_id),
    ):
        assert response.status_code == 403
        assert response.get_json() == denied_body
    for response in (
        _download(client, auth_headers, missing_id),
        _download(client, auth_headers, "not-a-uuid"),
    ):
        assert response.status_code == 404
    missing = _download(client, auth_headers, missing_id)
    assert missing.get_json()["error"] == "prewarehouse_outbound_not_found"


def test_pending_partial_and_empty_or_unfinished_completed_orders_are_409(
    client, auth_headers
):
    outbound._seed_standard_stock(client, auth_headers)
    created = outbound._create_ok(
        client,
        auth_headers,
        lines=[
            outbound._line(
                ship_no="H-OUT",
                pallet_no="P-1",
                material_spec="规格甲",
                requested_quantity="20",
            )
        ],
    )
    order_id = created["order_id"]

    def assert_not_completed(response):
        assert response.status_code == 409, response.get_data(as_text=True)[:500]
        body = response.get_json()
        assert body["error"] == "prewarehouse_outbound_conflict"
        assert body["reason"] == "ORDER_NOT_COMPLETED"
        assert isinstance(body["message"], str) and body["message"]
        assert response.mimetype == "application/json"
        return body

    assert_not_completed(_download(client, auth_headers, order_id))  # PENDING

    photo = outbound._upload_ok(client, auth_headers, order_id)
    partial = outbound._confirm_ok(
        client,
        auth_headers,
        order_id,
        created["lines"][0]["line_id"],
        photos=[photo["photo_id"]],
        mode="PALLET",
    )
    assert partial["status"] == "PARTIAL"
    assert partial["lines"][0]["fulfilled_quantity"] == "11.0000"
    assert partial["lines"][0]["status"] == "PARTIAL"
    assert_not_completed(_download(client, auth_headers, order_id))  # PARTIAL

    # No-line and zero-fulfilled/unfinished-line rows cannot be introduced
    # through the normal API; seed them directly to prove the export gate
    # checks both non-emptiness and every line's completion at read time.
    empty_id = drawing._sql_one(
        """
        INSERT INTO shipyard_prewarehouse_outbound_orders
            (warehouse_id, status, created_by)
        VALUES (1, 'COMPLETED', 'admin')
        RETURNING order_id::text
        """
    )[0]
    assert_not_completed(_download(client, auth_headers, empty_id))  # no lines

    unfinished_id = drawing._sql_one(
        """
        INSERT INTO shipyard_prewarehouse_outbound_orders
            (warehouse_id, status, created_by)
        VALUES (1, 'COMPLETED', 'admin')
        RETURNING order_id::text
        """
    )[0]
    drawing._sql_exec(
        """
        INSERT INTO shipyard_prewarehouse_outbound_order_lines
            (order_id, warehouse_id, line_no, ship_no, pallet_no, material_spec,
             requested_quantity, fulfilled_quantity, status)
        VALUES (%s::uuid, 1, 1, 'H-OUT', 'P-X', '规格甲', 1, 0, 'PENDING')
        """,
        (unfinished_id,),
    )
    assert_not_completed(
        _download(client, auth_headers, unfinished_id)
    )  # order flag COMPLETED, line not completed

    # The same zero-row helper invocation is structurally valid for callers
    # that only render; it is the endpoint's business gate above that returns 409.
    blob = dispatch_note.build_prewarehouse_outbound_dispatch_note(
        order_id=empty_id,
        source_document_no=None,
        lines=[],
        dispatch_date=DISPATCH_DATE,
    )
    workbook, worksheet = _loaded(blob)
    assert worksheet.max_row == 9
    assert "B4:I7" in {str(rng) for rng in worksheet.merged_cells.ranges}
    assert "前置仓信息员" in worksheet["B4"].value
    workbook.close()

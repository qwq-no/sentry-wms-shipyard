"""B189 read-only outbound dispatch note export in the retained customer layout.

The committed template contains only the generic title, column labels and
sign-off footer. Every request renders a fresh workbook from the current order
snapshot and never updates orders, stock, confirmations or audit rows.
"""

from __future__ import annotations

from copy import copy
from datetime import date, datetime
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from io import BytesIO
from pathlib import Path
import re
from typing import Any, Iterable, Mapping
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo
from zoneinfo import ZoneInfo

from openpyxl import load_workbook
from sqlalchemy import text

from services.shipyard.errors import (
    PreWarehouseOutboundConflictError,
    PreWarehouseOutboundNotFoundError,
)

TEMPLATE_PATH = (
    Path(__file__).resolve().parents[2]
    / "templates"
    / "prewarehouse_outbound_dispatch_note.xlsx"
)
XLSX_CONTENT_TYPE = (
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
)

_DATA_START_ROW = 4
_FOOTER_START_ROW = 5
_MAX_COLUMN = 9
_SEQUENCE_COLUMN = 2
_SHIP_COLUMN = 3
_PALLET_COLUMN = 4
_SPEC_COLUMN = 5
_QUANTITY_COLUMN = 6
_UNIT_COLUMN = 7
_KEEPER_COLUMN = 8
_REMARK_COLUMN = 9
_QUANTITY_QUANTUM = Decimal("0.0001")
_SAFE_LABEL_LIMIT = 80
_SHANGHAI = ZoneInfo("Asia/Shanghai")
_FROZEN_DOC_TIMESTAMP = b"2026-12-28T00:00:00Z"

_SNAPSHOT_SQL = text(
    """
    SELECT o.order_id, o.source_document_no, o.status,
           l.line_id, l.line_no, l.ship_no, l.pallet_no, l.material_spec,
           l.fulfilled_quantity, l.status AS line_status,
           r.unit, r.keeper, r.remark
      FROM shipyard_prewarehouse_outbound_orders o
      LEFT JOIN shipyard_prewarehouse_outbound_order_lines l
        ON l.order_id = o.order_id
       AND l.warehouse_id = o.warehouse_id
      LEFT JOIN shipyard_prewarehouse_outbound_import_rows r
        ON r.created_order_line_id = l.line_id
     WHERE o.order_id = :order_id
     ORDER BY l.line_no ASC, l.line_id ASC
    """
)


def _not_completed(message: str = "发货单尚未全部完成，不能导出") -> Exception:
    return PreWarehouseOutboundConflictError(
        message,
        {"reason": "ORDER_NOT_COMPLETED"},
    )


def _shanghai_today() -> date:
    return datetime.now(_SHANGHAI).date()


def _safe_document_label(
    *, order_id: str, source_document_no: str | None
) -> str:
    """Keep a readable document number that is safe in a quoted filename."""
    raw = (
        source_document_no.strip()
        if isinstance(source_document_no, str)
        else ""
    ) or str(order_id)
    cleaned = "".join(
        char if (char.isalnum() or char in "._-") else "_" for char in raw
    )
    cleaned = re.sub(r"_+", "_", cleaned).strip(" ._-")
    if not cleaned:
        cleaned = str(order_id)
    return cleaned[:_SAFE_LABEL_LIMIT]


def dispatch_note_file_name(
    *, order_id: str, source_document_no: str | None
) -> str:
    label = _safe_document_label(
        order_id=order_id,
        source_document_no=source_document_no,
    )
    return f"发货单_{label}.xlsx"


def _normalized_fulfilled_quantity(value: Any) -> str:
    """Return a plain decimal, at most four places, with no float in the path."""
    if value is None or isinstance(value, bool):
        raise ValueError("fulfilled_quantity 必须是有限非负十进制数")
    if isinstance(value, Decimal):
        number = value
    elif isinstance(value, int):
        number = Decimal(value)
    elif isinstance(value, str):
        try:
            number = Decimal(value.strip())
        except InvalidOperation as exc:
            raise ValueError("fulfilled_quantity 必须是有限非负十进制数") from exc
    else:
        raise ValueError("fulfilled_quantity 必须来自 Decimal、整数或十进制字符串")
    if not number.is_finite() or number < 0:
        raise ValueError("fulfilled_quantity 必须是有限非负十进制数")
    quantized = number.quantize(_QUANTITY_QUANTUM, rounding=ROUND_HALF_UP)
    plain = format(quantized, "f")
    if "." in plain:
        plain = plain.rstrip("0").rstrip(".")
    if plain == "-0":
        plain = "0"
    return plain


def _set_text(cell, value: Any) -> None:
    """Write source text as an OOXML string, never as a formula or number."""
    if value is None:
        cell.value = None
        return
    text_value = value if isinstance(value, str) else str(value)
    cell.value = text_value
    # openpyxl guesses data_type='f' for a string beginning with '='.
    # The explicit string type preserves the exact original text without
    # letting Excel evaluate it as a formula.
    cell.data_type = "s"


def _captured_cells(worksheet) -> dict[tuple[int, int], tuple[Any, Any]]:
    return {
        (row, column): (
            worksheet.cell(row, column).value,
            copy(worksheet.cell(row, column)._style),
        )
        for row in range(1, worksheet.max_row + 1)
        for column in range(1, _MAX_COLUMN + 1)
    }


def _stable_core_properties(content: bytes) -> bytes:
    """Remove openpyxl's save-time ``dcterms:modified`` nondeterminism."""
    for tag in (b"created", b"modified"):
        content = re.sub(
            rb"(<dcterms:" + tag + rb"\b[^>]*>)[^<]*(</dcterms:" + tag + rb">)",
            lambda match: match.group(1) + _FROZEN_DOC_TIMESTAMP + match.group(2),
            content,
        )
    return content


def _stable_xlsx_zip(content: bytes) -> bytes:
    """Freeze archive and document timestamps for byte-identical downloads."""
    output = BytesIO()
    with ZipFile(BytesIO(content), "r") as source:
        with ZipFile(output, "w", compression=ZIP_DEFLATED) as target:
            for info in source.infolist():
                frozen = ZipInfo(info.filename, date_time=(2026, 1, 1, 0, 0, 0))
                frozen.compress_type = ZIP_DEFLATED
                frozen.external_attr = info.external_attr
                payload = source.read(info.filename)
                if info.filename == "docProps/core.xml":
                    payload = _stable_core_properties(payload)
                target.writestr(frozen, payload)
    return output.getvalue()


def build_prewarehouse_outbound_dispatch_note(
    *,
    order_id: str,
    source_document_no: str | None,
    lines: Iterable[Mapping[str, Any]],
    dispatch_date: date | None = None,
) -> bytes:
    """Render an xlsx for the given completed order lines.

    The caller is responsible for the completed/non-empty business gate; this
    pure helper still supports zero rows so the footer relocation is complete.
    """
    line_list = list(lines)
    workbook = load_workbook(BytesIO(TEMPLATE_PATH.read_bytes()))
    worksheet = workbook.active
    if worksheet.title != "发货单" or worksheet.max_column != _MAX_COLUMN:
        raise RuntimeError("B189 发货单模板结构不符")
    template_last_row = worksheet.max_row
    saved_cells = _captured_cells(worksheet)
    saved_merges = [
        (
            merged.min_row,
            merged.min_col,
            merged.max_row,
            merged.max_col,
        )
        for merged in worksheet.merged_cells.ranges
    ]
    saved_heights = {
        row: dimension.height
        for row, dimension in worksheet.row_dimensions.items()
        if dimension.height is not None
    }

    for merged in list(worksheet.merged_cells.ranges):
        worksheet.unmerge_cells(str(merged))
    worksheet._cells.clear()
    worksheet._current_row = 0
    worksheet.row_dimensions.clear()

    footer_shift = len(line_list) - 1
    target_last_row = template_last_row + footer_shift

    def put(row: int, column: int, *, style=None, value=None, is_text=False):
        cell = worksheet.cell(row, column)
        if style is not None:
            cell._style = copy(style)
        if is_text:
            _set_text(cell, value)
        else:
            cell.value = value
        return cell

    # Title/meta/header rows. Row 2 is blank in the template; fill its date
    # and document-number cells after restoring the styles.
    for row in range(1, _DATA_START_ROW):
        for column in range(1, _MAX_COLUMN + 1):
            value, style = saved_cells[(row, column)]
            put(row, column, style=style, value=value)
        if row in saved_heights:
            worksheet.row_dimensions[row].height = saved_heights[row]

    document_number = (
        source_document_no.strip()
        if isinstance(source_document_no, str)
        else ""
    ) or str(order_id)
    date_cell = worksheet.cell(2, 2)
    date_cell.value = dispatch_date or _shanghai_today()
    _set_text(worksheet.cell(2, 8), document_number)

    # Data rows repeat the one blank styled template row.
    for index, line in enumerate(line_list):
        row = _DATA_START_ROW + index
        for column in range(1, _MAX_COLUMN + 1):
            _value, style = saved_cells[(_DATA_START_ROW, column)]
            put(row, column, style=style)
        worksheet.cell(row, _SEQUENCE_COLUMN).value = int(line["line_no"])
        _set_text(worksheet.cell(row, _SHIP_COLUMN), line.get("ship_no"))
        _set_text(worksheet.cell(row, _PALLET_COLUMN), line.get("pallet_no"))
        _set_text(worksheet.cell(row, _SPEC_COLUMN), line.get("material_spec"))
        quantity_cell = worksheet.cell(row, _QUANTITY_COLUMN)
        # A Decimal handed directly to openpyxl goes through ``%.16g`` and
        # loses precision above 15 significant digits. Assign the normalized
        # decimal text with an explicit numeric OOXML type instead: the XML
        # then contains the exact decimal and Excel still treats it as a number.
        quantity_cell.value = _normalized_fulfilled_quantity(
            line.get("fulfilled_quantity")
        )
        quantity_cell.data_type = "n"
        _set_text(worksheet.cell(row, _UNIT_COLUMN), line.get("unit"))
        _set_text(worksheet.cell(row, _KEEPER_COLUMN), line.get("keeper"))
        _set_text(worksheet.cell(row, _REMARK_COLUMN), line.get("remark"))
        if _DATA_START_ROW in saved_heights:
            worksheet.row_dimensions[row].height = saved_heights[_DATA_START_ROW]

    # Footer exists exactly once, immediately after the final data row.
    for source_row in range(_FOOTER_START_ROW, template_last_row + 1):
        destination_row = source_row + footer_shift
        for column in range(1, _MAX_COLUMN + 1):
            value, style = saved_cells[(source_row, column)]
            cell = put(destination_row, column, style=style, value=value)
            if isinstance(value, str):
                cell.data_type = "s"
        if source_row in saved_heights:
            worksheet.row_dimensions[destination_row].height = saved_heights[
                source_row
            ]

    for min_row, min_col, max_row, max_col in saved_merges:
        shift = 0 if max_row < _FOOTER_START_ROW else footer_shift
        worksheet.merge_cells(
            start_row=min_row + shift,
            start_column=min_col,
            end_row=max_row + shift,
            end_column=max_col,
        )

    if worksheet.max_row != target_last_row:
        raise RuntimeError("B189 发货单行高/页脚布局异常")
    output = BytesIO()
    workbook.save(output)
    workbook.close()
    return _stable_xlsx_zip(output.getvalue())


def get_prewarehouse_outbound_dispatch_note(
    db,
    *,
    order_id: str,
    dispatch_date: date | None = None,
) -> dict[str, Any]:
    """Read one completed order snapshot and render its dispatch note."""
    rows = db.execute(_SNAPSHOT_SQL, {"order_id": order_id}).fetchall()
    if not rows:
        raise PreWarehouseOutboundNotFoundError("新出库单不存在")
    order = rows[0]
    lines: list[dict[str, Any]] = []
    for row in rows:
        if row.line_id is None:
            continue
        lines.append(
            {
                "line_no": row.line_no,
                "ship_no": row.ship_no,
                "pallet_no": row.pallet_no,
                "material_spec": row.material_spec,
                "fulfilled_quantity": row.fulfilled_quantity,
                "status": row.line_status,
                "unit": row.unit,
                "keeper": row.keeper,
                "remark": row.remark,
            }
        )
    if order.status != "COMPLETED" or not lines:
        raise _not_completed()
    if any(
        line["status"] != "COMPLETED" or line["fulfilled_quantity"] is None
        or Decimal(line["fulfilled_quantity"]) <= 0
        for line in lines
    ):
        raise _not_completed()

    content = build_prewarehouse_outbound_dispatch_note(
        order_id=str(order.order_id),
        source_document_no=order.source_document_no,
        lines=lines,
        dispatch_date=dispatch_date,
    )
    return {
        "content": content,
        "file_name": dispatch_note_file_name(
            order_id=str(order.order_id),
            source_document_no=order.source_document_no,
        ),
    }

"""Parse pallet-based prewarehouse delivery details from an XLSX file.

The parser is deliberately independent from the legacy shipyard inbound
manifest parser: this domain accepts a different worksheet, never creates a
cargo ticket or unit, and treats the delivered quantity as a *listed* amount
only. Actual receipt remains NULL until a later scanning/manual flow writes it.
"""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass
from datetime import date, datetime, time
from decimal import Decimal, InvalidOperation
from io import BytesIO
from typing import Any
from zipfile import BadZipFile

from openpyxl import load_workbook
from openpyxl.utils.exceptions import InvalidFileException

from services.shipyard.xlsx_security import XlsxSecurityError, validate_xlsx_archive

MAX_SCAN_ROWS = 5000
MAX_TEMPLATE_COLUMNS = 64
HEADER_SEARCH_ROWS = 30

HEADER_ALIASES = {
    "ship_no": (
        "工程号（船号）",
        "工程号(船号)",
        "工程号/船号",
        "工程号\\船号",
        "工程号船号",
        "工程号",
        "船号",
    ),
    "pallet_no": ("托盘号", "托盘编号", "托盘编码"),
    "pallet_description": ("托盘描述", "托盘名称", "托盘说明"),
    "drawing_no": ("图号", "图纸号", "图纸编号", "制作图号", "制作图编号"),
    "item_name": ("物资名称", "物料名称", "品名", "名称"),
    "unit": ("单位", "计量单位"),
    "weight_kg": ("重量", "重量(kg)", "重量（kg）", "重量KG", "单重", "单件重量"),
    "listed_quantity": ("到货数量", "清单数量", "到货数", "数量"),
    "delivery_note_no": ("送货单号", "送货单编号"),
    "po_no": ("PO号", "PO编号", "PO NO", "PO单号", "采购订单号"),
    "po_line_no": ("PO行号", "PO行", "PO项次", "PO LINE", "PO项目行号"),
    "change_order_no": ("改单号", "修改单号", "变更单号", "改单编号"),
    "supplier": ("供应商", "供应商名称", "厂家", "制造厂家", "制造厂商"),
    "receipt_date": ("收货日期", "到货日期", "收货日"),
    "storage_location": ("存放位置", "存放库位", "库位"),
    "remark": ("备注", "说明", "附注"),
}

_REQUIRED_HEADER_FIELDS = (
    "ship_no",
    "pallet_no",
    "item_name",
    "listed_quantity",
)
_FIELD_LABELS = {
    "ship_no": "工程号（船号）",
    "pallet_no": "托盘号",
    "item_name": "物资名称",
    "listed_quantity": "到货数量",
    "drawing_no": "图号",
}
_FIELD_MAX_LENGTHS = {
    "ship_no": 255,
    "pallet_no": 128,
    "pallet_description": 500,
    "drawing_no": 255,
    "item_name": 500,
    "unit": 64,
    "delivery_note_no": 128,
    "po_no": 128,
    "po_line_no": 64,
    "change_order_no": 128,
    "supplier": 255,
    "storage_location": 255,
}
_MAX_NUMERIC_18_4 = Decimal("99999999999999.9999")
_NO_PALLET_VALUES = frozenset(("/", "／"))


def _normalize_header(value: Any) -> str:
    if value is None:
        return ""
    text = unicodedata.normalize("NFKC", str(value)).strip().upper()
    return re.sub(r"[\s\u3000:：()（）/\\\-]+", "", text)


_ALIAS_TO_CANONICAL: dict[str, str] = {}
for _canonical, _aliases in HEADER_ALIASES.items():
    for _alias in _aliases:
        _normalized_alias = _normalize_header(_alias)
        if (
            _normalized_alias in _ALIAS_TO_CANONICAL
            and _ALIAS_TO_CANONICAL[_normalized_alias] != _canonical
        ):
            raise RuntimeError(f"duplicate prewarehouse header alias: {_alias}")
        _ALIAS_TO_CANONICAL[_normalized_alias] = _canonical


class PrewarehouseParseError(ValueError):
    """A complete-import rejection with machine-readable diagnostics."""

    def __init__(
        self,
        message: str,
        diagnostics: list[dict[str, Any]] | None = None,
        *,
        code: str = "prewarehouse_import_rejected",
        details: dict[str, Any] | None = None,
        status_code: int = 422,
    ):
        super().__init__(message)
        self.code = code
        self.status_code = status_code
        self.details = dict(details or {})
        if diagnostics is not None:
            self.details["diagnostics"] = diagnostics


@dataclass(frozen=True)
class ParsedPreWarehouseItem:
    source_row_no: int
    drawing_no: str | None
    item_name: str
    unit: str | None
    weight_kg: Decimal | None
    listed_quantity: Decimal
    delivery_note_no: str | None
    po_no: str | None
    po_line_no: str | None
    change_order_no: str | None
    supplier: str | None
    receipt_date: date | None
    storage_location: str | None
    remark: str | None
    raw_data: dict[str, Any]


@dataclass(frozen=True)
class ParsedPreWarehousePallet:
    ship_no: str
    pallet_no: str
    pallet_description: str | None
    storage_location: str | None
    items: tuple[ParsedPreWarehouseItem, ...]


@dataclass(frozen=True)
class ParsedPreWarehouseWorkbook:
    sheet_name: str
    header_row_no: int
    header_labels: dict[str, str]
    pallets: tuple[ParsedPreWarehousePallet, ...]
    skipped_no_pallet: tuple[dict[str, Any], ...]


def _to_text(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, date):
        return value.isoformat()
    if isinstance(value, time):
        return value.isoformat()
    if isinstance(value, bool):
        return "TRUE" if value else "FALSE"
    if isinstance(value, Decimal):
        text = format(value, "f")
    elif isinstance(value, float) and value.is_integer():
        text = str(int(value))
    else:
        text = str(value)
    text = text.strip()
    return text or None


def _to_decimal(value: Any) -> Decimal | None:
    if value is None or value == "" or isinstance(value, bool):
        return None
    if isinstance(value, Decimal):
        number = value
    elif isinstance(value, (int, float)):
        number = Decimal(str(value))
    else:
        text = str(value).strip().replace(",", "").replace("，", "")
        if not text:
            return None
        try:
            number = Decimal(text)
        except InvalidOperation:
            return None
    return number if number.is_finite() else None


def _to_weight_decimal(value: Any) -> Decimal | None:
    number = _to_decimal(value)
    if number is not None or not isinstance(value, str):
        return number
    text = value.strip().lower().replace("千克", "").replace("kg", "").strip()
    return _to_decimal(text)


def _fits_numeric_18_4(value: Decimal | None) -> bool:
    if value is None or not value.is_finite() or abs(value) > _MAX_NUMERIC_18_4:
        return False
    return value.normalize().as_tuple().exponent >= -4


def _to_date(value: Any) -> date | None:
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    if value is None or isinstance(value, (bool, int, float, Decimal)):
        return None
    text = str(value).strip()
    if not text:
        return None
    try:
        return datetime.fromisoformat(text).date()
    except ValueError:
        pass
    for fmt in ("%Y-%m-%d", "%Y/%m/%d", "%Y.%m.%d", "%Y年%m月%d日"):
        try:
            return datetime.strptime(text, fmt).date()
        except ValueError:
            continue
    return None


def _json_value(value: Any) -> Any:
    if value is None or isinstance(value, (str, int, bool)):
        return value
    if isinstance(value, float):
        return value if value == value and abs(value) != float("inf") else str(value)
    if isinstance(value, Decimal):
        return format(value, "f")
    if isinstance(value, (datetime, date, time)):
        return value.isoformat()
    return str(value)


def _cell(values: tuple[Any, ...], index: int | None) -> Any:
    if index is None or index >= len(values):
        return None
    return values[index]


def _read_sheet_rows(worksheet) -> list[tuple[int, tuple[Any, ...]]]:
    max_row = worksheet.max_row or 0
    if max_row <= 0:
        return []
    max_column = worksheet.max_column or 1
    if max_row > MAX_SCAN_ROWS or max_column > MAX_TEMPLATE_COLUMNS:
        raise PrewarehouseParseError(
            "工作表尺寸超过可安全解析上限，整份文件未导入",
            [
                {
                    "code": "SHEET_TOO_LARGE",
                    "sheet_name": worksheet.title,
                    "rows": max_row,
                    "columns": max_column,
                    "max_rows": MAX_SCAN_ROWS,
                    "max_columns": MAX_TEMPLATE_COLUMNS,
                    "message": "不会截断大表后静默导入",
                }
            ],
            code="prewarehouse_sheet_too_large",
        )
    return [
        (excel_row, tuple(values))
        for excel_row, values in enumerate(
            worksheet.iter_rows(
                min_row=1,
                max_row=max_row,
                max_col=max_column,
                values_only=True,
            ),
            start=1,
        )
    ]


def _find_header(
    rows: list[tuple[int, tuple[Any, ...]]],
) -> tuple[int, dict[str, int], dict[str, str], int] | None:
    best = None
    best_score = -1
    for excel_row, values in rows[:HEADER_SEARCH_ROWS]:
        mapping: dict[str, int] = {}
        labels: dict[str, str] = {}
        for column_index, value in enumerate(values[:MAX_TEMPLATE_COLUMNS]):
            normalized = _normalize_header(value)
            canonical = _ALIAS_TO_CANONICAL.get(normalized)
            if canonical and canonical not in mapping:
                mapping[canonical] = column_index
                labels[canonical] = str(value).strip()
        if not set(_REQUIRED_HEADER_FIELDS).issubset(mapping):
            continue
        score = len(mapping)
        if score > best_score:
            best = (excel_row, mapping, labels, score)
            best_score = score
    return best


def _header_not_found(sheet_name: str) -> dict[str, Any]:
    return {
        "code": "HEADER_NOT_FOUND",
        "sheet_name": sheet_name,
        "required_fields": list(_REQUIRED_HEADER_FIELDS),
        "required_labels": [_FIELD_LABELS[field] for field in _REQUIRED_HEADER_FIELDS],
        "message": "未找到包含工程号（船号）、托盘号、物资名称、到货数量的表头",
    }


def _raw_row(data_columns: list[str | None], values: tuple[Any, ...]) -> dict[str, Any]:
    raw: dict[str, Any] = {}
    for index, value in enumerate(values):
        if _to_text(value) is None:
            continue
        key = data_columns[index] if index < len(data_columns) else None
        if not key:
            key = f"column_{index + 1}"
        raw[key] = _json_value(value)
    return raw


def _parse_business_rows(
    *,
    rows: list[tuple[int, tuple[Any, ...]]],
    header_index: int,
    mapping: dict[str, int],
    labels: dict[str, str],
    sheet_name: str,
) -> tuple[tuple[ParsedPreWarehousePallet, ...], tuple[dict[str, Any], ...]]:
    header_values = rows[header_index][1]
    data_columns: list[str | None] = []
    used_labels: dict[str, int] = {}
    for index, value in enumerate(header_values):
        label = _to_text(value)
        if label is None:
            data_columns.append(None)
            continue
        used_labels[label] = used_labels.get(label, 0) + 1
        if used_labels[label] > 1:
            label = f"{label} ({used_labels[label]})"
        data_columns.append(label)

    skipped: list[dict[str, Any]] = []
    diagnostics: list[dict[str, Any]] = []
    groups: dict[tuple[str, str], dict[str, Any]] = {}
    seen_rows: dict[tuple[Any, ...], int] = {}

    for excel_row, values in rows[header_index + 1 :]:
        ship_raw = _cell(values, mapping.get("ship_no"))
        pallet_raw = _cell(values, mapping.get("pallet_no"))
        drawing_raw = _cell(values, mapping.get("drawing_no"))
        item_raw = _cell(values, mapping.get("item_name"))
        quantity_raw = _cell(values, mapping.get("listed_quantity"))

        ship_no = _to_text(ship_raw)
        pallet_no = _to_text(pallet_raw)
        drawing_no = _to_text(drawing_raw)
        item_name = _to_text(item_raw)
        if not any((ship_no, pallet_no, drawing_no, item_name, _to_text(quantity_raw))):
            continue

        if pallet_no is None or pallet_no in _NO_PALLET_VALUES:
            skipped.append(
                {
                    "row_no": excel_row,
                    "reason": "NO_PALLET",
                    "ship_no": ship_no,
                    "pallet_no": pallet_no,
                    "drawing_no": drawing_no,
                    "item_name": item_name,
                    "listed_quantity": _to_text(quantity_raw),
                }
            )
            continue

        errors: list[dict[str, Any]] = []
        if not ship_no:
            errors.append(
                {
                    "code": "MISSING_SHIP_NO",
                    "sheet_name": sheet_name,
                    "row_no": excel_row,
                    "field": "ship_no",
                    "message": "有托盘号的业务行缺少工程号（船号）",
                }
            )
        if not item_name:
            errors.append(
                {
                    "code": "MISSING_ITEM_NAME",
                    "sheet_name": sheet_name,
                    "row_no": excel_row,
                    "field": "item_name",
                    "message": "有托盘号的业务行缺少物资名称",
                }
            )

        listed_quantity: Decimal | None = None
        if _to_text(quantity_raw) is None:
            errors.append(
                {
                    "code": "MISSING_LISTED_QUANTITY",
                    "sheet_name": sheet_name,
                    "row_no": excel_row,
                    "field": "listed_quantity",
                    "message": "有托盘号的业务行缺少到货数量",
                }
            )
        else:
            listed_quantity = _to_decimal(quantity_raw)
            if (
                listed_quantity is None
                or listed_quantity <= 0
                or not _fits_numeric_18_4(listed_quantity)
            ):
                errors.append(
                    {
                        "code": "INVALID_LISTED_QUANTITY",
                        "sheet_name": sheet_name,
                        "row_no": excel_row,
                        "field": "listed_quantity",
                        "value": _json_value(quantity_raw),
                        "message": "到货数量必须为大于 0 且不超过 4 位小数的数值",
                    }
                )
                listed_quantity = None

        weight_raw = _cell(values, mapping.get("weight_kg"))
        weight_kg: Decimal | None = None
        if _to_text(weight_raw) is not None:
            weight_kg = _to_weight_decimal(weight_raw)
            if (
                weight_kg is None
                or weight_kg < 0
                or not _fits_numeric_18_4(weight_kg)
            ):
                errors.append(
                    {
                        "code": "INVALID_WEIGHT",
                        "sheet_name": sheet_name,
                        "row_no": excel_row,
                        "field": "weight_kg",
                        "value": _json_value(weight_raw),
                        "message": "重量必须为非负数值",
                    }
                )
                weight_kg = None

        receipt_raw = _cell(values, mapping.get("receipt_date"))
        receipt_date: date | None = None
        if _to_text(receipt_raw) is not None:
            receipt_date = _to_date(receipt_raw)
            if receipt_date is None:
                errors.append(
                    {
                        "code": "INVALID_RECEIPT_DATE",
                        "sheet_name": sheet_name,
                        "row_no": excel_row,
                        "field": "receipt_date",
                        "value": _json_value(receipt_raw),
                        "message": "收货日期无法识别",
                    }
                )

        normalized: dict[str, str | None] = {
            "ship_no": ship_no,
            "pallet_no": pallet_no,
            "pallet_description": _to_text(
                _cell(values, mapping.get("pallet_description"))
            ),
            "drawing_no": drawing_no,
            "item_name": item_name,
            "unit": _to_text(_cell(values, mapping.get("unit"))),
            "delivery_note_no": _to_text(
                _cell(values, mapping.get("delivery_note_no"))
            ),
            "po_no": _to_text(_cell(values, mapping.get("po_no"))),
            "po_line_no": _to_text(_cell(values, mapping.get("po_line_no"))),
            "change_order_no": _to_text(
                _cell(values, mapping.get("change_order_no"))
            ),
            "supplier": _to_text(_cell(values, mapping.get("supplier"))),
            "storage_location": _to_text(
                _cell(values, mapping.get("storage_location"))
            ),
            "remark": _to_text(_cell(values, mapping.get("remark"))),
        }
        for field, max_length in _FIELD_MAX_LENGTHS.items():
            value = normalized.get(field)
            if value is not None and len(value) > max_length:
                errors.append(
                    {
                        "code": "FIELD_TOO_LONG",
                        "sheet_name": sheet_name,
                        "row_no": excel_row,
                        "field": field,
                        "max_length": max_length,
                        "message": f"字段 {field} 超过最大长度 {max_length}",
                    }
                )
        if errors:
            diagnostics.extend(errors)
            continue

        assert ship_no is not None
        assert pallet_no is not None
        assert item_name is not None
        assert listed_quantity is not None
        signature = (
            ship_no,
            pallet_no,
            normalized["pallet_description"] or "",
            drawing_no or "",
            item_name,
            normalized["unit"] or "",
            format(weight_kg, "f") if weight_kg is not None else "",
            format(listed_quantity, "f"),
            normalized["delivery_note_no"] or "",
            normalized["po_no"] or "",
            normalized["po_line_no"] or "",
            normalized["change_order_no"] or "",
            normalized["supplier"] or "",
            receipt_date.isoformat() if receipt_date else "",
            normalized["storage_location"] or "",
            normalized["remark"] or "",
        )
        if signature in seen_rows:
            diagnostics.append(
                {
                    "code": "DUPLICATE_ROW",
                    "sheet_name": sheet_name,
                    "row_no": excel_row,
                    "duplicate_of": seen_rows[signature],
                    "ship_no": ship_no,
                    "pallet_no": pallet_no,
                    "drawing_no": drawing_no,
                    "item_name": item_name,
                    "message": "业务字段完全相同的重复行",
                }
            )
            continue
        seen_rows[signature] = excel_row

        group_key = (ship_no, pallet_no)
        group = groups.get(group_key)
        if group is None:
            group = {
                "ship_no": ship_no,
                "pallet_no": pallet_no,
                "pallet_description": None,
                "storage_location": None,
                "items": [],
            }
            groups[group_key] = group

        for field in ("pallet_description", "storage_location"):
            value = normalized[field]
            if value is None:
                continue
            current = group[field]
            if current is None:
                group[field] = value
            elif current != value:
                diagnostics.append(
                    {
                        "code": (
                            "CONFLICTING_PALLET_DESCRIPTION"
                            if field == "pallet_description"
                            else "CONFLICTING_STORAGE_LOCATION"
                        ),
                        "sheet_name": sheet_name,
                        "row_no": excel_row,
                        "ship_no": ship_no,
                        "pallet_no": pallet_no,
                        "field": field,
                        "existing_value": current,
                        "value": value,
                        "message": "同一托盘组的该字段出现不同值",
                    }
                )

        group["items"].append(
            ParsedPreWarehouseItem(
                source_row_no=excel_row,
                drawing_no=drawing_no,
                item_name=item_name,
                unit=normalized["unit"],
                weight_kg=weight_kg,
                listed_quantity=listed_quantity,
                delivery_note_no=normalized["delivery_note_no"],
                po_no=normalized["po_no"],
                po_line_no=normalized["po_line_no"],
                change_order_no=normalized["change_order_no"],
                supplier=normalized["supplier"],
                receipt_date=receipt_date,
                storage_location=normalized["storage_location"],
                remark=normalized["remark"],
                raw_data=_raw_row(data_columns, values),
            )
        )

    skipped_payload = {
        "count": len(skipped),
        "rows": skipped,
    }
    if diagnostics:
        raise PrewarehouseParseError(
            "交货明细存在无法导入的行，整批未写入",
            diagnostics,
            details={"skipped_no_pallet": skipped_payload},
        )

    pallets = tuple(
        ParsedPreWarehousePallet(
            ship_no=group["ship_no"],
            pallet_no=group["pallet_no"],
            pallet_description=group["pallet_description"],
            storage_location=group["storage_location"],
            items=tuple(group["items"]),
        )
        for group in groups.values()
    )
    if not pallets and not skipped:
        raise PrewarehouseParseError(
            "交货明细中没有业务行",
            [
                {
                    "code": "NO_BUSINESS_ROWS",
                    "sheet_name": sheet_name,
                    "message": "表头下未找到带托盘号或无托盘号的业务行",
                }
            ],
            code="prewarehouse_no_business_rows",
        )
    return pallets, tuple(skipped)


def parse_prewarehouse_workbook(
    content: bytes,
    *,
    sheet_name: str | None = None,
) -> ParsedPreWarehouseWorkbook:
    """Parse one visible worksheet without touching any database state."""

    if not content:
        raise PrewarehouseParseError("上传文件为空")
    try:
        validate_xlsx_archive(content)
    except XlsxSecurityError as exc:
        raise PrewarehouseParseError(
            str(exc),
            [{"code": exc.code, "message": str(exc)}],
        ) from exc
    try:
        workbook = load_workbook(
            BytesIO(content),
            read_only=True,
            data_only=True,
            keep_links=False,
        )
    except (BadZipFile, InvalidFileException, OSError, ValueError) as exc:
        raise PrewarehouseParseError(
            "无法读取 Excel 文件，请确认文件未损坏且为 .xlsx 格式",
            [{"code": "INVALID_XLSX", "message": "工作簿无法打开"}],
        ) from exc

    rows_by_sheet: dict[str, list[tuple[int, tuple[Any, ...]]]] = {}
    candidates: dict[str, tuple[Any, ...]] = {}
    sheet_states: dict[str, str] = {}
    try:
        all_sheet_names = list(workbook.sheetnames)
        for worksheet in workbook.worksheets:
            state = str(getattr(worksheet, "sheet_state", "visible")).lower()
            sheet_states[worksheet.title] = state
            if state != "visible":
                continue
            rows = _read_sheet_rows(worksheet)
            rows_by_sheet[worksheet.title] = rows
            candidate = _find_header(rows)
            if candidate is not None:
                candidates[worksheet.title] = (rows, candidate)
    finally:
        workbook.close()

    visible_sheets = list(rows_by_sheet)
    requested = (sheet_name or "").strip() or None
    if requested is not None:
        if requested not in all_sheet_names:
            raise PrewarehouseParseError(
                "指定的工作表不存在",
                code="prewarehouse_sheet_not_found",
                details={"sheet_name": requested, "visible_sheets": visible_sheets},
            )
        if sheet_states.get(requested) != "visible":
            raise PrewarehouseParseError(
                "指定的工作表不可见",
                code="prewarehouse_sheet_not_visible",
                details={"sheet_name": requested, "visible_sheets": visible_sheets},
            )
        if requested not in candidates:
            raise PrewarehouseParseError(
                "指定工作表中未找到业务表头",
                [_header_not_found(requested)],
                code="prewarehouse_import_rejected",
            )
        selected_sheet = requested
    elif len(candidates) > 1:
        sheets = list(candidates)
        raise PrewarehouseParseError(
            "存在多个可见的业务工作表，请指定 sheet_name 后重新导入",
            code="prewarehouse_sheet_selection_required",
            details={
                "candidate_sheets": sheets,
                "message": "整份文件未写入，不会静默选择其中一张表",
            },
        )
    elif not candidates:
        raise PrewarehouseParseError(
            "未找到前置仓交货明细业务表",
            [_header_not_found(name) for name in visible_sheets] or [
                {
                    "code": "NO_VISIBLE_SHEETS",
                    "message": "工作簿没有可见工作表",
                }
            ],
            code="prewarehouse_import_rejected",
        )
    else:
        selected_sheet = next(iter(candidates))

    rows, candidate = candidates[selected_sheet]
    header_row_no, mapping, labels, _score = candidate
    header_index = next(
        index for index, (excel_row, _) in enumerate(rows) if excel_row == header_row_no
    )
    pallets, skipped = _parse_business_rows(
        rows=rows,
        header_index=header_index,
        mapping=mapping,
        labels=labels,
        sheet_name=selected_sheet,
    )
    return ParsedPreWarehouseWorkbook(
        sheet_name=selected_sheet,
        header_row_no=header_row_no,
        header_labels=labels,
        pallets=pallets,
        skipped_no_pallet=skipped,
    )

"""Pure parser for B173 structured outbound-demand XLSX imports.

Only a visible worksheet with an unambiguous business header is selected.
Workbooks are opened read-only and values-only: macros are never executed and
external links are not loaded. The parser never writes orders, allocations,
receipts or stock; it returns a complete, reviewable preview for persistence.
"""

from __future__ import annotations

import json
import math
import re
import unicodedata
from dataclasses import dataclass
from datetime import date, datetime, time
from decimal import Decimal, InvalidOperation
from io import BytesIO
from typing import Any
from xml.etree.ElementTree import iterparse
from zipfile import BadZipFile, ZipFile

from openpyxl import load_workbook
from openpyxl.cell.cell import ERROR_CODES
from openpyxl.utils import get_column_letter
from openpyxl.utils.cell import range_boundaries
from openpyxl.utils.exceptions import InvalidFileException

from services.shipyard.errors import PreWarehouseOutboundImportValidationError
from services.shipyard.xlsx_security import XlsxSecurityError, validate_xlsx_archive


MAX_SCAN_ROWS = 5000
MAX_TEMPLATE_COLUMNS = 64
MAX_RAW_ROW_JSON_BYTES = 64 * 1024
MAX_RAW_BATCH_JSON_BYTES = 16 * 1024 * 1024
MAX_MERGED_RANGES = 2000
MAX_MERGED_COVERAGE_CELLS = 500_000
_QUANTITY_QUANTUM = Decimal("0.0001")
_MAX_QUANTITY = Decimal("99999999999999.9999")
_QUANTITY_RE = re.compile(
    r"[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?"
)

_HEADER_ALIASES = {
    "sequence_no": ("序号",),
    "ship_no": ("工程号", "工程号（船号）", "工程号(船号)", "工程号/船号", "船号"),
    "pallet_no": ("托盘号", "托盘编号", "托盘编码"),
    "material_spec": ("物资规格",),
    "material_description": ("物资描述",),
    "requested_quantity": ("数量",),
    "unit": ("单位", "计量单位"),
    "keeper": ("保管员",),
    "remark": ("备注", "说明", "附注"),
}
_CANONICAL_FIELDS = (
    "sequence_no",
    "ship_no",
    "pallet_no",
    "material_spec",
    "material_description",
    "requested_quantity",
    "unit",
    "keeper",
    "remark",
)
_FIELD_LIMITS = {
    "sequence_no": 255,
    "ship_no": 255,
    "pallet_no": 128,
    "material_spec": 500,
    "material_description": 500,
    "unit": 64,
    "keeper": 255,
    "remark": 2000,
}
_FIELD_LABELS = {
    "sequence_no": "序号",
    "ship_no": "工程号",
    "pallet_no": "托盘号",
    "material_spec": "物资规格/物资描述",
    "material_description": "物资描述",
    "requested_quantity": "数量",
    "unit": "单位",
    "keeper": "保管员",
    "remark": "备注",
}
_KEY_FIELDS = (
    "sequence_no",
    "ship_no",
    "pallet_no",
    "material_spec",
    "material_description",
    "requested_quantity",
)
_ALIAS_TO_CANONICAL: dict[str, str] = {}
for _canonical, _aliases in _HEADER_ALIASES.items():
    for _alias in _aliases:
        _normalized_alias = re.sub(
            r"[\s\u3000:：()（）/\\\-]+",
            "",
            unicodedata.normalize("NFKC", _alias).strip().upper(),
        )
        _ALIAS_TO_CANONICAL[_normalized_alias] = _canonical


@dataclass(frozen=True)
class ParsedPreWarehouseOutboundImport:
    sheet_name: str
    source_document_no: str | None
    source_date_raw: str | None
    rows: tuple[dict[str, Any], ...]

    @property
    def row_count(self) -> int:
        return len(self.rows)

    @property
    def error_count(self) -> int:
        return sum(len(row["errors"]) for row in self.rows)

    @property
    def can_confirm(self) -> bool:
        return self.row_count > 0 and self.error_count == 0


def _invalid(
    message: str,
    *,
    reason: str,
    **details: Any,
) -> PreWarehouseOutboundImportValidationError:
    return PreWarehouseOutboundImportValidationError(
        message,
        {"reason": reason, **details},
    )


def _normalize_header(value: Any) -> str:
    if value is None:
        return ""
    text = unicodedata.normalize("NFKC", str(value)).strip().upper()
    return re.sub(r"[\s\u3000:：()（）/\\\-]+", "", text)


def _is_blank(value: Any) -> bool:
    return value is None or (isinstance(value, str) and not value.strip())


def _json_value(value: Any) -> Any:
    if value is None or isinstance(value, (str, int, bool)):
        return value
    if isinstance(value, float):
        if math.isfinite(value):
            return value
        return str(value)
    if isinstance(value, Decimal):
        return format(value, "f")
    if isinstance(value, (datetime, date, time)):
        return value.isoformat()
    return str(value)


def _metadata_text(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, bool):
        return str(value)
    if isinstance(value, datetime):
        if value.time() == time(0, 0):
            return value.date().isoformat()
        return value.isoformat()
    if isinstance(value, (date, time)):
        return value.isoformat()
    if isinstance(value, int):
        return str(value)
    if isinstance(value, Decimal):
        if not value.is_finite():
            return str(value)
        return format(value.normalize(), "f")
    if isinstance(value, float):
        if not math.isfinite(value):
            return str(value)
        return format(Decimal(str(value)).normalize(), "f")
    text = str(value).strip()
    return text or None


def _is_nonfinite_numeric(value: Any) -> bool:
    return (
        isinstance(value, float) and not math.isfinite(value)
    ) or (
        isinstance(value, Decimal) and not value.is_finite()
    )


def _has_control_char(value: str) -> bool:
    return any(unicodedata.category(char) == "Cc" for char in value)


def _read_merged_ranges(
    archive: ZipFile,
    worksheet_path: str,
    sheet_name: str,
) -> tuple[tuple[int, int, int, int], ...]:
    ranges: list[tuple[int, int, int, int]] = []
    covered_cells = 0
    try:
        with archive.open(worksheet_path) as source:
            for _event, element in iterparse(source, events=("end",)):
                if element.tag.rsplit("}", 1)[-1] == "mergeCell":
                    reference = element.attrib.get("ref")
                    try:
                        min_col, min_row, max_col, max_row = range_boundaries(
                            reference
                        )
                    except (TypeError, ValueError) as exc:
                        raise _invalid(
                            "合并单元格范围无法识别，整份文件未导入",
                            reason="INVALID_MERGED_CELL_RANGE",
                            sheet_name=sheet_name,
                            range=reference,
                        ) from exc
                    if min_row > max_row or min_col > max_col:
                        raise _invalid(
                            "合并单元格起止坐标颠倒，整份文件未导入",
                            reason="INVALID_MERGED_CELL_RANGE",
                            sheet_name=sheet_name,
                            range=reference,
                        )
                    if (
                        max_row > MAX_SCAN_ROWS
                        or max_col > MAX_TEMPLATE_COLUMNS
                    ):
                        raise _invalid(
                            "工作表合并区域超过可安全解析上限，整份文件未导入",
                            reason="SHEET_TOO_LARGE",
                            sheet_name=sheet_name,
                            max_rows=MAX_SCAN_ROWS,
                            max_columns=MAX_TEMPLATE_COLUMNS,
                        )
                    covered_cells += (max_row - min_row + 1) * (
                        max_col - min_col + 1
                    )
                    if (
                        len(ranges) >= MAX_MERGED_RANGES
                        or covered_cells > MAX_MERGED_COVERAGE_CELLS
                    ):
                        raise _invalid(
                            "工作表合并区域数量或覆盖范围超过可安全解析上限，整份文件未导入",
                            reason="SHEET_TOO_LARGE",
                            sheet_name=sheet_name,
                            max_merged_ranges=MAX_MERGED_RANGES,
                            max_merged_cells=MAX_MERGED_COVERAGE_CELLS,
                        )
                    ranges.append((min_row, max_row, min_col, max_col))
                element.clear()
    except PreWarehouseOutboundImportValidationError:
        raise
    except Exception as exc:
        raise _invalid(
            "工作表合并区域无法读取，整份文件未导入",
            reason="INVALID_XLSX",
            sheet_name=sheet_name,
        ) from exc
    return tuple(ranges)


def _read_sheet_rows(worksheet) -> list[dict[str, Any]]:
    # Read-only openpyxl otherwise trusts the worksheet dimension as both an
    # iteration bound and a source of synthetic blank rows. Walk the real nodes
    # instead and reject oversized sheets without truncating.
    worksheet.reset_dimensions()
    rows: list[dict[str, Any]] = []
    for row_no, cells in enumerate(worksheet.iter_rows(min_row=1), start=1):
        if row_no > MAX_SCAN_ROWS:
            raise _invalid(
                "工作表行数超过可安全解析上限，整份文件未导入",
                reason="SHEET_TOO_LARGE",
                sheet_name=worksheet.title,
                max_rows=MAX_SCAN_ROWS,
                max_columns=MAX_TEMPLATE_COLUMNS,
            )
        cells = list(cells)
        if len(cells) > MAX_TEMPLATE_COLUMNS:
            raise _invalid(
                "工作表列数超过可安全解析上限，整份文件未导入",
                reason="SHEET_TOO_LARGE",
                sheet_name=worksheet.title,
                max_rows=MAX_SCAN_ROWS,
                max_columns=MAX_TEMPLATE_COLUMNS,
            )
        values: list[Any] = []
        error_columns: set[int] = set()
        for column_index, cell in enumerate(cells):
            value = cell.value
            values.append(value)
            if getattr(cell, "data_type", None) == "e" or (
                isinstance(value, str) and value in ERROR_CODES
            ):
                error_columns.add(column_index)
        rows.append(
            {
                "row_no": row_no,
                "values": values,
                "error_columns": error_columns,
                "conflict_columns": set(),
                "merged_columns": set(),
                "blocked_columns": set(),
                "metadata_blocked_columns": set(),
            }
        )
    return rows


def _apply_merged_cells(
    rows: list[dict[str, Any]],
    merged_ranges: tuple[tuple[int, int, int, int], ...],
) -> None:
    by_row = {row["row_no"]: row for row in rows}
    for min_row, max_row, min_col, max_col in merged_ranges:
        if min_col < max_col:
            # Multi-column merges are layout blocks (titles, metadata banners
            # and signature/footer areas), not data-field value propagation.
            # Carry no anchor into covered cells and exclude the whole block
            # from key-data detection so a merged footer cannot masquerade as
            # a business row merely because its anchor sits in column B.
            for row_no in range(min_row, max_row + 1):
                row = by_row.get(row_no)
                if row is not None:
                    row["blocked_columns"].update(
                        range(min_col - 1, max_col)
                    )
                    row["merged_columns"].update(
                        range(min_col, max_col)
                    )
                    if max_col - min_col + 1 > 2:
                        row["metadata_blocked_columns"].update(
                            range(min_col - 1, max_col)
                        )
            continue
        anchor_row = by_row.get(min_row)
        if anchor_row is None:
            continue
        anchor_index = min_col - 1
        if anchor_index >= len(anchor_row["values"]):
            continue
        anchor = anchor_row["values"][anchor_index]
        anchor_is_error = anchor_index in anchor_row["error_columns"]
        for row_no in range(min_row, max_row + 1):
            row = by_row.get(row_no)
            if row is None:
                continue
            for column_index in range(min_col - 1, max_col):
                if column_index >= len(row["values"]):
                    continue
                if row_no == min_row and column_index == anchor_index:
                    continue
                current = row["values"][column_index]
                if _is_blank(current):
                    row["values"][column_index] = anchor
                    row["merged_columns"].add(column_index)
                    if anchor_is_error:
                        row["error_columns"].add(column_index)
                    continue
                current_text = str(current).strip()
                anchor_text = "" if anchor is None else str(anchor).strip()
                if current_text != anchor_text:
                    row["conflict_columns"].add(column_index)


def _header_candidate(row: dict[str, Any]) -> dict[str, Any] | None:
    columns_by_field: dict[str, list[int]] = {}
    labels: dict[int, str] = {}
    for column_index, value in enumerate(row["values"]):
        if column_index in row.get("merged_columns", set()):
            continue
        if not _is_blank(value):
            labels[column_index] = str(value).strip()
        if not isinstance(value, str):
            continue
        canonical = _ALIAS_TO_CANONICAL.get(_normalize_header(value))
        if canonical is None:
            continue
        columns_by_field.setdefault(canonical, []).append(column_index)
    has_spec = (
        "material_spec" in columns_by_field
        or "material_description" in columns_by_field
    )
    if not (
        "ship_no" in columns_by_field
        and "requested_quantity" in columns_by_field
        and has_spec
    ):
        return None
    conflicts = {
        field: columns
        for field, columns in columns_by_field.items()
        if len(columns) > 1
    }
    mapping = {
        field: columns[0] for field, columns in columns_by_field.items()
    }
    return {
        "row_no": row["row_no"],
        "mapping": mapping,
        "labels": labels,
        "conflicts": conflicts,
        "score": len(mapping),
    }


def _find_header(rows: list[dict[str, Any]]) -> dict[str, Any] | None:
    candidates: list[dict[str, Any]] = []
    for row in rows:
        candidate = _header_candidate(row)
        if candidate is not None:
            candidates.append(candidate)

    valid = [candidate for candidate in candidates if not candidate["conflicts"]]
    if len(valid) > 1:
        ambiguous = dict(valid[0])
        ambiguous["ambiguous_header_rows"] = [
            candidate["row_no"] for candidate in valid
        ]
        return ambiguous
    if valid:
        # A conflicting header elsewhere in the same sheet still means the
        # table layout cannot be selected confidently. Prefer the explicit
        # duplicate-column error over silently using only the clean header.
        conflicting = [
            candidate for candidate in candidates if candidate["conflicts"]
        ]
        if conflicting:
            return conflicting[0]
        return valid[0]
    # Surface duplicate-column headers explicitly rather than pretending the
    # sheet simply has no header.
    if candidates:
        return candidates[0]
    return None


def _label_at(value: Any) -> tuple[str, str | None] | None:
    if not isinstance(value, str):
        return None
    text = unicodedata.normalize("NFKC", value).strip()
    for key, label in (
        ("source_document_no", "单号"),
        ("source_date_raw", "发放日期"),
    ):
        if text == label:
            return key, None
        if text.startswith(label) and len(text) > len(label):
            rest = text[len(label) :]
            if rest[0] in ":： \t\u3000":
                trailing = rest.lstrip(":： \t\u3000").strip()
                return key, trailing or None
    return None


_METADATA_BANNER_MARKERS = (
    "发货单",
    "出库单",
    "送货单",
    "领料单",
    "发货明细",
    "出库明细",
    "出库需求",
    "模板",
)


def _looks_like_metadata_banner(value: str | None) -> bool:
    if value is None:
        return False
    return any(marker in value for marker in _METADATA_BANNER_MARKERS)


def _looks_like_metadata_caption(value: Any) -> bool:
    if not isinstance(value, str):
        return False
    text = value.strip()
    if not text:
        return False
    if _label_at(text) is not None:
        return True
    normalized = _normalize_header(text)
    return normalized in _ALIAS_TO_CANONICAL or normalized.endswith(
        ("日期", "时间", "备注", "说明")
    )


def _metadata_from_rows(
    rows: list[dict[str, Any]],
    *,
    header_row_no: int,
) -> dict[str, str | None]:
    result: dict[str, str | None] = {
        "source_document_no": None,
        "source_date_raw": None,
    }
    # Handle inline "label: value" first, then the same-row cell directly to
    # the right, and only then the cell directly below the label. A
    # value in the same column below a *different* label belongs to that
    # label, not to this one. Captions and blank rows never become metadata.
    for row in rows:
        if row["row_no"] >= header_row_no:
            break
        for column_index, value in enumerate(row["values"]):
            parsed = _label_at(value)
            if parsed is None:
                continue
            key, inline = parsed
            if result[key] is not None:
                continue
            candidate = inline
            candidate_is_error = (
                isinstance(candidate, str) and candidate in ERROR_CODES
            )
            if candidate is None:
                next_index = column_index + 1
                if next_index < len(row["values"]):
                    adjacent = row["values"][next_index]
                    if (
                        next_index not in row.get("merged_columns", set())
                        and not _looks_like_metadata_caption(adjacent)
                        and not _is_blank(adjacent)
                    ):
                        if _is_nonfinite_numeric(adjacent):
                            raise _invalid(
                                "单号/发放日期原值不能是 NaN 或无穷大",
                                reason="NOT_FINITE",
                                field=key,
                            )
                        adjacent_text = _metadata_text(adjacent)
                        adjacent_is_error = (
                            next_index in row.get("error_columns", set())
                            or (
                                isinstance(adjacent, str)
                                and adjacent in ERROR_CODES
                            )
                        )
                        if not _looks_like_metadata_banner(adjacent_text):
                            candidate = adjacent_text
                            candidate_is_error = adjacent_is_error
            if candidate is None:
                candidate, candidate_is_error = _metadata_below(
                    rows,
                    start_row=row["row_no"] + 1,
                    end_row=header_row_no,
                    column_index=column_index,
                    field=key,
                )
            if candidate_is_error:
                raise _invalid(
                    "单号/发放日期原值不能是公式错误值",
                    reason="FORMULA_ERROR",
                    field=key,
                )
            if candidate:
                result[key] = candidate
    for key, value in list(result.items()):
        if value is None:
            continue
        value = value.strip()
        if not value:
            result[key] = None
            continue
        if len(value) > 255:
            raise _invalid(
                f"{'单号' if key == 'source_document_no' else '发放日期'}原值超过 255 个字符",
                reason="METADATA_TOO_LONG",
                field=key,
            )
        if _has_control_char(value):
            raise _invalid(
                "单号/发放日期原值不能包含控制字符",
                reason="METADATA_CONTROL_CHARACTER",
                field=key,
            )
        result[key] = value
    return result


def _metadata_below(
    rows: list[dict[str, Any]],
    *,
    start_row: int,
    end_row: int,
    column_index: int,
    field: str,
) -> tuple[str | None, bool]:
    """Only an immediately adjacent cell below a label can supply its value."""
    for row in rows:
        if row["row_no"] < start_row:
            continue
        if row["row_no"] > start_row or row["row_no"] >= end_row:
            break
        if column_index >= len(row["values"]):
            return None, False
        if column_index in row.get("metadata_blocked_columns", set()):
            return None, False
        value = row["values"][column_index]
        if _is_blank(value):
            return None, False
        if _looks_like_metadata_caption(value):
            return None, False
        if _is_nonfinite_numeric(value):
            raise _invalid(
                "单号/发放日期原值不能是 NaN 或无穷大",
                reason="NOT_FINITE",
                field=field,
            )
        text = _metadata_text(value)
        if text:
            if _looks_like_metadata_banner(text):
                return None, False
            is_error = column_index in row.get("error_columns", set()) or (
                isinstance(value, str) and value in ERROR_CODES
            )
            return text, is_error
    return None, False


def _error(
    *,
    row_no: int,
    field: str,
    column_index: int | None,
    column_label: str | None,
    code: str,
    message: str,
) -> dict[str, Any]:
    return {
        "row_no": row_no,
        "field": field,
        "column": (
            get_column_letter(column_index + 1)
            if column_index is not None
            else None
        ),
        "column_label": column_label,
        "code": code,
        "message": message,
    }


def _text_value(
    value: Any,
    *,
    row_no: int,
    field: str,
    column_index: int | None,
    column_label: str | None,
    required: bool,
    formula_error: bool,
    errors: list[dict[str, Any]],
) -> str | None:
    max_length = _FIELD_LIMITS[field]
    if formula_error:
        errors.append(
            _error(
                row_no=row_no,
                field=field,
                column_index=column_index,
                column_label=column_label,
                code="FORMULA_ERROR",
                message=f"{_FIELD_LABELS[field]}不能是公式错误值",
            )
        )
        return None
    if value is None:
        if required:
            errors.append(
                _error(
                    row_no=row_no,
                    field=field,
                    column_index=column_index,
                    column_label=column_label,
                    code="REQUIRED_MISSING",
                    message=f"{_FIELD_LABELS[field]}不能为空",
                )
            )
        return None
    if isinstance(value, bool):
        errors.append(
            _error(
                row_no=row_no,
                field=field,
                column_index=column_index,
                column_label=column_label,
                code="INVALID_TEXT",
                message=f"{_FIELD_LABELS[field]}不能是布尔值",
            )
        )
        return None
    if isinstance(value, str):
        cleaned = value.strip()
        if not cleaned:
            if required:
                errors.append(
                    _error(
                        row_no=row_no,
                        field=field,
                        column_index=column_index,
                        column_label=column_label,
                        code="REQUIRED_MISSING",
                        message=f"{_FIELD_LABELS[field]}不能为空或纯空白",
                    )
                )
            return None
        stored: str | None = None if "\x00" in cleaned else cleaned
    elif isinstance(value, (datetime, date, time)):
        cleaned = _metadata_text(value) or ""
        stored = cleaned or None
    elif isinstance(value, (int, Decimal, float)):
        if _is_nonfinite_numeric(value):
            errors.append(
                _error(
                    row_no=row_no,
                    field=field,
                    column_index=column_index,
                    column_label=column_label,
                    code="NOT_FINITE",
                    message=f"{_FIELD_LABELS[field]}不能是 NaN 或无穷大",
                )
            )
            return None
        cleaned = _metadata_text(value) or ""
        if not cleaned:
            return None
        stored = cleaned
    else:
        errors.append(
            _error(
                row_no=row_no,
                field=field,
                column_index=column_index,
                column_label=column_label,
                code="INVALID_TEXT",
                message=f"{_FIELD_LABELS[field]}必须是单个文本或数值单元格",
            )
        )
        return None
    if _has_control_char(cleaned):
        errors.append(
            _error(
                row_no=row_no,
                field=field,
                column_index=column_index,
                column_label=column_label,
                code="CONTROL_CHARACTER",
                message=f"{_FIELD_LABELS[field]}不能包含控制字符",
            )
        )
    if len(cleaned) > max_length:
        errors.append(
            _error(
                row_no=row_no,
                field=field,
                column_index=column_index,
                column_label=column_label,
                code="TOO_LONG",
                message=(
                    f"{_FIELD_LABELS[field]}最多 {max_length} 个字符，"
                    f"当前 {len(cleaned)} 个，不截断"
                ),
            )
        )
    return stored


def _quantity_value(
    value: Any,
    *,
    row_no: int,
    column_index: int | None,
    column_label: str | None,
    formula_error: bool,
    errors: list[dict[str, Any]],
) -> Decimal | None:
    def add(code: str, message: str) -> None:
        errors.append(
            _error(
                row_no=row_no,
                field="requested_quantity",
                column_index=column_index,
                column_label=column_label,
                code=code,
                message=message,
            )
        )

    if formula_error:
        add("FORMULA_ERROR", "数量不能是公式错误值")
        return None
    if value is None:
        add("REQUIRED_MISSING", "数量不能为空")
        return None
    if isinstance(value, bool):
        add("INVALID_QUANTITY", "数量不能是布尔值")
        return None
    message = (
        "数量必须是有限的十进制数，大于 0、最多 4 位小数，"
        "且不超过 99999999999999.9999"
    )
    try:
        if isinstance(value, Decimal):
            number = value
        elif isinstance(value, int):
            number = Decimal(value)
        elif isinstance(value, float):
            if not math.isfinite(value):
                add("NOT_FINITE", "数量不能是 NaN 或无穷大")
                return None
            number = Decimal(str(value))
        elif isinstance(value, str):
            normalized_text = unicodedata.normalize("NFKC", value).strip()
            if not normalized_text:
                add("REQUIRED_MISSING", "数量不能为空或纯空白")
                return None
            if _QUANTITY_RE.fullmatch(normalized_text) is None:
                add("INVALID_QUANTITY", message)
                return None
            number = Decimal(normalized_text)
        else:
            add("INVALID_QUANTITY", message)
            return None
    except (InvalidOperation, ValueError):
        add("INVALID_QUANTITY", message)
        return None
    if not number.is_finite():
        add("NOT_FINITE", "数量不能是 NaN 或无穷大")
        return None
    if number <= 0:
        add("MUST_BE_POSITIVE", "数量必须大于 0")
        return None
    if number > _MAX_QUANTITY:
        add("TOO_LARGE", "数量不能超过 99999999999999.9999")
        return None
    if number.normalize().as_tuple().exponent < -4:
        add("TOO_MANY_DECIMALS", "数量最多保留 4 位小数，不截断或四舍五入")
        return None
    try:
        return number.quantize(_QUANTITY_QUANTUM)
    except InvalidOperation:
        add("INVALID_QUANTITY", message)
        return None


def _raw_row(
    row: dict[str, Any],
    labels: dict[int, str],
) -> dict[str, Any]:
    raw: dict[str, Any] = {}
    width = max(len(row["values"]), max(labels, default=-1) + 1)
    for column_index in range(width):
        value = row["values"][column_index] if column_index < len(row["values"]) else None
        label = labels.get(column_index, "").strip()
        if not label:
            if value is not None:
                raw[f"column_{get_column_letter(column_index + 1)}"] = _json_value(
                    value
                )
            continue
        key = label
        suffix = 2
        while key in raw:
            key = f"{label} ({get_column_letter(column_index + 1)})"
            if key in raw:
                key = f"{label} ({get_column_letter(column_index + 1)}-{suffix})"
                suffix += 1
        raw[key] = _json_value(value)
    return raw


def _parse_data_row(
    row: dict[str, Any],
    *,
    header: dict[str, Any],
) -> dict[str, Any] | None:
    mapping: dict[str, int] = header["mapping"]

    def has_key_data() -> bool:
        blocked_columns = row.get("blocked_columns", set())
        for field in _KEY_FIELDS:
            column_index = mapping.get(field)
            if column_index is None or column_index >= len(row["values"]):
                continue
            if column_index in blocked_columns:
                continue
            value = row["values"][column_index]
            if not _is_blank(value):
                return True
        return False

    if not has_key_data():
        return None

    row_no = row["row_no"]
    errors: list[dict[str, Any]] = []
    values: dict[str, str | None] = {}

    def column_for(field: str) -> int | None:
        return mapping.get(field)

    def label_for(column_index: int | None) -> str | None:
        if column_index is None:
            return None
        return header["labels"].get(column_index, "")

    def cell_value(column_index: int | None) -> Any:
        if column_index is None or column_index >= len(row["values"]):
            return None
        return row["values"][column_index]

    for field in ("sequence_no", "ship_no", "pallet_no", "unit", "keeper", "remark"):
        column_index = column_for(field)
        column_label = label_for(column_index)
        if column_index is not None and column_index in row["conflict_columns"]:
            errors.append(
                _error(
                    row_no=row_no,
                    field=field,
                    column_index=column_index,
                    column_label=column_label,
                    code="MERGED_CELL_CONFLICT",
                    message=f"{_FIELD_LABELS[field]}所在合并单元格存在冲突值",
                )
            )
        value = cell_value(column_index)
        values[field] = _text_value(
            value,
            row_no=row_no,
            field=field,
            column_index=column_index,
            column_label=column_label,
            required=field == "ship_no",
            formula_error=(
                column_index is not None
                and column_index in row["error_columns"]
            ),
            errors=errors,
        )
    values["ship_no"] = values["ship_no"] or None

    primary_index = column_for("material_spec")
    description_index = column_for("material_description")
    spec_errors_start = len(errors)
    primary = None
    description = None
    if primary_index is not None:
        primary_label = label_for(primary_index)
        if primary_index in row["conflict_columns"]:
            errors.append(
                _error(
                    row_no=row_no,
                    field="material_spec",
                    column_index=primary_index,
                    column_label=primary_label,
                    code="MERGED_CELL_CONFLICT",
                    message="物资规格所在合并单元格存在冲突值",
                )
            )
        primary = _text_value(
            cell_value(primary_index),
            row_no=row_no,
            field="material_spec",
            column_index=primary_index,
            column_label=primary_label,
            required=False,
            formula_error=primary_index in row["error_columns"],
            errors=errors,
        )
    if description_index is not None:
        description_label = label_for(description_index)
        if description_index in row["conflict_columns"]:
            errors.append(
                _error(
                    row_no=row_no,
                    field="material_spec",
                    column_index=description_index,
                    column_label=description_label,
                    code="MERGED_CELL_CONFLICT",
                    message="物资描述所在合并单元格存在冲突值",
                )
            )
        description = _text_value(
            cell_value(description_index),
            row_no=row_no,
            field="material_description",
            column_index=description_index,
            column_label=description_label,
            required=False,
            formula_error=description_index in row["error_columns"],
            errors=errors,
        )
    # The standard field name is material_spec even when an alias error came
    # from the 物资描述 column. Keep all spec errors under that stable field.
    for error in errors[spec_errors_start:]:
        error["field"] = "material_spec"
    values["material_spec"] = primary or description
    if (
        primary is not None
        and description is not None
        and primary != description
    ):
        errors.append(
            _error(
                row_no=row_no,
                field="material_spec",
                column_index=primary_index,
                column_label=label_for(primary_index),
                code="MATERIAL_SPEC_CONFLICT",
                message="同一行物资规格与物资描述不一致，需修正后重新上传",
            )
        )

    quantity_index = column_for("requested_quantity")
    quantity_label = label_for(quantity_index)
    if quantity_index is not None and quantity_index in row["conflict_columns"]:
        errors.append(
            _error(
                row_no=row_no,
                field="requested_quantity",
                column_index=quantity_index,
                column_label=quantity_label,
                code="MERGED_CELL_CONFLICT",
                message="数量所在合并单元格存在冲突值",
            )
        )
    quantity = _quantity_value(
        cell_value(quantity_index),
        row_no=row_no,
        column_index=quantity_index,
        column_label=quantity_label,
        formula_error=(
            quantity_index is not None
            and quantity_index in row["error_columns"]
        ),
        errors=errors,
    )
    handled_columns = set(mapping.values())
    for column_index in sorted(row.get("error_columns", set())):
        if column_index in handled_columns:
            continue
        column_label = header["labels"].get(column_index)
        column_letter = get_column_letter(column_index + 1)
        errors.append(
            _error(
                row_no=row_no,
                field=column_label or f"column_{column_letter}",
                column_index=column_index,
                column_label=column_label,
                code="FORMULA_ERROR",
                message=f"第 {column_letter} 列不能是公式错误值",
            )
        )
    raw = _raw_row(row, header["labels"])
    raw_json_bytes = len(
        json.dumps(raw, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
        .encode("utf-8")
    )
    if raw_json_bytes > MAX_RAW_ROW_JSON_BYTES:
        raise _invalid(
            "单行原始内容过大，整份文件未导入",
            reason="RAW_ROW_TOO_LARGE",
            row_no=row_no,
        )
    return {
        "source_row_no": row_no,
        "sequence_no": values["sequence_no"],
        "ship_no": values["ship_no"],
        "pallet_no": values["pallet_no"],
        "material_spec": values["material_spec"],
        "requested_quantity": (
            format(quantity, "f") if quantity is not None else None
        ),
        "unit": values["unit"],
        "keeper": values["keeper"],
        "remark": values["remark"],
        "raw_row": raw,
        "errors": errors,
        "_raw_json_bytes": raw_json_bytes,
    }


def _load_workbook(content: bytes):
    if not content:
        raise _invalid("上传文件为空", reason="EMPTY_FILE", field="file")
    try:
        validate_xlsx_archive(content)
    except XlsxSecurityError as exc:
        raise _invalid(str(exc), reason=exc.code, field="file") from exc
    try:
        return load_workbook(
            BytesIO(content),
            read_only=True,
            data_only=True,
            keep_links=False,
        )
    except (
        BadZipFile,
        InvalidFileException,
        OSError,
        ValueError,
        KeyError,
        EOFError,
        RuntimeError,
    ) as exc:
        raise _invalid(
            "无法读取 Excel 文件，请确认文件未损坏且为 .xlsx 格式",
            reason="INVALID_XLSX",
            field="file",
        ) from exc
    except Exception as exc:
        raise _invalid(
            "无法安全读取 Excel 文件，请确认文件未损坏且为 .xlsx 格式",
            reason="INVALID_XLSX",
            field="file",
        ) from exc


def parse_prewarehouse_outbound_import_workbook(
    content: bytes,
) -> ParsedPreWarehouseOutboundImport:
    workbook = _load_workbook(content)
    try:
        all_sheet_names = list(workbook.sheetnames)
        sheets: list[dict[str, Any]] = []
        try:
            with ZipFile(BytesIO(content)) as archive:
                for worksheet in workbook.worksheets:
                    if str(getattr(worksheet, "sheet_state", "visible")).lower() != "visible":
                        continue
                    merged_ranges = _read_merged_ranges(
                        archive,
                        worksheet._worksheet_path,
                        worksheet.title,
                    )
                    rows = _read_sheet_rows(worksheet)
                    _apply_merged_cells(rows, merged_ranges)
                    sheets.append(
                        {
                            "title": worksheet.title,
                            "rows": rows,
                            "header": _find_header(rows),
                        }
                    )
        except PreWarehouseOutboundImportValidationError:
            raise
        except Exception as exc:
            raise _invalid(
                "工作表内容无法安全读取，整份文件未导入",
                reason="INVALID_XLSX",
                field="file",
            ) from exc
    finally:
        workbook.close()

    candidates = [sheet for sheet in sheets if sheet["header"] is not None]
    if len(candidates) > 1:
        raise _invalid(
            "存在多个可识别的出库导入工作表，无法确定唯一来源",
            reason="AMBIGUOUS_SHEETS",
            candidate_sheets=[sheet["title"] for sheet in candidates],
            visible_sheets=[sheet["title"] for sheet in sheets],
            all_sheets=all_sheet_names,
        )
    if not candidates:
        raise _invalid(
            "未找到包含工程号、数量和物资规格/物资描述的出库导入表头",
            reason="HEADER_NOT_FOUND",
            visible_sheets=[sheet["title"] for sheet in sheets],
            all_sheets=all_sheet_names,
        )
    selected = candidates[0]
    header = selected["header"]
    ambiguous_header_rows = header.get("ambiguous_header_rows")
    if ambiguous_header_rows:
        raise _invalid(
            "工作表存在多个可识别的出库导入表头，无法确定唯一来源",
            reason="AMBIGUOUS_HEADERS",
            sheet_name=selected["title"],
            header_rows=ambiguous_header_rows,
        )
    if header["conflicts"]:
        details = {
            field: [get_column_letter(column + 1) for column in columns]
            for field, columns in header["conflicts"].items()
        }
        raise _invalid(
            "工作表表头存在重复映射列，无法唯一确定字段",
            reason="HEADER_CONFLICT",
            sheet_name=selected["title"],
            conflicts=details,
        )

    rows = selected["rows"]
    metadata = _metadata_from_rows(rows, header_row_no=header["row_no"])
    parsed_rows: list[dict[str, Any]] = []
    total_raw_json_bytes = 0
    for row in rows:
        if row["row_no"] <= header["row_no"]:
            continue
        parsed = _parse_data_row(row, header=header)
        if parsed is not None:
            total_raw_json_bytes += parsed.pop("_raw_json_bytes")
            if total_raw_json_bytes > MAX_RAW_BATCH_JSON_BYTES:
                raise _invalid(
                    "导入原始行内容合计超过可安全保存上限，整份文件未导入",
                    reason="RAW_BATCH_TOO_LARGE",
                    max_bytes=MAX_RAW_BATCH_JSON_BYTES,
                )
            parsed_rows.append(parsed)
    return ParsedPreWarehouseOutboundImport(
        sheet_name=selected["title"],
        source_document_no=metadata["source_document_no"],
        source_date_raw=metadata["source_date_raw"],
        rows=tuple(parsed_rows),
    )

"""Pure normalization/extraction for B177 table-OCR candidates.

The parser consumes provider text only. It never chooses stock or confirms an
outbound order; every extracted value remains an editable OCR suggestion.
Header detection and value validation reuse the B173 workbook rules so OCR
does not invent a second definition of a trustworthy header or valid number.
"""

from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal
from typing import Any

from services.shipyard.prewarehouse_outbound_import_parser import (
    MAX_SCAN_ROWS,
    MAX_TEMPLATE_COLUMNS,
    _find_header,
    _quantity_value,
    _text_value,
)


class InvalidTableOcrResultError(ValueError):
    """The provider returned something that is not a usable table result."""

    def __init__(self, message: str, *, reason: str = "INVALID_OCR_RESULT"):
        super().__init__(message)
        self.message = message
        self.reason = reason


@dataclass(frozen=True)
class NormalizedTableOcr:
    tables: tuple[dict[str, Any], ...]
    cells: tuple[dict[str, Any], ...]


@dataclass(frozen=True)
class ExtractedOcrDraft:
    rows: tuple[dict[str, Any], ...]
    errors: tuple[dict[str, Any], ...]


class _GridConflictError(ValueError):
    pass


class _GridTooLargeError(ValueError):
    pass


def _bound(value: Any, *, field: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise InvalidTableOcrResultError(f"OCR 单元格 {field} 不是整数")
    if value < 0:
        raise InvalidTableOcrResultError(f"OCR 单元格 {field} 不能为负数")
    return value


def _cell_text(raw_cell: dict[str, Any]) -> str:
    if "text" in raw_cell:
        text = raw_cell.get("text")
    elif "words" in raw_cell:
        text = raw_cell.get("words")
    elif isinstance(raw_cell.get("contents"), list):
        words = [
            item.get("word")
            for item in raw_cell["contents"]
            if isinstance(item, dict) and isinstance(item.get("word"), str)
        ]
        text = "\n".join(words)
    else:
        raise InvalidTableOcrResultError("OCR 单元格缺少 text/words 文本")
    if text is None:
        text = ""
    if not isinstance(text, str):
        raise InvalidTableOcrResultError("OCR 单元格文本不是字符串")
    # OCR commonly wraps cell text with line breaks or surrounding spaces.
    # Only the ends are ignored; embedded content is preserved for review and
    # the B173 control-character rule still applies.
    return text.strip()


def normalize_table_ocr_result(raw_result: Any) -> NormalizedTableOcr:
    """Validate and normalize Baidu tables_result (or a small injected form)."""

    if not isinstance(raw_result, dict):
        raise InvalidTableOcrResultError("表格识别结果不是对象")
    if "tables_result" in raw_result:
        raw_tables = raw_result.get("tables_result")
    elif "tables" in raw_result:
        raw_tables = raw_result.get("tables")
    else:
        raise InvalidTableOcrResultError("表格识别结果缺少 tables_result")
    if not isinstance(raw_tables, list):
        raise InvalidTableOcrResultError("表格识别结果 tables_result 不是数组")

    normalized_tables: list[dict[str, Any]] = []
    flattened: list[dict[str, Any]] = []
    for table_index, raw_table in enumerate(raw_tables, start=1):
        if not isinstance(raw_table, dict):
            raise InvalidTableOcrResultError("表格识别结果中的 table 不是对象")
        if "body" in raw_table:
            raw_cells = raw_table.get("body")
        elif "cells" in raw_table:
            raw_cells = raw_table.get("cells")
        else:
            raise InvalidTableOcrResultError("OCR 表格缺少 body/cells")
        if not isinstance(raw_cells, list):
            raise InvalidTableOcrResultError("OCR 表格 cells 不是数组")

        cells: list[dict[str, Any]] = []
        for raw_cell in raw_cells:
            if not isinstance(raw_cell, dict):
                raise InvalidTableOcrResultError("OCR 单元格不是对象")
            row_start = _bound(raw_cell.get("row_start"), field="row_start")
            row_end = _bound(raw_cell.get("row_end"), field="row_end")
            col_start = _bound(raw_cell.get("col_start"), field="col_start")
            col_end = _bound(raw_cell.get("col_end"), field="col_end")
            if row_end <= row_start or col_end <= col_start:
                raise InvalidTableOcrResultError("OCR 单元格起止边界无效")
            cells.append(
                {
                    "row_start": row_start,
                    "row_end": row_end,
                    "col_start": col_start,
                    "col_end": col_end,
                    "text": _cell_text(raw_cell),
                }
            )
        cells.sort(
            key=lambda item: (
                item["row_start"],
                item["col_start"],
                item["row_end"],
                item["col_end"],
                item["text"],
            )
        )
        normalized_tables.append(
            {
                "table_no": table_index,
                "cells": cells,
            }
        )
        flattened.extend({"table_no": table_index, **cell} for cell in cells)
    return NormalizedTableOcr(
        tables=tuple(normalized_tables),
        cells=tuple(flattened),
    )


def _display_text(value: Any) -> str | None:
    """Keep unusable editable input visible without storing NUL or guessing."""

    if value is None:
        return None
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, str):
        cleaned = value.strip()
        return None if not cleaned or "\x00" in cleaned else cleaned
    if isinstance(value, Decimal):
        return format(value, "f")
    if isinstance(value, (int, float)):
        return str(value)
    return None


def validate_draft_row_values(
    values: dict[str, Any],
    *,
    row_no: int,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Validate one editable draft row using the B173 text/number rules.

    The returned current values are normalized when valid. Invalid numeric
    input is kept as text so the reviewer can see and correct it instead of
    having the server silently truncate or replace it.
    """

    errors: list[dict[str, Any]] = []
    normalized: dict[str, Any] = {}
    for field in ("ship_no", "pallet_no", "material_spec", "unit", "remark"):
        normalized[field] = _text_value(
            values.get(field),
            row_no=row_no,
            field=field,
            column_index=None,
            column_label=None,
            required=field == "ship_no",
            formula_error=False,
            errors=errors,
        )
    raw_quantity = values.get("requested_quantity")
    quantity = _quantity_value(
        raw_quantity,
        row_no=row_no,
        column_index=None,
        column_label=None,
        formula_error=False,
        errors=errors,
    )
    normalized["requested_quantity"] = (
        format(quantity, "f") if quantity is not None else _display_text(raw_quantity)
    )
    return normalized, errors


def _build_grid_rows(table: dict[str, Any]) -> list[dict[str, Any]]:
    cells = table["cells"]
    if not cells:
        return []
    min_row = min(cell["row_start"] for cell in cells)
    max_row = max(cell["row_end"] for cell in cells)
    max_col = max(cell["col_end"] for cell in cells)
    if max_row - min_row > MAX_SCAN_ROWS or max_col > MAX_TEMPLATE_COLUMNS:
        raise _GridTooLargeError(
            f"OCR 表格超过安全解析上限（{MAX_SCAN_ROWS} 行/{MAX_TEMPLATE_COLUMNS} 列）"
        )

    row_values: dict[int, list[str | None]] = {}
    row_merged: dict[int, set[int]] = {}
    for row_number in range(min_row, max_row):
        row_values[row_number] = [None] * max_col
        row_merged[row_number] = set()

    for cell in cells:
        col_start = cell["col_start"]
        col_end = cell["col_end"]
        text = cell["text"]
        if col_end - col_start > 1:
            # Multi-column OCR cells are layout blocks (titles/footers), just
            # like wide xlsx merges in B173. They do not map a business column.
            for row_number in range(cell["row_start"], cell["row_end"]):
                row_merged[row_number].update(range(col_start, col_end))
            continue
        for row_number in range(cell["row_start"], cell["row_end"]):
            value = text if text.strip() else None
            if value is not None:
                existing = row_values[row_number][col_start]
                if existing is not None and existing != value:
                    raise _GridConflictError("OCR 单元格重叠且文本不一致，不能安全取列")
                row_values[row_number][col_start] = value
            if row_number > cell["row_start"]:
                row_merged[row_number].add(col_start)

    grid: list[dict[str, Any]] = []
    for row_number in range(min_row, max_row):
        grid.append(
            {
                "row_no": row_number + 1,
                "values": row_values[row_number],
                "error_columns": set(),
                "conflict_columns": set(),
                "merged_columns": row_merged[row_number],
                "blocked_columns": set(),
                "metadata_blocked_columns": set(),
            }
        )
    return grid


def _draft_error(code: str, message: str, **extra: Any) -> dict[str, Any]:
    return {"field": "ocr", "code": code, "message": message, **extra}


def extract_ocr_draft(tables: list[dict[str, Any]] | tuple[dict[str, Any], ...]) -> ExtractedOcrDraft:
    """Extract review rows only from one unambiguously-headed OCR table."""

    if len(tables) == 0:
        return ExtractedOcrDraft(
            rows=(),
            errors=(
                _draft_error(
                    "TABLE_NOT_FOUND",
                    "没有识别到表格，请人工录入或重新拍摄清晰的脱敏副本",
                ),
            ),
        )
    if len(tables) > 1:
        return ExtractedOcrDraft(
            rows=(),
            errors=(
                _draft_error(
                    "AMBIGUOUS_TABLES",
                    "识别到多张表格，无法判断应使用哪一张，请人工录入",
                    table_count=len(tables),
                ),
            ),
        )

    table = tables[0]
    if not isinstance(table, dict) or not isinstance(table.get("cells"), list):
        raise InvalidTableOcrResultError("规范化 OCR 表格结构无效")
    try:
        grid_rows = _build_grid_rows(table)
    except _GridTooLargeError as exc:
        return ExtractedOcrDraft(
            rows=(),
            errors=(
                _draft_error(
                    "TABLE_TOO_LARGE",
                    str(exc),
                    max_rows=MAX_SCAN_ROWS,
                    max_columns=MAX_TEMPLATE_COLUMNS,
                ),
            ),
        )
    except _GridConflictError as exc:
        return ExtractedOcrDraft(
            rows=(),
            errors=(
                _draft_error(
                    "OCR_CELL_CONFLICT",
                    str(exc),
                ),
            ),
        )
    if not grid_rows:
        return ExtractedOcrDraft(
            rows=(),
            errors=(
                _draft_error(
                    "TABLE_EMPTY",
                    "识别到的表格没有单元格，请人工录入",
                ),
            ),
        )

    header = _find_header(grid_rows)
    if header is None:
        return ExtractedOcrDraft(
            rows=(),
            errors=(
                _draft_error(
                    "HEADER_NOT_FOUND",
                    "未找到唯一可用的工程号/数量/物资规格表头，请人工录入",
                ),
            ),
        )
    ambiguous_header_rows = header.get("ambiguous_header_rows")
    if ambiguous_header_rows:
        return ExtractedOcrDraft(
            rows=(),
            errors=(
                _draft_error(
                    "AMBIGUOUS_HEADERS",
                    "同一张表格出现多个可信表头，无法安全选择，请人工录入",
                    header_rows=[int(value) for value in ambiguous_header_rows],
                ),
            ),
        )
    if header.get("conflicts"):
        conflicts = {
            str(field): [int(column) for column in columns]
            for field, columns in header["conflicts"].items()
        }
        return ExtractedOcrDraft(
            rows=(),
            errors=(
                _draft_error(
                    "HEADER_CONFLICT",
                    "表头存在重复映射列，无法安全取列，请人工录入",
                    conflicts=conflicts,
                ),
            ),
        )

    mapping: dict[str, int] = header["mapping"]
    labels: dict[int, str] = header["labels"]
    header_row_no = int(header["row_no"])
    extracted_rows: list[dict[str, Any]] = []

    for grid_row in grid_rows:
        if int(grid_row["row_no"]) <= header_row_no:
            continue
        values: list[str | None] = grid_row["values"]

        def raw_for(field: str) -> str | None:
            column = mapping.get(field)
            if column is None or column >= len(values):
                return None
            value = values[column]
            if value is None:
                return None
            cleaned = value.strip()
            return cleaned or None

        # Only a fully blank grid row is skipped. A row containing only an
        # unrecognized/auxiliary column (unit, remark, keeper...) is still a
        # malformed business row, not silently discarded.
        if not any(value is not None and value.strip() for value in values):
            continue

        row_no = len(extracted_rows) + 1
        errors: list[dict[str, Any]] = []
        raw_ship = raw_for("ship_no")
        raw_pallet = raw_for("pallet_no")
        raw_spec = raw_for("material_spec")
        raw_description = raw_for("material_description")
        raw_quantity = raw_for("requested_quantity")
        raw_unit = raw_for("unit")
        raw_remark = raw_for("remark")

        parsed: dict[str, Any] = {}
        for field, raw_value in (
            ("ship_no", raw_ship),
            ("pallet_no", raw_pallet),
            ("unit", raw_unit),
            ("remark", raw_remark),
        ):
            column = mapping.get(field)
            parsed[field] = _text_value(
                raw_value,
                row_no=row_no,
                field=field,
                column_index=column,
                column_label=labels.get(column) if column is not None else None,
                required=field == "ship_no",
                formula_error=False,
                errors=errors,
            )

        spec_error_start = len(errors)
        primary = None
        description = None
        if "material_spec" in mapping:
            column = mapping["material_spec"]
            primary = _text_value(
                raw_spec,
                row_no=row_no,
                field="material_spec",
                column_index=column,
                column_label=labels.get(column),
                required=False,
                formula_error=False,
                errors=errors,
            )
        if "material_description" in mapping:
            column = mapping["material_description"]
            description = _text_value(
                raw_description,
                row_no=row_no,
                field="material_description",
                column_index=column,
                column_label=labels.get(column),
                required=False,
                formula_error=False,
                errors=errors,
            )
        for error in errors[spec_error_start:]:
            # The draft exposes one editable material_spec field; B173 also
            # reports failures from the description alias under this name.
            error["field"] = "material_spec"
        parsed["material_spec"] = primary or description
        if (
            primary is not None
            and description is not None
            and primary != description
        ):
            column = mapping["material_spec"]
            errors.append(
                {
                    "row_no": row_no,
                    "field": "material_spec",
                    "column": None,
                    "column_label": labels.get(column),
                    "code": "MATERIAL_SPEC_CONFLICT",
                    "message": "同一行物资规格与物资描述不一致，请校对",
                }
            )

        quantity_column = mapping.get("requested_quantity")
        quantity = _quantity_value(
            raw_quantity,
            row_no=row_no,
            column_index=quantity_column,
            column_label=(
                labels.get(quantity_column)
                if quantity_column is not None
                else None
            ),
            formula_error=False,
            errors=errors,
        )
        parsed["requested_quantity"] = (
            format(quantity, "f") if quantity is not None else raw_quantity
        )

        suggestion = {
            "ship_no": raw_ship,
            "pallet_no": raw_pallet,
            "material_spec": raw_spec if raw_spec is not None else raw_description,
            "requested_quantity": raw_quantity,
            "unit": raw_unit,
            "remark": raw_remark,
        }
        extracted_rows.append(
            {
                "row_no": row_no,
                "ship_no": parsed.get("ship_no"),
                "pallet_no": parsed.get("pallet_no"),
                "material_spec": parsed.get("material_spec"),
                "requested_quantity": parsed.get("requested_quantity"),
                "unit": parsed.get("unit"),
                "remark": parsed.get("remark"),
                "ocr_suggestion": suggestion,
                "errors": errors,
            }
        )

    if not extracted_rows:
        return ExtractedOcrDraft(
            rows=(),
            errors=(
                _draft_error(
                    "NO_DATA_ROWS",
                    "表格只有表头，未找到可校对的数据行，请人工录入",
                ),
            ),
        )
    return ExtractedOcrDraft(rows=tuple(extracted_rows), errors=())

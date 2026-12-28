#!/usr/bin/env python3
"""Create one self-contained, synthetic prewarehouse demonstration dataset.

All business rows are written through the existing public HTTP API in one
database transaction. A failure (including self-check failure) rolls back the
whole set, so callers never see a half-seeded "successful" demo warehouse.

This is deliberately limited to the local development databases sentry and
sentry_test. It refuses production-like environments and never imports customer
files or real PII. Use --dry-run first; only --confirm-demo writes anything.
"""

from __future__ import annotations

import argparse
from collections import defaultdict
from datetime import date, datetime
from decimal import Decimal
from io import BytesIO
import json
import os
from pathlib import Path
import sys
import uuid
from zoneinfo import ZoneInfo

from openpyxl import Workbook
from sqlalchemy import text
from sqlalchemy.orm import sessionmaker

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app import create_app  # noqa: E402
import models.database as database  # noqa: E402

DEMO_WAREHOUSE_CODE = "DEMO-QD"
DEMO_WAREHOUSE_NAME = "启东前置仓（演示）"
DEMO_WAREHOUSE_ADDRESS = "合成演示地址：启东前置仓演示作业区"
ALLOWED_DATABASES = {"sentry", "sentry_test"}
DEMO_ACCOUNTS = (
    ("demo_shipyard_admin", "ADMIN"),
    ("demo_shipyard_manager", "SHIPYARD_MANAGER"),
    ("demo_shipyard_receiver", "RECEIVER"),
    ("demo_shipyard_outbound", "OUTBOUND"),
    ("demo_shipyard_viewer", "VIEWER"),
)
SUPPLIER = "演示供应商（合成）"
SHIP_A = "H2615-D20"
SHIP_B = "H1407"
BASE = "/api/shipyard/prewarehouse"
DAILY_URL = f"{BASE}/daily-needs"
ORDER_URL = f"{BASE}/outbound-orders"
IMPORT_URL = f"{BASE}/imports"
DRAWING_URL = f"{BASE}/drawing-counting"

# A tiny synthetic 1x1 RGBA PNG; it contains no customer photo or metadata.
SYNTHETIC_PNG = (
    b"\x89PNG\r\n\x1a\n"
    b"\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
    b"\x08\x06\x00\x00\x00\x1f\x15\xc4\x89"
    b"\x00\x00\x00\rIDATx\x9cc8!'\xf7\x1f\x00\x04\xba\x02\x04>W\x1f\xc7"
    b"\x00\x00\x00\x00IEND\xaeB`\x82"
)

XLSX_HEADERS = [
    "工程号（船号）",
    "托盘号",
    "托盘描述",
    "图号",
    "物资名称",
    "单位",
    "重量(kg)",
    "到货数量",
    "送货单号",
    "PO号",
    "PO行号",
    "改单号",
    "供应商",
    "收货日期",
    "存放位置",
    "备注",
]


def _row(
    *,
    ship: str,
    pallet: str,
    spec: str,
    drawing: str,
    item: str,
    qty: str,
    note: str,
    po_line: int,
    location: str,
    unit: str = "件",
    weight: str = "1.25",
    remark: str = "合成演示数据，非客户原件",
) -> dict:
    return {
        "工程号（船号）": ship,
        "托盘号": pallet,
        "托盘描述": spec,
        "图号": drawing,
        "物资名称": item,
        "单位": unit,
        "重量(kg)": weight,
        "到货数量": qty,
        "送货单号": note,
        "PO号": "DEMO-PO-QD-001",
        "PO行号": str(po_line),
        "改单号": "DEMO-ECN-QD-001",
        "供应商": SUPPLIER,
        "收货日期": date.today(),
        "存放位置": location,
        "备注": remark,
    }


def _delivery_imports() -> list[dict]:
    """Two synthetic workbooks matching the retained delivery-detail headers."""

    note_a = "DEMO-DN-QD-001"
    note_b = "DEMO-DN-QD-002"
    return [
        {
            "file_name": "DEMO-QD-delivery-01-synthetic.xlsx",
            "delivery_note_no": note_a,
            "rows": [
                _row(
                    ship=SHIP_A,
                    pallet="DEMO-QD-P-A",
                    spec="演示舾装件A",
                    drawing="DEMO-DRG-A1",
                    item="演示甲板舾装件",
                    qty="10",
                    note=note_a,
                    po_line=10,
                    location="DEMO-QD-SRC-A1",
                ),
                _row(
                    ship=SHIP_A,
                    pallet="DEMO-QD-P-A",
                    spec="演示舾装件B",
                    drawing="DEMO-DRG-A2",
                    item="演示舱室舾装件",
                    qty="6",
                    note=note_a,
                    po_line=20,
                    location="DEMO-QD-SRC-A2",
                ),
                _row(
                    ship=SHIP_A,
                    pallet="DEMO-QD-P-B",
                    spec="演示短收件",
                    drawing="DEMO-DRG-B",
                    item="演示短收舾装件",
                    qty="10",
                    note=note_a,
                    po_line=30,
                    location="DEMO-QD-SRC-B",
                ),
                _row(
                    ship=SHIP_A,
                    pallet="DEMO-QD-P-C",
                    spec="演示发运件C",
                    drawing="DEMO-DRG-C",
                    item="演示发运舾装件",
                    qty="12",
                    note=note_a,
                    po_line=40,
                    location="DEMO-QD-SRC-C",
                ),
            ],
        },
        {
            "file_name": "DEMO-QD-delivery-02-synthetic.xlsx",
            "delivery_note_no": note_b,
            "rows": [
                _row(
                    ship=SHIP_B,
                    pallet="DEMO-QD-P-D",
                    spec="演示交接件D",
                    drawing="DEMO-DRG-D",
                    item="演示交接舾装件",
                    qty="8",
                    note=note_b,
                    po_line=10,
                    location="DEMO-QD-SRC-D",
                ),
                _row(
                    ship=SHIP_B,
                    pallet="DEMO-QD-P-E",
                    spec="演示自提件E",
                    drawing="DEMO-DRG-E",
                    item="演示自提舾装件",
                    qty="5",
                    note=note_b,
                    po_line=20,
                    location="DEMO-QD-SRC-E",
                ),
                _row(
                    ship=SHIP_B,
                    pallet="DEMO-QD-P-F",
                    spec="演示驳回件F",
                    drawing="DEMO-DRG-F",
                    item="演示驳回舾装件",
                    qty="4",
                    note=note_b,
                    po_line=30,
                    location="DEMO-QD-SRC-F",
                ),
                _row(
                    ship=SHIP_B,
                    pallet="/",
                    spec="演示法兰规格",
                    drawing="DEMO-DRG-POOL",
                    item="演示货池法兰",
                    qty="3",
                    note=note_b,
                    po_line=40,
                    location="DEMO-QD-SRC-POOL",
                ),
                _row(
                    ship=SHIP_B,
                    pallet="/",
                    spec="演示法兰规格",
                    drawing="DEMO-DRG-POOL",
                    item="演示货池法兰",
                    qty="2",
                    note=note_b,
                    po_line=50,
                    location="DEMO-QD-SRC-POOL",
                ),
            ],
        },
    ]


def _count_plan() -> dict[str, list[dict]]:
    """Actual registrations; only P-B is intentionally short by two."""

    note_a = "DEMO-DN-QD-001"
    note_b = "DEMO-DN-QD-002"
    return {
        note_a: [
            {
                "entry_mode": "PALLET",
                "ship_no": SHIP_A,
                "pallet_no": "DEMO-QD-P-A",
                "reported_quantity": "16",
                "allocations": [
                    {
                        "target_kind": "PALLET",
                        "pallet_no": "DEMO-QD-P-A",
                        "material_spec": "演示舾装件A",
                        "actual_quantity": "10",
                        "actual_storage_location": "DEMO-QD-A-01",
                    },
                    {
                        "target_kind": "PALLET",
                        "pallet_no": "DEMO-QD-P-A",
                        "material_spec": "演示舾装件B",
                        "actual_quantity": "6",
                        "actual_storage_location": "DEMO-QD-A-02",
                    },
                ],
            },
            {
                "entry_mode": "PALLET",
                "ship_no": SHIP_A,
                "pallet_no": "DEMO-QD-P-B",
                "reported_quantity": "8",
                "allocations": [
                    {
                        "target_kind": "PALLET",
                        "pallet_no": "DEMO-QD-P-B",
                        "material_spec": "演示短收件",
                        "actual_quantity": "8",
                        "actual_storage_location": "DEMO-QD-B-SHORT-01",
                    }
                ],
            },
            {
                "entry_mode": "PALLET",
                "ship_no": SHIP_A,
                "pallet_no": "DEMO-QD-P-C",
                "reported_quantity": "12",
                "allocations": [
                    {
                        "target_kind": "PALLET",
                        "pallet_no": "DEMO-QD-P-C",
                        "material_spec": "演示发运件C",
                        "actual_quantity": "12",
                        "actual_storage_location": "DEMO-QD-C-01",
                    }
                ],
            },
        ],
        note_b: [
            {
                "entry_mode": "PALLET",
                "ship_no": SHIP_B,
                "pallet_no": "DEMO-QD-P-D",
                "reported_quantity": "8",
                "allocations": [
                    {
                        "target_kind": "PALLET",
                        "pallet_no": "DEMO-QD-P-D",
                        "material_spec": "演示交接件D",
                        "actual_quantity": "8",
                        "actual_storage_location": "DEMO-QD-D-01",
                    }
                ],
            },
            {
                "entry_mode": "PALLET",
                "ship_no": SHIP_B,
                "pallet_no": "DEMO-QD-P-E",
                "reported_quantity": "5",
                "allocations": [
                    {
                        "target_kind": "PALLET",
                        "pallet_no": "DEMO-QD-P-E",
                        "material_spec": "演示自提件E",
                        "actual_quantity": "5",
                        "actual_storage_location": "DEMO-QD-E-01",
                    }
                ],
            },
            {
                "entry_mode": "PALLET",
                "ship_no": SHIP_B,
                "pallet_no": "DEMO-QD-P-F",
                "reported_quantity": "4",
                "allocations": [
                    {
                        "target_kind": "PALLET",
                        "pallet_no": "DEMO-QD-P-F",
                        "material_spec": "演示驳回件F",
                        "actual_quantity": "4",
                        "actual_storage_location": "DEMO-QD-F-01",
                    }
                ],
            },
            {
                "entry_mode": "DRAWING",
                "ship_no": SHIP_B,
                "drawing_no": "DEMO-DRG-POOL",
                "reported_quantity": "5",
                "allocations": [
                    {
                        "target_kind": "DRAWING",
                        "material_spec": "演示法兰规格",
                        "actual_quantity": "5",
                        "actual_storage_location": "DEMO-QD-POOL-01",
                    }
                ],
            },
        ],
    }


def _need_specs() -> list[dict]:
    base = {
        "work_order_status": "演示工单：已下达",
        "department": "演示配送部",
        "delivery_address": "合成演示地址：启东前置仓演示配送点",
        "demand_window_text": "演示时间窗：当日 09:00-11:00",
        "arrival_status": "演示到货：待安排",
        "confirmation_status": "演示确认：待确认",
        "confirmed_by": None,
        "completed_at": None,
    }

    def need(key, ship, pallet, section, pallet_name, work_order, applicant, contact, phone, window):
        return {
            **base,
            "key": key,
            "ship_no": ship,
            "pallet_no": pallet,
            "section_no": section,
            "pallet_name": pallet_name,
            "work_order_status": work_order,
            "applicant_name": applicant,
            "contact_name": contact,
            "contact_phone": phone,
            "demand_window_text": window,
        }

    return [
        need(
            "draft",
            SHIP_B,
            "DEMO-QD-P-F",
            "演示分段S03-F",
            "演示待安排托盘F",
            "演示工单：待补安排",
            "演示申请人甲",
            "演示联系人甲",
            "演示电话-0001",
            "演示时间窗：次日上午",
        ),
        need(
            "pending",
            SHIP_A,
            "DEMO-QD-P-A",
            "演示分段D20-A",
            "演示待审批托盘A",
            "演示工单：已下达待审批",
            "演示申请人乙",
            "演示联系人乙",
            "演示电话-0002",
            "演示时间窗：当日 09:00-11:00",
        ),
        need(
            "rejected",
            SHIP_B,
            "DEMO-QD-P-F",
            "演示分段S03-F",
            "演示已驳回托盘F",
            "演示工单：申请被驳回",
            "演示申请人丙",
            "演示联系人丙",
            "演示电话-0003",
            "演示时间窗：待补充",
        ),
        need(
            "approved_signed",
            SHIP_A,
            "DEMO-QD-P-C",
            "演示分段D20-C",
            "演示已签收托盘C",
            "演示工单：已签收归档",
            "演示申请人丁",
            "演示联系人丁",
            "演示电话-0004",
            "演示时间窗：上午首班",
        ),
        need(
            "approved_loaded",
            SHIP_B,
            "DEMO-QD-P-D",
            "演示分段S03-D",
            "演示已装车托盘D",
            "演示工单：已装车待发运",
            "演示申请人戊",
            "演示联系人戊",
            "演示电话-0005",
            "演示时间窗：下午首班",
        ),
        need(
            "approved_unlinked",
            SHIP_A,
            "DEMO-QD-P-B",
            "演示分段D20-B",
            "演示待关联托盘B",
            "演示工单：待现场新建出库单",
            "演示申请人己",
            "演示联系人己",
            "演示电话-0006",
            "演示时间窗：现场演示时",
        ),
    ]


class DemoSeedError(RuntimeError):
    """A safe, user-facing refusal or verification failure."""


def _require(condition: bool, message: str) -> None:
    if not condition:
        raise DemoSeedError(message)


def _expect(response, expected_status: int, label: str):
    if response.status_code != expected_status:
        body = response.get_json(silent=True)
        raise DemoSeedError(
            f"{label} failed: HTTP {response.status_code}: {body!r}"
        )
    return response.get_json(silent=True)


def _get_json(client, headers, url: str, *, query=None, expected=200, label=None):
    response = client.get(url, query_string=query, headers=headers)
    return _expect(response, expected, label or f"GET {url}")


def _post_json(client, headers, url: str, payload, *, expected=200, label=None):
    response = client.post(url, json=payload, headers=headers)
    return _expect(response, expected, label or f"POST {url}")


def _put_json(client, headers, url: str, payload, *, expected=200, label=None):
    response = client.put(url, json=payload, headers=headers)
    return _expect(response, expected, label or f"PUT {url}")


def _patch_json(client, headers, url: str, payload, *, expected=200, label=None):
    response = client.patch(url, json=payload, headers=headers)
    return _expect(response, expected, label or f"PATCH {url}")


def _same_instant(left: str, right: str) -> bool:
    return datetime.fromisoformat(left) == datetime.fromisoformat(right)


def _xlsx_bytes(rows: list[dict]) -> bytes:
    workbook = Workbook()
    worksheet = workbook.active
    worksheet.title = "交货明细"
    worksheet.append(XLSX_HEADERS)
    for row in rows:
        worksheet.append([row.get(label) for label in XLSX_HEADERS])
    stream = BytesIO()
    workbook.save(stream)
    workbook.close()
    return stream.getvalue()


def _login(client, username: str, password: str) -> dict[str, str]:
    response = client.post(
        "/api/auth/login",
        json={"username": username, "password": password},
    )
    body = _expect(response, 200, f"login {username}")
    return {"Authorization": f"Bearer {body['token']}"}


def _query_accounts(session) -> dict[str, dict]:
    accounts = {}
    for username, expected_role in DEMO_ACCOUNTS:
        row = session.execute(
            text(
                "SELECT user_id, username, role, is_active, warehouse_ids "
                "FROM users WHERE username = :username"
            ),
            {"username": username},
        ).mappings().one_or_none()
        if row is None:
            raise DemoSeedError(
                f"缺少演示账号 {username}；请先运行 seed_shipyard_demo_users.py"
            )
        if row["role"] != expected_role or not row["is_active"]:
            raise DemoSeedError(
                f"演示账号 {username} 角色或启用状态不符合预期"
            )
        accounts[username] = {
            "user_id": int(row["user_id"]),
            "role": row["role"],
            "is_active": bool(row["is_active"]),
            "warehouse_ids": [int(value) for value in (row["warehouse_ids"] or [])],
        }
    return accounts


def _snapshot_other_warehouses(session) -> dict:
    warehouses = session.execute(
        text(
            "SELECT warehouse_id, warehouse_code, warehouse_name, address, "
            "is_active, timezone FROM warehouses ORDER BY warehouse_id"
        )
    ).mappings().all()
    warehouse_rows = {
        int(row["warehouse_id"]): tuple(row[key] for key in (
            "warehouse_code", "warehouse_name", "address", "is_active", "timezone"
        ))
        for row in warehouses
    }
    tables = [
        row[0]
        for row in session.execute(
            text(
                "SELECT table_name FROM information_schema.columns "
                "WHERE table_schema = 'public' AND column_name = 'warehouse_id' "
                "ORDER BY table_name"
            )
        )
    ]
    counts: dict[tuple[str, int], int] = {}
    for table in tables:
        rows = session.execute(
            text(
                f'SELECT warehouse_id, COUNT(*) FROM "{table}" '
                "WHERE warehouse_id IS NOT NULL GROUP BY warehouse_id"
            )
        )  # noqa: S608 - identifiers come from information_schema
        for warehouse_id, count in rows:
            counts[(table, int(warehouse_id))] = int(count)
    return {"warehouses": warehouse_rows, "counts": counts}


def _check_other_warehouses_unchanged(session, before: dict) -> None:
    after = _snapshot_other_warehouses(session)
    for warehouse_id, row in before["warehouses"].items():
        _require(
            after["warehouses"].get(warehouse_id) == row,
            f"既有仓库 {warehouse_id} 被改动",
        )
    after_counts = {
        key: value
        for key, value in after["counts"].items()
        if key[1] in before["warehouses"]
    }
    _require(after_counts == before["counts"], "其他仓库的业务行数被改动")


def _dry_run_plan(preflight: dict) -> dict:
    imports = _delivery_imports()
    rows = [row for workbook in imports for row in workbook["rows"]]
    expected_total = sum(Decimal(row["到货数量"]) for row in rows)
    actual_total = sum(
        Decimal(allocation["actual_quantity"])
        for registrations in _count_plan().values()
        for registration in registrations
        for allocation in registration["allocations"]
    )
    return {
        "mode": "dry-run",
        "database": preflight["database"],
        "warehouse_code": DEMO_WAREHOUSE_CODE,
        "demo_warehouse_exists": preflight["existing_warehouse"] is not None,
        "demo_accounts": sorted(preflight["accounts"]),
        "planned": {
            "delivery_resources": 3,
            "delivery_workers": 3,
            "delivery_imports": len(imports),
            "pallet_objects": 6,
            "pallet_less_pool_objects": 1,
            "daily_needs": 6,
            "daily_need_statuses": {
                "DRAFT": 1,
                "PENDING": 1,
                "APPROVED": 3,
                "REJECTED": 1,
            },
            "outbound_orders": 3,
            "outbound_origins": {"DAILY_DELIVERY": 2, "PICKUP": 1},
            "arrival_expected_total": str(expected_total),
            "arrival_actual_total": str(actual_total),
            "short_open": 1,
        },
    }


def _create_warehouse(client, admin_headers) -> dict:
    body = _post_json(
        client,
        admin_headers,
        "/api/admin/warehouses",
        {
            "warehouse_code": DEMO_WAREHOUSE_CODE,
            "warehouse_name": DEMO_WAREHOUSE_NAME,
            "address": DEMO_WAREHOUSE_ADDRESS,
        },
        expected=201,
        label="create demo warehouse",
    )
    _require(body["warehouse_code"] == DEMO_WAREHOUSE_CODE, "演示仓编码不符")
    _require(body["warehouse_name"] == DEMO_WAREHOUSE_NAME, "演示仓名称不符")
    _require(body["is_active"] is True, "演示仓未启用")
    return body


def _append_demo_warehouse_to_accounts(session, warehouse_id: int) -> None:
    for username, _role in DEMO_ACCOUNTS:
        session.execute(
            text(
                "UPDATE users "
                "SET warehouse_ids = array_append("
                "COALESCE(warehouse_ids, ARRAY[]::integer[]), :warehouse_id) "
                "WHERE username = :username "
                "AND NOT (:warehouse_id = ANY("
                "COALESCE(warehouse_ids, ARRAY[]::integer[])))"
            ),
            {"warehouse_id": warehouse_id, "username": username},
        )
    session.commit()


def _import_delivery_workbooks(client, headers, *, warehouse_id: int) -> list[dict]:
    imports = []
    for workbook in _delivery_imports():
        response = client.post(
            IMPORT_URL,
            data={
                "warehouse_id": str(warehouse_id),
                "file": (
                    BytesIO(_xlsx_bytes(workbook["rows"])),
                    workbook["file_name"],
                ),
            },
            headers=headers,
            content_type="multipart/form-data",
        )
        body = _expect(response, 201, f"import {workbook['file_name']}")
        imports.append(
            {
                "import_id": str(body["import_id"]),
                "file_name": workbook["file_name"],
                "delivery_note_no": workbook["delivery_note_no"],
                "source_row_count": len(workbook["rows"]),
            }
        )
    return imports


def _register_arrivals(
    client, headers, *, warehouse_id: int, imports: list[dict]
) -> tuple[list[dict], list[str]]:
    sessions = []
    plan = _count_plan()
    for imported in imports:
        note = imported["delivery_note_no"]
        opened = _post_json(
            client,
            headers,
            f"{DRAWING_URL}/sessions",
            {"warehouse_id": warehouse_id, "delivery_note_no": note},
            expected=201,
            label=f"open count session {note}",
        )
        session_id = str(opened["session"]["session_id"])
        for registration in plan[note]:
            _post_json(
                client,
                headers,
                f"{DRAWING_URL}/sessions/{session_id}/registrations",
                registration,
                expected=201,
                label=f"register count {note}",
            )
        closed = _post_json(
            client,
            headers,
            f"{DRAWING_URL}/sessions/{session_id}/close",
            None,
            expected=200,
            label=f"close count session {note}",
        )
        sessions.append(
            {
                "session_id": session_id,
                "delivery_note_no": note,
                "status": closed["session"]["status"],
            }
        )
    return sessions, [session["session_id"] for session in sessions]


def _create_masters(client, headers, *, warehouse_id: int) -> dict:
    resources = []
    for name, remark in (
        ("演示叉车A", "合成演示配送资源"),
        ("演示牵引车B", "合成演示配送资源"),
        ("演示叉车C", "合成演示配送资源"),
    ):
        body = _post_json(
            client,
            headers,
            f"{BASE}/delivery-resources",
            {"warehouse_id": warehouse_id, "name": name, "remark": remark},
            expected=201,
            label=f"create resource {name}",
        )
        resources.append(body["id"])
    workers = []
    for name, remark in (
        ("演示配送员甲", "合成演示配送人员"),
        ("演示配送员乙", "合成演示配送人员"),
        ("演示配送员丙", "合成演示配送人员"),
    ):
        body = _post_json(
            client,
            headers,
            f"{BASE}/delivery-workers",
            {"warehouse_id": warehouse_id, "name": name, "remark": remark},
            expected=201,
            label=f"create worker {name}",
        )
        workers.append(body["id"])
    return {"resources": resources, "workers": workers}


def _assign(client, headers, need_id: str, pairs: list[tuple[str, str]]) -> None:
    _put_json(
        client,
        headers,
        f"{DAILY_URL}/{need_id}/assignments",
        {
            "assignments": [
                {"resource_id": resource_id, "worker_id": worker_id}
                for resource_id, worker_id in pairs
            ]
        },
        expected=200,
        label="assign daily need",
    )


def _create_daily_needs(
    client, *, manager, outbound, warehouse_id: int, masters: dict, now_iso: str
) -> dict[str, str]:
    pairs = list(zip(masters["resources"], masters["workers"]))
    need_ids: dict[str, str] = {}
    for spec in _need_specs():
        key = spec["key"]
        payload = {
            field: value for field, value in spec.items() if field != "key"
        }
        payload["warehouse_id"] = warehouse_id
        if key == "approved_signed":
            payload["work_order_status"] = "演示工单：待现场人工确认"
        created = _post_json(
            client,
            outbound,
            DAILY_URL,
            payload,
            expected=201,
            label=f"create daily need {key}",
        )
        need_id = str(created["id"])
        _require(created["application_status"] == "DRAFT", "日需初始状态不是 DRAFT")
        need_ids[key] = need_id
        if key == "draft":
            continue
        if key == "pending":
            _assign(client, outbound, need_id, pairs)
        else:
            _assign(client, outbound, need_id, [pairs[0]])
        _post_json(
            client,
            outbound,
            f"{DAILY_URL}/{need_id}/application/submit",
            {},
            expected=200,
            label=f"submit daily need {key}",
        )
        if key == "pending":
            continue
        if key == "rejected":
            _post_json(
                client,
                manager,
                f"{DAILY_URL}/{need_id}/application/reject",
                {"reason": "演示原因：请补充现场时间窗与托盘信息"},
                expected=200,
                label="reject daily need",
            )
            continue
        _post_json(
            client,
            manager,
            f"{DAILY_URL}/{need_id}/application/approve",
            {},
            expected=200,
            label=f"approve daily need {key}",
        )
        if key == "approved_signed":
            _patch_json(
                client,
                outbound,
                f"{DAILY_URL}/{need_id}/site-status",
                {
                    "work_order_status": "演示工单：已完成现场确认",
                    "arrival_status": "演示到货：已到现场",
                    "confirmation_status": "演示确认：已人工确认",
                    "confirmed_by": "演示确认人甲",
                    "completed_at": now_iso,
                },
                expected=200,
                label="set manual completed_at",
            )
        elif key == "approved_loaded":
            _patch_json(
                client,
                outbound,
                f"{DAILY_URL}/{need_id}/site-status",
                {
                    "work_order_status": "演示工单：已装车待发运",
                    "arrival_status": "演示到货：已装车",
                    "confirmation_status": "演示确认：待交接",
                    "confirmed_by": "演示确认人乙",
                },
                expected=200,
                label="set loaded need site status",
            )
    return need_ids


def _upload_order_photo(client, headers, order_id: str) -> str:
    response = client.post(
        f"{ORDER_URL}/{order_id}/label-photos",
        data={"file": (BytesIO(SYNTHETIC_PNG), "demo-outbound-label.png")},
        headers=headers,
        content_type="multipart/form-data",
    )
    body = _expect(response, 201, "upload synthetic outbound photo")
    return str(body["photo"]["photo_id"])


def _confirm_order_line(
    client,
    headers,
    *,
    order_id: str,
    line_id: str,
    key: str,
    mode: str,
    allocations: list[dict] | None = None,
) -> dict:
    photo_id = _upload_order_photo(client, headers, order_id)
    payload = {
        "client_request_id": key,
        "label_photo_ids": [photo_id],
        "mode": mode,
    }
    if allocations is not None:
        payload["allocations"] = allocations
    return _post_json(
        client,
        headers,
        f"{ORDER_URL}/{order_id}/lines/{line_id}/confirmations",
        payload,
        expected=201,
        label=f"confirm outbound line {order_id}",
    )


def _create_and_advance_outbound(
    client, *, outbound, warehouse_id: int, need_ids: dict[str, str]
) -> dict:
    result: dict[str, dict] = {}
    # 1) DAILY_DELIVERY: whole pallet P-C, then full logistics chain to SIGNED.
    signed_order = _post_json(
        client,
        outbound,
        ORDER_URL,
        {
            "warehouse_id": warehouse_id,
            "source_document_no": "DEMO-OUT-DAILY-SIGNED",
            "daily_need_ids": [need_ids["approved_signed"]],
            "lines": [
                {
                    "ship_no": SHIP_A,
                    "pallet_no": "DEMO-QD-P-C",
                    "material_spec": "演示发运件C",
                    "requested_quantity": "12",
                }
            ],
        },
        expected=201,
        label="create signed DAILY_DELIVERY order",
    )
    signed_id = str(signed_order["order_id"])
    signed_line_id = str(signed_order["lines"][0]["line_id"])
    confirmed = _confirm_order_line(
        client,
        outbound,
        order_id=signed_id,
        line_id=signed_line_id,
        key=f"DEMO-QD-SIGNED-CONFIRM-{uuid.uuid4()}",
        mode="PALLET",
    )
    _require(confirmed["status"] == "COMPLETED", "已签收出库单确认后未 COMPLETED")
    _post_json(
        client,
        outbound,
        f"{ORDER_URL}/{signed_id}/loading",
        {"client_request_id": f"DEMO-QD-SIGNED-LOAD-{uuid.uuid4()}"},
        expected=201,
        label="load signed order",
    )
    _post_json(
        client,
        outbound,
        f"{ORDER_URL}/{signed_id}/shipment",
        {"client_request_id": f"DEMO-QD-SIGNED-SHIP-{uuid.uuid4()}"},
        expected=201,
        label="ship signed order",
    )
    _post_json(
        client,
        outbound,
        f"{ORDER_URL}/{signed_id}/handover",
        {
            "client_request_id": f"DEMO-QD-SIGNED-HANDOVER-{uuid.uuid4()}",
            "counterparty": "演示交接客户（合成）",
        },
        expected=201,
        label="hand over signed order",
    )
    signed = _post_json(
        client,
        outbound,
        f"{ORDER_URL}/{signed_id}/signoff",
        {
            "client_request_id": f"DEMO-QD-SIGNED-SIGNOFF-{uuid.uuid4()}",
            "counterparty": "演示签收客户（合成）",
        },
        expected=201,
        label="sign off signed order",
    )
    result["signed"] = {
        "order_id": signed_id,
        "signoff_confirmed_at": signed["signoff"]["confirmed_at"],
        "status": signed["status"],
        "logistics_status": signed["logistics_status"],
    }

    # 2) DAILY_DELIVERY: whole pallet P-D, completed and loaded/not shipped.
    loaded_order = _post_json(
        client,
        outbound,
        ORDER_URL,
        {
            "warehouse_id": warehouse_id,
            "source_document_no": "DEMO-OUT-DAILY-LOADED",
            "daily_need_ids": [need_ids["approved_loaded"]],
            "lines": [
                {
                    "ship_no": SHIP_B,
                    "pallet_no": "DEMO-QD-P-D",
                    "material_spec": "演示交接件D",
                    "requested_quantity": "8",
                }
            ],
        },
        expected=201,
        label="create loaded DAILY_DELIVERY order",
    )
    loaded_id = str(loaded_order["order_id"])
    loaded_line_id = str(loaded_order["lines"][0]["line_id"])
    confirmed_loaded = _confirm_order_line(
        client,
        outbound,
        order_id=loaded_id,
        line_id=loaded_line_id,
        key=f"DEMO-QD-LOADED-CONFIRM-{uuid.uuid4()}",
        mode="PALLET",
    )
    _require(confirmed_loaded["status"] == "COMPLETED", "未签收出库单确认后未 COMPLETED")
    loaded = _post_json(
        client,
        outbound,
        f"{ORDER_URL}/{loaded_id}/loading",
        {"client_request_id": f"DEMO-QD-LOADED-LOAD-{uuid.uuid4()}"},
        expected=201,
        label="load loaded order",
    )
    _require(loaded["logistics_status"] == "LOADED", "未签收出库单未停在 LOADED")
    result["loaded"] = {
        "order_id": loaded_id,
        "status": loaded["status"],
        "logistics_status": loaded["logistics_status"],
    }

    # 3) PICKUP: a separate ship/pallet line, SPEC partial confirmation (2 of 4).
    pickup_order = _post_json(
        client,
        outbound,
        ORDER_URL,
        {
            "warehouse_id": warehouse_id,
            "source_document_no": "DEMO-OUT-PICKUP",
            "lines": [
                {
                    "ship_no": SHIP_B,
                    "pallet_no": "DEMO-PICKUP-01",
                    "material_spec": "演示自提件E",
                    "requested_quantity": "4",
                }
            ],
        },
        expected=201,
        label="create PICKUP order",
    )
    pickup_id = str(pickup_order["order_id"])
    pickup_line_id = str(pickup_order["lines"][0]["line_id"])
    candidates = _get_json(
        client,
        outbound,
        f"{ORDER_URL}/{pickup_id}/lines/{pickup_line_id}/candidates",
        label="read PICKUP SPEC candidates",
    )
    _require(candidates["mode"] == "SPEC", "自提单候选不是 SPEC 模式")
    candidate = next(
        item
        for item in candidates["candidates"]
        if item["material_spec"] == "演示自提件E"
        and Decimal(item["remaining_quantity"]) >= Decimal("2")
    )
    confirmed_pickup = _confirm_order_line(
        client,
        outbound,
        order_id=pickup_id,
        line_id=pickup_line_id,
        key=f"DEMO-QD-PICKUP-CONFIRM-{uuid.uuid4()}",
        mode="SPEC",
        allocations=[
            {
                "object_id": candidate["object_id"],
                "material_spec": "演示自提件E",
                "quantity": "2",
            }
        ],
    )
    _require(
        confirmed_pickup["status"] == "PARTIAL",
        "自提部分确认后出库单未停在 PARTIAL",
    )
    result["pickup"] = {
        "order_id": pickup_id,
        "line_id": pickup_line_id,
        "status": confirmed_pickup["status"],
        "allocated_quantity": "2",
    }
    return result


def _expected_inventory() -> tuple[dict[tuple[str, str, str], Decimal], dict[tuple[str, str, str], Decimal]]:
    expected_arrival: dict[tuple[str, str, str], Decimal] = defaultdict(Decimal)
    for workbook in _delivery_imports():
        for row in workbook["rows"]:
            pallet = row["托盘号"]
            if pallet in ("/", "／"):
                identity = ("DRAWING", row["图号"])
            else:
                identity = ("PALLET", pallet)
            key = (identity[0], identity[1], row["托盘描述"])
            expected_arrival[key] += Decimal(row["到货数量"])

    received: dict[tuple[str, str, str], Decimal] = defaultdict(Decimal)
    for registrations in _count_plan().values():
        for registration in registrations:
            entry_identity = (
                registration["pallet_no"]
                if registration["entry_mode"] == "PALLET"
                else registration["drawing_no"]
            )
            for allocation in registration["allocations"]:
                key = (
                    registration["entry_mode"],
                    entry_identity,
                    allocation["material_spec"],
                )
                received[key] += Decimal(allocation["actual_quantity"])
    _require(set(received) == set(expected_arrival), "实际登记规格与清单规格集合不符")
    _require(
        sum(expected_arrival.values()) - sum(received.values()) == Decimal("2"),
        "造数计划应只短收 2",
    )
    return dict(expected_arrival), dict(received)


def _expected_outbound() -> dict[tuple[str, str, str], Decimal]:
    return {
        ("PALLET", "DEMO-QD-P-C", "演示发运件C"): Decimal("12"),
        ("PALLET", "DEMO-QD-P-D", "演示交接件D"): Decimal("8"),
        ("PALLET", "DEMO-QD-P-E", "演示自提件E"): Decimal("2"),
    }


def _ingest_response_list(body, key: str) -> list[dict]:
    value = body.get(key)
    _require(isinstance(value, list), f"响应缺少列表 {key}")
    return value


def _self_verify(
    client,
    *,
    headers: dict[str, dict[str, str]],
    warehouse_id: int,
    need_ids: dict[str, str],
    outbound: dict,
    imports: list[dict],
    sessions: list[dict],
    masters: dict,
    accounts_before: dict,
    other_warehouses_before: dict,
) -> dict:
    admin = headers["admin"]
    receiver = headers["receiver"]
    outbound_user = headers["outbound"]
    viewer = headers["viewer"]

    # Warehouse and accounts were added without altering the other account fields.
    warehouse = _get_json(
        client,
        admin,
        f"/api/admin/warehouses/{warehouse_id}",
        label="verify demo warehouse",
    )["warehouse"]
    _require(warehouse["warehouse_code"] == DEMO_WAREHOUSE_CODE, "演示仓编码不符")
    _require(warehouse["warehouse_name"] == DEMO_WAREHOUSE_NAME, "演示仓名称不符")
    _require(warehouse["is_active"] is True, "演示仓未启用")

    # Arrival sources, pool, expected-vs-received and the single OPEN SHORT.
    pools_body = _get_json(
        client,
        receiver,
        f"{BASE}/pools",
        query={"warehouse_id": warehouse_id, "limit": 200},
        label="verify pools",
    )
    _require(pools_body["total"] == 1, "无托盘货池数量应为 1")
    pool = pools_body["pools"][0]
    _require(pool["ship_no"] == SHIP_B, "货池船号不符")
    _require(pool["item_name"] == "演示货池法兰", "货池物资名称不符")
    _require(pool["specification"] == "演示法兰规格", "货池规格不符")
    _require(int(pool["line_count"]) == 2, "货池来源行数应为 2")
    _require(Decimal(pool["listed_quantity_total"]) == Decimal("5"), "货池清单合计不符")

    exception_list = _get_json(
        client,
        receiver,
        f"{BASE}/inbound-exceptions",
        query={"warehouse_id": warehouse_id, "status": "OPEN", "type": "SHORT"},
        label="verify OPEN SHORT",
    )
    _require(exception_list["total"] == 1, "OPEN SHORT 异常数量应为 1")
    short = exception_list["items"][0]
    _require(short["type"] == "SHORT" and short["status"] == "OPEN", "短收异常状态不符")
    _require(short["delivery_note_no"] == "DEMO-DN-QD-001", "短收异常送货单不符")
    _require(short["pallet_no"] == "DEMO-QD-P-B", "短收异常托盘不符")
    _require(Decimal(short["expected_quantity"]) == Decimal("10"), "短收预期数量不符")
    _require(Decimal(short["actual_quantity"]) == Decimal("8"), "短收实收数量不符")
    _require(Decimal(short["difference_quantity"]) == Decimal("-2"), "短收差异数量不符")
    short_detail = _get_json(
        client,
        receiver,
        f"{BASE}/inbound-exceptions/{short['exception_id']}",
        label="verify short source refs",
    )
    _require(bool(short_detail["source_refs"]), "短收异常没有来源引用")
    _require(
        short_detail["source_refs"][0]["import_id"] == imports[0]["import_id"],
        "短收异常来源未回查到导入记录",
    )

    # In-stock object/spec balances and pallet-less pool receipt.
    stock_body = _get_json(
        client,
        receiver,
        f"{BASE}/in-stock-objects",
        query={"warehouse_id": warehouse_id, "limit": 200},
        label="verify in-stock",
    )
    _require(stock_body["total"] == 7, "在库对象应为 6 托盘 + 1 无托盘货池对象")
    expected_arrival, expected_received = _expected_inventory()
    expected_outbound = _expected_outbound()
    actual_stock: dict[tuple[str, str, str], tuple[Decimal, Decimal, Decimal, str]] = {}
    actual_total = Decimal("0")
    outbound_total = Decimal("0")
    remaining_total = Decimal("0")
    pallets_seen = set()
    for obj in stock_body["objects"]:
        if obj["object_type"] == "PALLET":
            identity = ("PALLET", obj["pallet_no"])
            pallets_seen.add(obj["pallet_no"])
        else:
            identity = ("DRAWING", obj["drawing_no"])
        _require(bool(obj["sources"]), f"在库对象 {obj['object_id']} 缺少来源文件")
        _require(len(obj["import_ids"]) >= 1, "在库对象缺少导入 id")
        for spec in obj["specifications"]:
            key = (identity[0], identity[1], spec["material_spec"])
            _require(key not in actual_stock, f"在库对象规格重复: {key}")
            actual = Decimal(spec["actual_quantity"])
            sent = Decimal(spec["outbound_quantity"])
            remaining = Decimal(spec["remaining_quantity"])
            _require(sent <= actual, f"出库超卖: {key}")
            _require(remaining == actual - sent, f"库存余额不等: {key}")
            actual_stock[key] = (actual, sent, remaining, spec["stock_status"])
            actual_total += actual
            outbound_total += sent
            remaining_total += remaining
    _require(len(pallets_seen) == 6, "在库托盘对象应为 6 个")
    _require(set(actual_stock) == set(expected_received), "在库对象×规格集合不符")
    for key, actual in expected_received.items():
        _require(actual_stock[key][0] == actual, f"实收数量不符: {key}")
        expected_sent = expected_outbound.get(key, Decimal("0"))
        _require(actual_stock[key][1] == expected_sent, f"已出数量不符: {key}")
        _require(actual_stock[key][2] == actual - expected_sent, f"剩余数量不符: {key}")
        expected_status = (
            "OUTBOUND" if actual - expected_sent == 0
            else "PARTIAL_OUT" if expected_sent > 0
            else "IN_STOCK"
        )
        _require(actual_stock[key][3] == expected_status, f"库存状态不符: {key}")
    _require(actual_total == Decimal("58"), "实收合计应为 58")
    _require(outbound_total == Decimal("22"), "已出合计应为 22")
    _require(remaining_total == Decimal("36"), "剩余合计应为 36")
    _require(sum(expected_arrival.values()) == Decimal("60"), "清单预期合计应为 60")
    _require(
        sum(expected_arrival.values()) - sum(expected_received.values()) == Decimal("2"),
        "清单预期与实收应差短收 2",
    )

    # Read the business resources through the existing role APIs.
    listed_resources = _get_json(
        client,
        outbound_user,
        f"{BASE}/delivery-resources",
        query={"warehouse_id": warehouse_id},
        label="verify resources",
    )
    listed_workers = _get_json(
        client,
        outbound_user,
        f"{BASE}/delivery-workers",
        query={"warehouse_id": warehouse_id},
        label="verify workers",
    )
    _require(len(listed_resources["items"]) == 3, "配送资源数量应为 3")
    _require(len(listed_workers["items"]) == 3, "配送员数量应为 3")

    # Daily needs: real statuses, assignments, approval snapshots and history.
    need_list = _get_json(
        client,
        viewer,
        DAILY_URL,
        query={"warehouse_id": warehouse_id, "limit": 200},
        label="verify daily need list",
    )
    _require(need_list["total"] == 6, "日需数量应为 6")
    _require(set(item["id"] for item in need_list["items"]) == set(need_ids.values()), "日需集合不符")
    expected_status_by_key = {
        "draft": "DRAFT",
        "pending": "PENDING",
        "rejected": "REJECTED",
        "approved_signed": "APPROVED",
        "approved_loaded": "APPROVED",
        "approved_unlinked": "APPROVED",
    }
    for key, expected_status in expected_status_by_key.items():
        detail = _get_json(
            client,
            viewer,
            f"{DAILY_URL}/{need_ids[key]}",
            label=f"verify daily need {key}",
        )
        _require(detail["application_status"] == expected_status, f"日需 {key} 状态不符")
        if key == "draft":
            _require(detail["assignments"] == [], "DRAFT 不应有资源安排")
            _require(detail["submitted_by"] is None, "DRAFT 不应有提交人")
        if key == "pending":
            _require(len(detail["assignments"]) == 3, "待审批日需应有 3 组安排")
            _require(detail["submitted_by"] == "demo_shipyard_outbound", "待审批提交人不符")
            _require(len(detail["applications"]) == 1, "待审批申请快照缺失")
        if key == "rejected":
            _require("演示原因" in (detail["rejection_reason"] or ""), "驳回原因缺失")
            _require(bool(detail["applications"]), "驳回申请快照缺失")
        if key in ("approved_signed", "approved_loaded", "approved_unlinked"):
            _require(bool(detail["applications"]), f"日需 {key} 缺少审批快照")
            _require(detail["decided_by"] == "demo_shipyard_manager", "审批人不符")
        history = _get_json(
            client,
            viewer,
            f"{DAILY_URL}/{need_ids[key]}/history",
            label=f"verify daily need history {key}",
        )
        event_types = [event["type"] for event in history["items"]]
        _require("CREATED" in event_types, f"日需 {key} 缺少 CREATED 历史")
        if key != "draft":
            _require("SUBMITTED" in event_types, f"日需 {key} 缺少 SUBMITTED 历史")
        if key == "rejected":
            _require("REJECTED" in event_types, "驳回日需缺少 REJECTED 历史")
        if key in ("approved_signed", "approved_loaded", "approved_unlinked"):
            _require("APPROVED" in event_types, f"日需 {key} 缺少 APPROVED 历史")

    signed_need = _get_json(
        client, viewer, f"{DAILY_URL}/{need_ids['approved_signed']}", label="verify signed need"
    )
    _require(signed_need["outbound_order_id"] == outbound["signed"]["order_id"], "已签收日需关联单号不符")
    _require(signed_need["outbound_order_status"] == "COMPLETED", "已签收日需订单状态不符")
    _require(signed_need["outbound_logistics_status"] == "SIGNED", "已签收日需物流状态不符")
    _require(
        _same_instant(
            signed_need["outbound_signed_at"],
            outbound["signed"]["signoff_confirmed_at"],
        ),
        "已签收日需 signed_at 未取有效签收 confirmed_at",
    )
    _require(signed_need["completed_at"] is not None, "手改 completed_at 丢失")
    _require(signed_need["outbound_signed_at"] is not None, "已签收日需缺少 signed_at")
    loaded_need = _get_json(
        client, viewer, f"{DAILY_URL}/{need_ids['approved_loaded']}", label="verify loaded need"
    )
    _require(loaded_need["outbound_order_id"] == outbound["loaded"]["order_id"], "装车日需关联单号不符")
    _require(loaded_need["outbound_order_status"] == "COMPLETED", "装车日需订单状态不符")
    _require(loaded_need["outbound_logistics_status"] == "LOADED", "装车日需物流状态不符")
    _require(loaded_need["outbound_signed_at"] is None, "未签收日需 signed_at 应为 null")
    _require(loaded_need["completed_at"] is None, "未签收日需 completed_at 应为 null")
    unlinked_need = _get_json(
        client, viewer, f"{DAILY_URL}/{need_ids['approved_unlinked']}", label="verify unlinked need"
    )
    _require(unlinked_need["outbound_order_id"] is None, "未关联日需不应有出库单")
    _require(unlinked_need["outbound_logistics_status"] is None, "未关联日需物流状态应为 null")

    # B202 summary: fixed shape and all three application/outbound views agree.
    summary = _get_json(
        client,
        viewer,
        f"{DAILY_URL}/summary",
        query={"warehouse_id": warehouse_id},
        label="verify summary",
    )
    _require(summary["total"] == 6, "汇总 total 应为 6")
    _require(
        summary["application_status"]
        == {"DRAFT": 1, "PENDING": 1, "APPROVED": 3, "REJECTED": 1},
        "汇总四态数量不符",
    )
    _require(
        summary["approved_outbound_progress"]
        == {
            "UNLINKED": 1,
            "PENDING": 0,
            "PARTIAL": 0,
            "COMPLETED_NOT_LOADED": 0,
            "COMPLETED_LOADED": 1,
            "COMPLETED_SHIPPED": 0,
            "COMPLETED_HANDED_OVER": 0,
            "COMPLETED_SIGNED": 1,
        },
        "汇总八桶数量不符",
    )

    # Outbound source split, daily-needs link, partial PICKUP and signed blank.
    order_list = _get_json(
        client,
        viewer,
        ORDER_URL,
        query={"warehouse_id": warehouse_id, "limit": 200},
        label="verify outbound list",
    )
    _require(order_list["total"] == 3, "出库单数量应为 3")
    by_origin = defaultdict(int)
    for item in order_list["orders"]:
        by_origin[item["origin_type"]] += 1
    _require(dict(by_origin) == {"DAILY_DELIVERY": 2, "PICKUP": 1}, "出库来源分流不符")
    for origin, expected_count in (("DAILY_DELIVERY", 2), ("PICKUP", 1)):
        filtered = _get_json(
            client,
            viewer,
            ORDER_URL,
            query={"warehouse_id": warehouse_id, "origin_type": origin},
            label=f"verify outbound origin filter {origin}",
        )
        _require(filtered["total"] == expected_count, f"{origin} 筛选数量不符")
    signed_order = _get_json(
        client, viewer, f"{ORDER_URL}/{outbound['signed']['order_id']}", label="verify signed order"
    )
    _require(signed_order["origin_type"] == "DAILY_DELIVERY", "已签收单来源不符")
    _require(signed_order["status"] == "COMPLETED", "已签收单状态不符")
    _require(signed_order["logistics_status"] == "SIGNED", "已签收单物流状态不符")
    _require(signed_order["daily_need_count"] == 1, "已签收单关联日需数量不符")
    _require(signed_order["daily_needs"][0]["id"] == need_ids["approved_signed"], "已签收单关联日需不符")
    loaded_order = _get_json(
        client, viewer, f"{ORDER_URL}/{outbound['loaded']['order_id']}", label="verify loaded order"
    )
    _require(loaded_order["origin_type"] == "DAILY_DELIVERY", "装车单来源不符")
    _require(loaded_order["status"] == "COMPLETED", "装车单状态不符")
    _require(loaded_order["logistics_status"] == "LOADED", "装车单物流状态不符")
    _require(loaded_order["daily_need_count"] == 1, "装车单关联日需数量不符")
    pickup_order = _get_json(
        client, viewer, f"{ORDER_URL}/{outbound['pickup']['order_id']}", label="verify pickup order"
    )
    _require(pickup_order["origin_type"] == "PICKUP", "自提单来源不符")
    _require(pickup_order["status"] == "PARTIAL", "自提单状态应为 PARTIAL")
    _require(pickup_order["daily_need_count"] == 0, "自提单不应关联日需")
    _require(pickup_order["daily_needs"] == [], "自提单不应有日需摘要")
    pickup_line = pickup_order["lines"][0]
    _require(pickup_line["status"] == "PARTIAL", "自提行状态应为 PARTIAL")
    _require(Decimal(pickup_line["requested_quantity"]) == Decimal("4"), "自提行需求数量不符")
    _require(Decimal(pickup_line["fulfilled_quantity"]) == Decimal("2"), "自提行已确认数量不符")

    # Account/warehouse isolation after every write.
    session = database.SessionLocal()
    try:
        session.expire_all()
        accounts_after = _query_accounts(session)
        for username, before in accounts_before.items():
            after = accounts_after[username]
            _require(after["role"] == before["role"], f"账号角色被改动: {username}")
            _require(after["is_active"] == before["is_active"], f"账号启用状态被改动: {username}")
            expected_ids = before["warehouse_ids"] + [
                value for value in (warehouse_id,) if value not in before["warehouse_ids"]
            ]
            _require(
                after["warehouse_ids"] == expected_ids,
                f"演示账号仓库范围改动超出追加: {username}",
            )
        demo_account_ids = {item["user_id"] for item in accounts_after.values()}
        with_demo = session.execute(
            text(
                "SELECT user_id FROM users WHERE :warehouse_id = ANY("
                "COALESCE(warehouse_ids, ARRAY[]::integer[]))"
            ),
            {"warehouse_id": warehouse_id},
        ).scalars().all()
        _require(set(with_demo) == demo_account_ids, "演示仓被附加给了其他账号")
        _check_other_warehouses_unchanged(session, other_warehouses_before)
    finally:
        session.close()

    return {
        "warehouse": {
            "warehouse_id": warehouse_id,
            "warehouse_code": DEMO_WAREHOUSE_CODE,
            "warehouse_name": DEMO_WAREHOUSE_NAME,
        },
        "accounts": [
            {"username": username, "role": role}
            for username, role in DEMO_ACCOUNTS
        ],
        "counts": {
            "delivery_resources": 3,
            "delivery_workers": 3,
            "delivery_imports": len(imports),
            "pallet_objects": 6,
            "pallet_less_pool_objects": 1,
            "daily_needs": 6,
            "daily_need_statuses": {
                "DRAFT": 1,
                "PENDING": 1,
                "APPROVED": 3,
                "REJECTED": 1,
            },
            "outbound_orders": 3,
            "outbound_origins": {"DAILY_DELIVERY": 2, "PICKUP": 1},
            "arrival_expected_total": "60",
            "arrival_actual_total": "58",
            "short_open": 1,
            "stock_actual_total": "58",
            "stock_outbound_total": "22",
            "stock_remaining_total": "36",
        },
        "ids": {
            "delivery_resource_ids": masters["resources"],
            "delivery_worker_ids": masters["workers"],
            "delivery_imports": imports,
            "count_sessions": sessions,
            "daily_need_ids": need_ids,
            "outbound_order_ids": {
                "signed_daily_delivery": outbound["signed"]["order_id"],
                "loaded_daily_delivery": outbound["loaded"]["order_id"],
                "partial_pickup": outbound["pickup"]["order_id"],
            },
            "pickup_order_line_id": outbound["pickup"]["line_id"],
            "open_short_exception_id": short["exception_id"],
        },
        "verification": {
            "daily_need_total": 6,
            "application_status_sum": 6,
            "approved_progress_sum": 3,
            "source_rows_expected": "60",
            "receipts_actual": "58",
            "shortage": "-2",
            "in_stock_objects": 7,
            "stock_actual": "58",
            "stock_outbound": "22",
            "stock_remaining": "36",
            "manual_completed_at_preserved": True,
            "signed_at_from_live_signoff": True,
            "unsigned_signed_at_is_null": True,
            "other_warehouses_unchanged": True,
            "other_accounts_unchanged": True,
        },
    }


def _preflight(session, db_name: str) -> dict:
    accounts = _query_accounts(session)
    existing = session.execute(
        text(
            "SELECT warehouse_id, warehouse_code, warehouse_name, is_active "
            "FROM warehouses WHERE warehouse_code = :code"
        ),
        {"code": DEMO_WAREHOUSE_CODE},
    ).mappings().one_or_none()
    other = _snapshot_other_warehouses(session)
    return {
        "database": db_name,
        "accounts": accounts,
        "existing_warehouse": dict(existing) if existing is not None else None,
        "other_warehouses": other,
    }


def _seed(
    client,
    session,
    *,
    preflight: dict,
    password: str,
) -> dict:
    # Release the read snapshot in a savepoint-neutral way before the public
    # API writes begin. The outer transaction is still rolled back on failure.
    session.commit()
    admin_headers = _login(client, "demo_shipyard_admin", password)
    created_warehouse = _create_warehouse(client, admin_headers)
    warehouse_id = int(created_warehouse["warehouse_id"])
    _append_demo_warehouse_to_accounts(session, warehouse_id)
    headers = {
        "admin": admin_headers,
        "manager": _login(client, "demo_shipyard_manager", password),
        "receiver": _login(client, "demo_shipyard_receiver", password),
        "outbound": _login(client, "demo_shipyard_outbound", password),
        "viewer": _login(client, "demo_shipyard_viewer", password),
    }
    print(f"[B203] warehouse created id={warehouse_id} code={DEMO_WAREHOUSE_CODE}")
    print("[B203] demo accounts appended warehouse scope (5 accounts)")

    imports = _import_delivery_workbooks(
        client, headers["manager"], warehouse_id=warehouse_id
    )
    print(f"[B203] synthetic delivery imports={len(imports)}")
    sessions, _session_ids = _register_arrivals(
        client, headers["manager"], warehouse_id=warehouse_id, imports=imports
    )
    print(f"[B203] arrival count sessions closed={len(sessions)} (1 SHORT expected)")

    masters = _create_masters(
        client, headers["outbound"], warehouse_id=warehouse_id
    )
    print("[B203] delivery resources=3 workers=3")
    now_iso = datetime.now(ZoneInfo("Asia/Shanghai")).isoformat(timespec="seconds")
    need_ids = _create_daily_needs(
        client,
        manager=headers["manager"],
        outbound=headers["outbound"],
        warehouse_id=warehouse_id,
        masters=masters,
        now_iso=now_iso,
    )
    print(
        "[B203] daily needs=6 DRAFT=1 PENDING=1 REJECTED=1 "
        "APPROVED=3 (2 to link + 1 unlinked)"
    )
    outbound = _create_and_advance_outbound(
        client,
        outbound=headers["outbound"],
        warehouse_id=warehouse_id,
        need_ids=need_ids,
    )
    print("[B203] outbound orders=3 (signed DAILY_DELIVERY, loaded DAILY_DELIVERY, PARTIAL PICKUP)")

    manifest = _self_verify(
        client,
        headers=headers,
        warehouse_id=warehouse_id,
        need_ids=need_ids,
        outbound=outbound,
        imports=imports,
        sessions=sessions,
        masters=masters,
        accounts_before=preflight["accounts"],
        other_warehouses_before=preflight["other_warehouses"],
    )
    print("[B203] self-verify PASS: source/receipt/shortage/stock/daily/outbound/audit scope")
    manifest.update(
        {
            "batch": "B203",
            "database": preflight["database"],
            "generated_at": datetime.now(ZoneInfo("Asia/Shanghai")).isoformat(
                timespec="seconds"
            ),
        }
    )
    return manifest


def _parse_args(argv: list[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=(
            "Seed the synthetic DEMO-QD prewarehouse demonstration dataset. "
            "All business writes use existing public APIs inside one transaction."
        )
    )
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument(
        "--dry-run",
        action="store_true",
        help="validate database/accounts and print the plan without writing",
    )
    mode.add_argument(
        "--confirm-demo",
        action="store_true",
        help="actually create the dedicated demo warehouse and dataset",
    )
    parser.add_argument(
        "--manifest-out",
        metavar="PATH",
        help="optional path for the post-commit JSON manifest (IDs only, no credentials)",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = _parse_args(argv)

    if os.getenv("DATABASE_URL") is None:
        print("DATABASE_URL is required", file=sys.stderr)
        return 2
    for variable in ("FLASK_ENV", "APP_ENV", "ENVIRONMENT", "SENTRY_ENV"):
        if os.getenv(variable, "").strip().lower() == "production":
            print(f"Refusing demo seed: {variable} is production", file=sys.stderr)
            return 2

    app = create_app()
    app.config["TESTING"] = True
    client = app.test_client()
    connection = database.engine.connect()
    outer = connection.begin()
    original_session_local = database.SessionLocal
    database.SessionLocal = sessionmaker(
        bind=connection,
        join_transaction_mode="create_savepoint",
        expire_on_commit=False,
    )
    session = database.SessionLocal()
    try:
        db_name = session.execute(text("SELECT current_database()")).scalar_one()
        if db_name not in ALLOWED_DATABASES:
            raise DemoSeedError(
                f"Refusing demo seed on database {db_name!r}; "
                f"only {sorted(ALLOWED_DATABASES)} are allowed"
            )
        preflight = _preflight(session, db_name)
        if args.dry_run:
            plan = _dry_run_plan(preflight)
            print(json.dumps(plan, ensure_ascii=False, indent=2, sort_keys=True))
            return 0

        if preflight["existing_warehouse"] is not None:
            raise DemoSeedError(
                f"{DEMO_WAREHOUSE_CODE} 已存在；拒绝重复造数。"
                "如需重来，请由计划会话先清掉整个专用演示仓后再执行。"
            )
        password = os.getenv("SHIPYARD_DEMO_PASSWORD", "ShipyardDemo2026!")
        manifest = _seed(
            client,
            session,
            preflight=preflight,
            password=password,
        )
        outer.commit()
        print("[B203] committed atomically")
        print(json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=True))
        if args.manifest_out:
            manifest_path = Path(args.manifest_out)
            manifest_path.parent.mkdir(parents=True, exist_ok=True)
            manifest_path.write_text(
                json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=True)
                + "\n",
                encoding="utf-8",
            )
            print(f"[B203] manifest written: {manifest_path}")
        return 0
    except DemoSeedError as exc:
        outer.rollback()
        print(f"[B203] REFUSED/FAILED: {exc}", file=sys.stderr)
        print("[B203] transaction rolled back; no demo dataset committed", file=sys.stderr)
        return 3 if "已存在" in str(exc) else 2
    except Exception:
        outer.rollback()
        print(
            "[B203] FAILED during seed; transaction rolled back; no demo dataset committed",
            file=sys.stderr,
        )
        raise
    finally:
        session.close()
        database.SessionLocal = original_session_local
        try:
            if outer.is_active:
                outer.rollback()
        finally:
            connection.close()


if __name__ == "__main__":
    raise SystemExit(main())
